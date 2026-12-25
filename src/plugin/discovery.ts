import {
  buildModelInfoMap,
  checkLiteLLMHealth,
  discoverLiteLLMModels,
  fetchLiteLLMModelInfoEntries,
  modelsFromInfoEntries,
  resolveModelInfoURL,
  sameOriginURL,
  type DiscoveryEndpoints,
} from '../utils/litellm-api'
import {
  applyModelNameTemplate,
  DEFAULT_MODEL_NAME_TEMPLATE,
  normalizeModelDisplayName,
  resolveModelDisplayName,
  categorizeModel,
  type ModelNaming,
} from '../utils/format-model-name'
import { requiresResponsesAPI } from '../utils/transport'
import type { LiteLLMModel, LiteLLMModelInfo } from '../types'
import type { ModelHints } from '../utils/model-cache'
import { passesModelFilter } from '../utils/model-filter'
import type { ModelFilters } from '../utils/model-filter'
import { applyCapabilityOverrides } from '../utils/model-capabilities'
import type { ModelCapabilities } from '../utils/model-capabilities'

const CHAT_PROVIDER_ID = 'litellm'

// Covers the 3 s health check plus the parallel models/model-info fetch
// phase, with headroom. Scales with the request timeout so slow proxies
// aren't cut off by the overall cap either (issue #20).
export function discoveryTimeoutMs(requestTimeoutMs: number): number {
  return Math.max(20000, requestTimeoutMs + 5000)
}

type LogLevel = 'info' | 'warn' | 'error' | 'debug'

type LogDetails = {
  service: string
  level: LogLevel
  message: string
}

let logWriter: ((details: LogDetails) => void) | null = null

/** OpenCode 2 does not expose a server log method through its plugin context. */
export function initV2Logging(): void {
  logWriter = null
}

/**
 * Route plugin logs through OpenCode's log API instead of stdout.
 * console.* writes straight into the same terminal the OpenCode TUI
 * renders in, corrupting the interface on every background refresh
 * (issue #15); client.app.log lands in OpenCode's log files instead.
 */
function log(level: LogLevel, message: string): void {
  if (logWriter) {
    logWriter({ service: 'opencode-litellm', level, message })
    return
  }
  // No client wired up (unit tests, unusual embedders) — fall back to
  // the console rather than silently dropping diagnostics.
  if (level === 'info' || level === 'debug') console.log(message)
  else console.warn(message)
}

/**
 * Race a promise against a timeout, resolving to `null` if the timeout
 * wins. Clears the timer either way so a resolved discovery can't keep
 * a short-lived process alive waiting on a pending `setTimeout`.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Helper to determine if a provider ID or its configured options indicate
 * compatibility with LiteLLM.
 */
export function isLiteLLMProvider(
  providerId: string,
  options: Record<string, unknown>,
): boolean {
  if (providerId === CHAT_PROVIDER_ID) return true
  if (providerId.startsWith('litellm-') || providerId.startsWith('litellm_')) return true
  if (options.litellm === true) return true
  if (options.litellmCompatible === true) return true
  if (options['litellm-compatible'] === true) return true
  if (options.litellm_compatible === true) return true
  return false
}

/**
 * Read `customHeaders` from a provider options block.
 */
export function readCustomHeaders(
  options: Record<string, unknown>,
): Record<string, string> | undefined {
  const raw = options.customHeaders
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v
    }
    return Object.keys(out).length > 0 ? out : undefined
  }
  return undefined
}

/**
 * Read the `includeModels`/`excludeModels` glob filters from a provider
 * options block (issue #21's feature: split one proxy's catalog across
 * several OpenCode providers). Non-string entries are dropped; an empty
 * result means "don't filter".
 */
export function readModelFilters(options: Record<string, unknown>): ModelFilters {
  const readPatterns = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw)) return undefined
    const out = raw.filter((v): v is string => typeof v === 'string')
    return out.length > 0 ? out : undefined
  }
  return {
    includeModels: readPatterns(options.includeModels),
    excludeModels: readPatterns(options.excludeModels),
  }
}

export function readFormatModelNames(options: Record<string, unknown>): boolean {
  return options.formatModelNames !== false
}

/**
 * Read the optional display-name template. Non-strings are ignored. An empty
 * string, or the `"{name}"` default spelled out, counts as unset so those
 * configs keep the same cache identity (and the same warm cache) as before
 * the setting existed.
 */
export function readModelNameTemplate(options: Record<string, unknown>): string | undefined {
  const value = options.modelNameTemplate
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === DEFAULT_MODEL_NAME_TEMPLATE) return undefined
  return value
}

/**
 * Overlay metadata onto a `/v1/models` entry in three tiers: the entry's
 * own fields win, `/v1/model/info` fills gaps (notably `mode`, which
 * `/v1/models` omits for database-defined models), and finally
 * user-configured `modelCapabilities` overrides apply — explicit
 * `false` included — because the user knows their deployment better
 * than either endpoint (issue #25).
 */
function enrichModel(
  model: LiteLLMModel,
  info: LiteLLMModelInfo | undefined,
  overrides?: Record<string, boolean>,
): LiteLLMModel {
  return applyCapabilityOverrides(
    {
      ...model,
      mode: model.mode ?? info?.mode,
      max_tokens: model.max_tokens ?? info?.max_tokens,
      max_input_tokens: model.max_input_tokens ?? info?.max_input_tokens,
      max_output_tokens: model.max_output_tokens ?? info?.max_output_tokens,
      supports_function_calling:
        model.supports_function_calling ?? info?.supports_function_calling,
      supports_vision: model.supports_vision ?? info?.supports_vision,
      supports_reasoning: model.supports_reasoning ?? info?.supports_reasoning,
      supports_pdf_input: model.supports_pdf_input ?? info?.supports_pdf_input,
      supports_audio_input: model.supports_audio_input ?? info?.supports_audio_input,
      input_cost_per_token: model.input_cost_per_token ?? info?.input_cost_per_token,
      output_cost_per_token: model.output_cost_per_token ?? info?.output_cost_per_token,
      cache_read_input_token_cost:
        model.cache_read_input_token_cost ?? info?.cache_read_input_token_cost,
      cache_creation_input_token_cost:
        model.cache_creation_input_token_cost ?? info?.cache_creation_input_token_cost,
    },
    overrides,
  )
}

/**
 * OpenCode's `cost` config field is USD per **million** tokens (the
 * models.dev convention); LiteLLM's `/v1/model/info` reports USD per
 * single token. `1e6` bridges the two — verified against a live
 * `x-litellm-response-cost` header, not just the unit names.
 */
const USD_PER_TOKEN_TO_PER_MILLION = 1_000_000

/**
 * The display name a model gets before any provider template is applied —
 * LiteLLM's `model_info.display_name` when valid, the plugin's default
 * formatting, or the raw `/v1/models` id when formatting is disabled.
 */
function baseDisplayName(
  model: { id: string },
  formatModelNames: boolean,
  displayName?: unknown,
): string {
  return resolveModelDisplayName(model, { formatModelNames, displayName })
}

/** A thrown value as a log-safe message. */
function describeError(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/**
 * Convert a discovered LiteLLM model into an OpenCode config-level
 * model entry (the shape used in `provider.*.models` inside
 * `opencode.json`). Returns `null` for non-chat models (embedding,
 * image, audio) — they can't be used as primary chat models and would
 * clutter the picker.
 *
 * Exported for tests: the display name comes from `info.display_name` when
 * valid, otherwise the prettified id or the raw `/v1/models` id when
 * formatting is disabled, optionally wrapped in the provider's
 * `modelNameTemplate`.
 */
export function toConfigModel(
  model: LiteLLMModel,
  info?: LiteLLMModelInfo,
  naming: ModelNaming = {},
): Record<string, unknown> | null {
  const type = categorizeModel(model)
  if (type === 'embedding' || type === 'image' || type === 'audio') {
    return null
  }
  const providerId = naming.providerId ?? ''
  const entry: Record<string, unknown> = {
    name: applyModelNameTemplate(naming.modelNameTemplate, {
      name: baseDisplayName(
        model,
        naming.formatModelNames !== false,
        info?.display_name,
      ),
      id: model.id,
      providerId,
      // Without a configured display name the picker falls back to the id,
      // so the placeholder resolves to the same thing the user sees.
      providerName: naming.providerName ?? providerId,
    }),
  }
  // Some deployments only report the OpenAI-style `max_tokens` total;
  // use it as the context limit when `max_input_tokens` is absent.
  const contextLimit = model.max_input_tokens ?? model.max_tokens
  if (contextLimit || model.max_output_tokens) {
    entry.limit = {
      context: contextLimit ?? 0,
      output: model.max_output_tokens ?? 0,
    }
  }
  if (model.supports_function_calling != null) {
    entry.tool_call = model.supports_function_calling
  }
  if (model.supports_reasoning) {
    entry.reasoning = true
  }
  if (model.supports_vision) {
    entry.attachment = true
  }
  // Declare `temperature` only when `/v1/model/info` lists it among the model's
  // `supported_openai_params`. OpenCode sends a sampling temperature (its own
  // per-model default, or one set on the agent) only for models flagged as
  // supporting it, so a model that accepts the parameter would otherwise
  // silently ignore the user's setting. When the parameter is not listed, or
  // `/v1/model/info` is unavailable, the field stays unset and OpenCode keeps
  // its default behavior (some deployments, such as reasoning-only endpoints or
  // guardrail classifiers, reject the parameter outright).
  if (info?.supported_openai_params?.includes('temperature')) {
    entry.temperature = true
  }
  // Only emit `cost` when LiteLLM actually reported a price. Omitting
  // it (rather than defaulting to 0) lets OpenCode/models.dev fall back
  // to their own default instead of us asserting "this model is free"
  // for something LiteLLM simply has no price anchor for (e.g. rerank).
  if (model.input_cost_per_token != null || model.output_cost_per_token != null) {
    const cost: Record<string, number> = {
      input: (model.input_cost_per_token ?? 0) * USD_PER_TOKEN_TO_PER_MILLION,
      output: (model.output_cost_per_token ?? 0) * USD_PER_TOKEN_TO_PER_MILLION,
    }
    if (model.cache_read_input_token_cost != null) {
      cost.cache_read = model.cache_read_input_token_cost * USD_PER_TOKEN_TO_PER_MILLION
    }
    if (model.cache_creation_input_token_cost != null) {
      cost.cache_write = model.cache_creation_input_token_cost * USD_PER_TOKEN_TO_PER_MILLION
    }
    entry.cost = cost
  }
  const input: Array<'text' | 'image' | 'pdf' | 'audio'> = ['text']
  if (model.supports_vision) input.push('image')
  if (model.supports_pdf_input) input.push('pdf')
  if (model.supports_audio_input) input.push('audio')
  // LiteLLM often omits capability flags for database-defined models.
  // Do not omit `modalities` in that case: OpenCode's fallback for an
  // unknown custom model includes image input, which makes text-only
  // llama.cpp routes receive image parts and fail with "image input is
  // not supported". Text-only is the safe default until a proxy reports
  // a positive capability.
  entry.modalities = { input, output: ['text'] }
  entry.variants = info?.supports_reasoning_efforts?.length
    ? Object.fromEntries(
        info.supports_reasoning_efforts.map((effort) => [
          effort,
          { reasoningEffort: effort },
        ]),
      )
    : undefined
  return entry
}

/**
 * Result of discovering a LiteLLM proxy's models.
 *
 * `models` is the `{ id -> entry }` map written into an OpenCode provider
 * config (or translated into `Model.Info` on OpenCode 2). `responsesIds`
 * lists the subset that must be invoked through the OpenAI Responses API;
 * callers route those accordingly without inspecting each entry. `hints`
 * carries per-model upstream facts OpenCode 2 maps to `compatibility` and
 * `variants`. `displayNames` records each model's valid
 * `model_info.display_name` (when formatting is enabled), so a cached model
 * can be re-rendered for the Responses sibling without losing it; an explicit
 * `models.<id>.name` still wins at merge time.
 */
export interface DiscoveredModels {
  models: Record<string, unknown>
  responsesIds: string[]
  hints: Record<string, ModelHints>
  displayNames: Record<string, string>
  /**
   * `/v1/model/info` was unavailable, so entries lack reasoning efforts,
   * costs and capability flags. Such a result must not replace a complete
   * cache.
   */
  partial: boolean
}

/**
 * Fetch and build OpenCode model entries from a LiteLLM proxy.
 *
 * Pure with respect to plugin config: it performs the network calls,
 * classifies + formats each model, and returns the built entries plus the
 * ids that require the Responses API and per-model hints. The provider's
 * `includeModels`/`excludeModels` filters, `modelCapabilities` overrides and
 * naming choices (`formatModelNames`, `modelNameTemplate`) are applied here
 * (not at merge time) so every path that persists or serves a cache — cold
 * discovery and background refresh — writes the same adjusted view.
 *
 * Returns `null` when the proxy is unreachable/unauthorized or exposes
 * no models, so callers can distinguish "no data" from "empty result".
 */
export async function discoverModels(
  baseURL: string,
  apiKey: string | undefined,
  customHeaders: Record<string, string> | undefined,
  providerId: string,
  filters: ModelFilters = {},
  capabilities: ModelCapabilities = {},
  naming: ModelNaming = {},
  endpoints: DiscoveryEndpoints = {},
  signInCredential = false,
  requestTimeoutMs?: number,
): Promise<DiscoveredModels | null> {
  if (!(await checkLiteLLMHealth(baseURL, apiKey, customHeaders, endpoints, signInCredential))) {
    log(
      'warn',
      `[opencode-litellm] LiteLLM appears offline or unauthorized for provider "${providerId}" at ${baseURL}`,
    )
    return null
  }

  // `/v1/models` omits `mode` and capability metadata for
  // database-defined models, so fetch `/v1/model/info` alongside
  // it. The info call is best-effort: without it, classification
  // falls back to id heuristics.
  // A sign-in's token only goes to the proxy that issued it, so a management
  // host on another origin gets the request without it and answers 401/404:
  // the model list still arrives, without the info enrichment.
  if (signInCredential && !sameOriginURL(resolveModelInfoURL(baseURL, endpoints), baseURL)) {
    log(
      'warn',
      `[opencode-litellm] Not sending the LiteLLM sign-in to ${resolveModelInfoURL(baseURL, endpoints)} for provider "${providerId}": a sign-in token only goes to the proxy that issued it. Model metadata from that host is unavailable.`,
    )
  }
  const [modelsResult, infoResult] = await Promise.allSettled([
    discoverLiteLLMModels(baseURL, apiKey, customHeaders, endpoints, requestTimeoutMs),
    fetchLiteLLMModelInfoEntries(
      baseURL,
      apiKey,
      customHeaders,
      endpoints,
      signInCredential,
      requestTimeoutMs,
    ),
  ])

  let discovered: LiteLLMModel[]
  // An empty `/v1/models` is as unusable as a failed one: a proxy that answers
  // 200 with no models can still name them all on the info endpoint.
  const modelsError =
    modelsResult.status === 'rejected' ? describeError(modelsResult.reason) : undefined
  const modelsEmpty = modelsResult.status === 'fulfilled' && modelsResult.value.length === 0
  const infoEntries = infoResult.status === 'fulfilled' ? infoResult.value : []
  const healthyFiltered = endpoints.healthyOnly === true
  if (modelsResult.status === 'fulfilled' && !modelsEmpty) {
    discovered = modelsResult.value
  } else if (!healthyFiltered && infoEntries.length > 0) {
    // No usable models endpoint: the info response still names every model.
    log(
      'warn',
      `[opencode-litellm] Models endpoint ${modelsError ? `failed (${modelsError})` : 'returned no models'} for provider "${providerId}"; building the model list from the model info endpoint.`,
    )
    discovered = modelsFromInfoEntries(infoEntries)
  } else if (healthyFiltered) {
    log(
      'warn',
      `[opencode-litellm] No healthy models reported for provider "${providerId}"${modelsError ? ` (${modelsError})` : ''}.`,
    )
    return null
  } else {
    log(
      'warn',
      `[opencode-litellm] Model discovery failed for provider "${providerId}": ${modelsError ?? 'the models endpoint exposed no models and the info endpoint returned none'}`,
    )
    return null
  }

  let infoByName: Map<string, LiteLLMModelInfo> | null = null
  if (infoResult.status === 'fulfilled') {
    infoByName = buildModelInfoMap(infoResult.value)
  } else {
    const reason = infoResult.reason
    log(
      'warn',
      `[opencode-litellm] Model info endpoint unavailable for provider "${providerId}"; non-chat model filtering will use id heuristics only: ` +
        (reason instanceof Error ? reason.message : String(reason)),
    )
  }

  if (discovered.length === 0) {
    log(
      'warn',
      `[opencode-litellm] LiteLLM responded for provider "${providerId}" but exposed zero models.`,
    )
    return null
  }

  const built: Record<string, unknown> = {}
  const responsesIds: string[] = []
  const hints: Record<string, ModelHints> = {}
  const displayNames: Record<string, string> = {}
  let skipped = 0
  let wildcards = 0
  let filtered = 0
  const unmatched: string[] = []
  for (const model of discovered) {
    // `deepseek/*` is an access rule, not a callable model. But a
    // trailing `*` (`claude-sonnet-4-6*`) is a model-group alias,
    // so only skip the `provider/*` form.
    if (model.id.includes('/*')) {
      wildcards++
      continue
    }
    // `includeModels`/`excludeModels` let one LiteLLM proxy be split
    // across several OpenCode providers (e.g. by upstream naming
    // prefix) without hand-maintaining a model list.
    if (!passesModelFilter(model.id, filters.includeModels, filters.excludeModels)) {
      filtered++
      continue
    }
    const info = infoByName?.get(model.id)
    if (infoByName && !info) unmatched.push(model.id)
    const enriched = enrichModel(model, info, capabilities[model.id])
    const entry = toConfigModel(enriched, info, { ...naming, providerId })
    if (!entry) {
      skipped++
      continue
    }
    built[model.id] = entry
    // Record the display name for every built model: an explicit
    // models.<id>.name still wins at merge time, and with formatting
    // disabled the raw id wins, so nothing is recorded.
    if (naming.formatModelNames !== false) {
      const displayName = normalizeModelDisplayName(info?.display_name)
      if (displayName) displayNames[model.id] = displayName
    }
    if (requiresResponsesAPI(enriched)) responsesIds.push(model.id)
    const params = info?.supported_openai_params
    hints[model.id] = {
      acceptsCacheControl: Array.isArray(params) && params.includes('cache_control'),
      adaptiveThinking: info?.supports_adaptive_thinking === true,
      thinkingAlwaysOn: info?.thinking_always_on === true,
    }
  }

  if (unmatched.length > 0) {
    log(
      'warn',
      `[opencode-litellm] /v1/model/info has no entry for ${unmatched.length} model(s) on provider "${providerId}"; ` +
        `classification uses id heuristics for: ${unmatched.slice(0, 5).join(', ')}` +
        (unmatched.length > 5 ? `, +${unmatched.length - 5} more` : ''),
    )
  }

  // Only blame the filters when every non-wildcard model was rejected by
  // them — if some hit `skipped` (non-chat) instead, `built` being empty
  // has an unrelated cause and this warning would misdirect the user.
  if (filtered > 0 && filtered + wildcards === discovered.length) {
    log(
      'warn',
      `[opencode-litellm] includeModels/excludeModels filtered out all ${filtered} model(s) discovered for provider "${providerId}" — check the glob patterns in options.includeModels/options.excludeModels.`,
    )
  }

  log(
    'info',
    `[opencode-litellm] Discovered ${discovered.length} models for provider "${providerId}" from ${baseURL} ` +
      `(${Object.keys(built).length} built` +
      (skipped > 0 ? `, ${skipped} non-chat hidden` : '') +
      (wildcards > 0 ? `, ${wildcards} wildcard ignored` : '') +
      (filtered > 0 ? `, ${filtered} filtered by includeModels/excludeModels` : '') +
      ')',
  )

  return { models: built, responsesIds, hints, displayNames, partial: infoByName === null }
}
