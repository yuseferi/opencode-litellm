import { Integration, Model, Plugin, Provider } from '@opencode/plugin'
import type { Context } from '@opencode/plugin/promise/plugin'
import {
  discoveryTimeoutMs,
  discoverModels,
  initV2Logging,
  isLiteLLMProvider,
  readCustomHeaders,
  readFormatModelNames,
  readModelFilters,
  readModelNameTemplate,
  withTimeout,
} from './discovery'
import {
  LITELLM_INTEGRATION_ID,
  connectionApiKey,
  readConnectedConfig,
  registerLiteLLMIntegration,
  type ConnectedLiteLLM,
  type SignInTarget,
} from './integration'
import {
  buildCacheKey,
  readModelCacheEntry,
  readModelCacheSavedAt,
  shouldReplaceModelCache,
  writeModelCache,
} from '../utils/model-cache'
import {
  normalizeBaseURL,
  autoDetectLiteLLM,
  readDiscoveryEndpoints,
  readRequestTimeoutMs,
  type DiscoveryEndpoints,
} from '../utils/litellm-api'
import { getOpenCodeStoredApiKey, getOpenCodeStoredApiKeySync } from '../utils/opencode-auth'
import { sameProxy } from '../utils/sso'
import { parseModelCapabilities } from '../utils/model-capabilities'
import type { ModelCapabilities } from '../utils/model-capabilities'
import {
  inferCompatibility,
  parseModelCompatibility,
  resolveCompatibility,
} from '../utils/model-compatibility'
import type { ModelCompatibility } from '../utils/model-compatibility'
import type { ModelFilters } from '../utils/model-filter'
import type { ModelHints } from '../utils/model-cache'
import {
  applyRequestRouting,
  parseRequestRouting,
  type RequestRoutingConfig,
} from '../utils/request-routing'
import {
  RATE_LIMIT_WARNING_THRESHOLD,
  clampRetryAfterMs,
  isRetryableStatus,
  readResponseTelemetry,
  readRetryAfterMs,
  recordResponseTelemetry,
  type ProviderTelemetryStats,
  type RetryAfterHint,
} from '../utils/response-telemetry'
import {
  budgetWarning,
  fetchKeyUsage,
  fetchModelHealth,
  fetchSpendSummary,
  formatStatusReport,
  probeLiteLLMHealth,
  readBudgetWarningPercent,
  readIncludeModelHealth,
  readIncludeSpend,
  type ProviderStatusSummary,
} from '../utils/litellm-status'
import { LiteLLMRpc } from '../rpc'

const CHAT_PROVIDER_ID = 'litellm'
const OPENAI_COMPATIBLE_PACKAGE = '@opencode/ai/providers/openai-compatible'
// Of the packages a LiteLLM provider uses, only the Chat Completions ones read
// `compatibility.cacheFormat`; `openai` (Responses by default), the Responses
// packages and the Anthropic packages do not.
const CHAT_COMPLETIONS_PACKAGES = new Set([
  OPENAI_COMPATIBLE_PACKAGE,
  '@opencode/ai/providers/openai/chat',
])
const ANTHROPIC_PACKAGES = new Set([
  '@opencode/ai/providers/anthropic',
  '@opencode/ai/providers/anthropic-compatible',
])
const ADAPTIVE_THINKING = { type: 'adaptive', display: 'summarized' }
// Runtime package that talks to `/v1/responses`. OpenCode 2 lets one model
// override the provider's package, so Responses models stay under their
// original provider id and no sibling provider is needed here.
//
// `@opencode/ai/providers/openai/responses` is the Responses runtime OpenCode
// bundles today; a plain OpenAI-compatible provider defaults to the Chat
// Completions runtime, so the override is what selects the Responses API.
//
// Note this is the OpenAI-specific runtime: it applies OpenAI request defaults
// (`store: false`, plus `reasoningEffort`/`reasoningSummary`/encrypted-reasoning
// `include` for `gpt-5*` ids) on top of the proxy endpoint. The provider-neutral
// `@opencode/ai/providers/openai-compatible/responses` is the closer match for a
// generic LiteLLM proxy, but it must actually load in the target OpenCode 2.x
// (`@opencode/ai@2.0.19` ships both). Verified live against the OpenAI runtime;
// switch here if the compatible variant becomes reliably available.
const RESPONSES_PACKAGE = '@opencode/ai/providers/openai/responses'
const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000

type ProviderInfo = Awaited<ReturnType<Context['provider']['list']>>['data'][number]

interface ProviderSource {
  id: string
  name: string
  activation: ProviderInfo['activation']
  package: string
  settings: Record<string, unknown>
  headers: Record<string, string>
  integrationID?: string
  usesConnectionCredential: boolean
  /** `apiKey` is a LiteLLM sign-in token, which only goes to the proxy that issued it. */
  signInCredential: boolean
  baseURL: string
  apiKey?: string
  /** Explicit config key (provider settings or plugin options), if any. */
  explicitApiKey?: string
  customHeaders?: Record<string, string>
  credentialReloadRequired: boolean
  refreshRequired: boolean
  /**
   * True when this source came from option/env/port auto-detection rather than
   * a host-registered provider. A fallback only stands in until the real
   * provider appears; reconcile replaces it at that point so the user's
   * `providers.<id>.settings.baseURL` wins over the guessed endpoint.
   *
   * Distinct from {@link pendingPublication}: a fallback source is always
   * pending until a configured provider supersedes it, whereas a configured
   * source is pending only until its first successful `reload()`.
   */
  fromFallback: boolean
  /**
   * True until this source has been published to the provider registry by a
   * successful `reload()`. Reconciliation retries (and re-adds) any source
   * still pending, so a transient reload failure does not strand it.
   */
  pendingPublication: boolean
  /**
   * True for a provisional source hydrated synchronously from the disk cache
   * inside the provider transform while the host re-registers configured
   * providers. It keeps the models available across the reload gap, and stays
   * pending so the next reconcile replaces it with the authoritative source.
   */
  cacheOnly: boolean
  filters: ModelFilters
  capabilities: ModelCapabilities
  compatibility: ModelCompatibility
  formatModelNames: boolean
  modelNameTemplate?: string
  providerName: string
  endpoints: DiscoveryEndpoints
  requestTimeoutMs: number
  /** Outbound routing tags/metadata and per-kind model aliases from settings. */
  routing: RequestRoutingConfig
  cacheKey: string
  models: Model.Info[]
  /**
   * Model ids this plugin injected into the provider registry (as opposed
   * to ids the user curated in config). Only these are eligible to be
   * removed when a later refresh no longer discovers them — and even then
   * only while the merge can match the live entry against what the plugin
   * last published for the id (see mergeProviderModels).
   */
  ownedModelIds: Set<string>
  /**
   * Snapshots of the registry entries this plugin last published for the
   * ids in {@link ownedModelIds}, as far as the last merge could recognize
   * them. Bookkeeping for replacements: a source replacing a predecessor
   * under the same id inherits this record so its first merge can tell the
   * predecessor's own output from entries that were edited afterwards
   * (see {@link supersededModels}). Content comparison is a heuristic, not
   * proof of authorship — see mergeProviderModels for what that does and
   * does not guarantee.
   */
  publishedModels: Map<string, Model.Info>
  /**
   * Snapshot record inherited from the source this one replaced, spent by
   * the first merge that runs after the swap. A live entry that still
   * matches its snapshot is treated as the predecessor's own output and is
   * re-rendered from the new source (or dropped when the new inventory no
   * longer serves it); an entry that differs was changed afterwards — user
   * curation or a host edit, the merge cannot tell which — and is kept
   * untouched, with the id released. Undefined outside that first
   * post-swap merge.
   */
  supersededModels: ReadonlyMap<string, Model.Info> | undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readHeaders(value: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, header] of Object.entries(asRecord(value))) {
    if (typeof header === 'string') result[key] = header
  }
  return result
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Discovery spells every effort level as `{ reasoningEffort }`, which the
 * OpenAI runtimes read. The Anthropic runtimes read `thinking` and `effort`
 * instead, so on those packages the levels are respelled the way OpenCode's
 * own catalog does for adaptive-thinking Claude models. A model that does
 * not report adaptive thinking gets no variants rather than inert ones.
 */
function anthropicVariants(
  variants: Model.Info['variants'],
  hints: ModelHints | undefined,
): Model.Info['variants'] {
  if (!hints?.adaptiveThinking) return []
  return variants.flatMap((variant) => {
    const effort = variant.settings?.reasoningEffort
    if (typeof effort !== 'string') return []
    if (effort === 'none') {
      if (hints.thinkingAlwaysOn) return []
      return [{ ...variant, settings: { thinking: { type: 'disabled' } } }]
    }
    return [{ ...variant, settings: { thinking: ADAPTIVE_THINKING, effort } }]
  })
}

interface ToProviderModelsOptions {
  /** The provider's runtime package; models not overridden inherit it. */
  providerPackage: string
  responsesIds: ReadonlySet<string>
  hints: Record<string, ModelHints>
  compatibility: ModelCompatibility
}

function toProviderModels(
  providerID: string,
  entries: Record<string, unknown>,
  options: ToProviderModelsOptions,
): Model.Info[] {
  const provider = Provider.ID.make(providerID)
  const { responsesIds, hints, compatibility: overrides } = options

  return Object.entries(entries).flatMap(([modelID, value]) => {
    const entry = asRecord(value)
    if (Object.keys(entry).length === 0) return []

    const limit = asRecord(entry.limit)
    const defaults = Model.Info.default(provider, Model.ID.make(modelID))
    const modalities = asRecord(entry.modalities)
    const input = Array.isArray(modalities.input)
      ? modalities.input.filter((item): item is string => typeof item === 'string')
      : defaults.capabilities.input
    const output = Array.isArray(modalities.output)
      ? modalities.output.filter((item): item is string => typeof item === 'string')
      : defaults.capabilities.output

    const rawCost = asRecord(entry.cost)
    const cost: Model.Info['cost'] =
      typeof rawCost.input === 'number' || typeof rawCost.output === 'number'
        ? [
            {
              input: numberOrZero(rawCost.input) as Model.Info['cost'][number]['input'],
              output: numberOrZero(rawCost.output) as Model.Info['cost'][number]['output'],
              cache: {
                read: numberOrZero(rawCost.cache_read) as Model.Info['cost'][number]['cache']['read'],
                write: numberOrZero(rawCost.cache_write) as Model.Info['cost'][number]['cache']['write'],
              },
            },
          ]
        : []

    const rawVariants = asRecord(entry.variants)
    const openAIVariants = Object.entries(rawVariants).map(([id, settings]) => ({
      id: id as Model.VariantID,
      settings: asRecord(settings),
    })) as Model.Info['variants']
    const pkg = responsesIds.has(modelID) ? RESPONSES_PACKAGE : options.providerPackage
    const variants = ANTHROPIC_PACKAGES.has(pkg)
      ? anthropicVariants(openAIVariants, hints[modelID])
      : openAIVariants
    const compatibility = resolveCompatibility(
      inferCompatibility(hints[modelID], CHAT_COMPLETIONS_PACKAGES.has(pkg)),
      Object.hasOwn(overrides, modelID) ? overrides[modelID] : undefined,
    )
    return [
      {
        ...defaults,
        // A model that targets `/v1/responses` overrides the provider's
        // runtime package for itself, so it keeps the provider id while
        // still reaching the Responses API.
        ...(responsesIds.has(modelID) ? { package: RESPONSES_PACKAGE } : {}),
        // `cacheFormat` exists on the host's `Model.Compatibility` (2.0.28+)
        // but not in the 2.0.15 schema this package compiles against.
        ...(compatibility
          ? { compatibility: compatibility as unknown as Model.Info['compatibility'] }
          : {}),
        name: readString(entry.name) ?? modelID,
        limit: {
          context: numberOrDefault(limit.context, defaults.limit.context),
          output: numberOrDefault(limit.output, defaults.limit.output),
        },
        capabilities: {
          tools: entry.tool_call === undefined ? defaults.capabilities.tools : entry.tool_call === true,
          input,
          output,
          // Left unset (unknown) unless the model was declared to accept it.
          ...(entry.temperature === true ? { temperature: true } : {}),
        },
        cost,
        variants,
      },
    ]
  })
}

function numberOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

/**
 * Host-side id stamps: the registry keys entries by provider and model id and
 * the host fills these fields itself when reading entries back, so they are
 * excluded from content identity.
 */
const EXCLUDED_IDENTITY_FIELDS: ReadonlySet<string> = new Set(['providerID', 'modelID'])

/**
 * Content comparison between a live registry entry and a recorded snapshot.
 * The plugin renders identical facts into structurally identical entries,
 * so a match is treated as an indication the entry is this plugin's own
 * earlier output — a heuristic, not proof. A user-curated entry almost
 * always differs (most visibly in `name`, but also e.g. `enabled` or
 * `settings`); a curated entry that happens to exactly match the plugin's
 * rendering would be treated as plugin output and could be replaced or
 * removed. An unanticipated host edit of
 * any other field can only cause a missed match — the entry is then kept
 * rather than replaced, which fails safe: user content is never deleted on
 * a missed match, but could be replaced or removed on a spurious one.
 */
function sameEntry(a: Model.Info, b: Model.Info): boolean {
  const keys = new Set([
    ...Object.keys(a as Record<string, unknown>),
    ...Object.keys(b as Record<string, unknown>),
  ])
  for (const key of keys) {
    if (EXCLUDED_IDENTITY_FIELDS.has(key)) continue
    if (!deeplyEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false
    }
  }
  return true
}

function deeplyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deeplyEqual(item, b[index]))
  }
  const recordA = a as Record<string, unknown>
  const recordB = b as Record<string, unknown>
  const keysA = Object.keys(recordA).sort()
  const keysB = Object.keys(recordB).sort()
  if (keysA.length !== keysB.length) return false
  return keysA.every(
    (key, index) => keysB[index] === key && deeplyEqual(recordA[key], recordB[key]),
  )
}

/**
 * Snapshot a registry entry for the provenance record. A deep clone, so a
 * host (or a later transform) mutating the published entry in place cannot
 * drag the record along with it — the recorded content stays what was
 * actually published, and any such edit reads back as "no longer ours".
 * Model entries are plain JSON-shaped schema data, so a JSON round-trip
 * is a faithful clone.
 */
function recordEntry(model: Model.Info): Model.Info {
  return JSON.parse(JSON.stringify(model)) as Model.Info
}

/**
 * Merge freshly discovered models into a provider's current model set.
 *
 * Previously-discovered ids owned by this plugin are kept/dropped so a
 * refresh reflects LiteLLM's current inventory; distinguishable curated
 * entries are preserved. Returns the merged list, the set of ids
 * the plugin now owns, and the provenance record: snapshots of the last
 * published entries for every owned id the merge could still recognize
 * as the plugin's own output. Entries the merge kept but could no longer
 * match (the live content changed after publication) stay owned per the
 * steady-state semantics but drop out of the record, so a later
 * replacement treats them as user-edited.
 *
 * A source that just replaced a predecessor carries the predecessor's
 * provenance record in `superseded`. A live entry that matches its
 * snapshot is treated as the predecessor's own stale output — the fresh
 * discovery takes the id over (re-rendering it with the new provider's
 * `providerName`/`modelNameTemplate`), or drops it when the new gateway
 * no longer serves it. An entry that differs was changed after the
 * predecessor published it — user curation or a host edit, which the
 * merge cannot distinguish — and survives untouched, with the id
 * released so later refreshes never remove it. The snapshot record is
 * spent after this first post-swap merge, restoring the steady-state
 * semantics for every later merge.
 *
 * Both recognitions rely on content comparison, a heuristic rather than
 * proof of authorship. It errs toward keeping entries: deletion requires
 * an owned id that still matches its last published snapshot, so user
 * content is never deleted on a missed match. A curated entry that exactly
 * matches the plugin's rendering can be replaced or removed.
 */
function mergeProviderModels(
  configured: Iterable<Model.Info>,
  discovered: readonly Model.Info[],
  owned: ReadonlySet<string>,
  superseded?: ReadonlyMap<string, Model.Info>,
  published?: ReadonlyMap<string, Model.Info>,
): { models: Model.Info[]; owned: Set<string>; published: Map<string, Model.Info> } {
  const discoveredIds = new Set(discovered.map((model) => model.id))
  const result = new Map<string, Model.Info>()
  const nextOwned = new Set<string>()
  // Snapshots carried into this merge for owned ids: the predecessor's
  // publications (first post-swap merge) or the plugin's own last published
  // snapshots (steady state).
  const carriedSnapshots = new Map<string, Model.Info>()
  for (const [id, snapshot] of superseded ?? published ?? []) carriedSnapshots.set(id, snapshot)

  for (const model of configured) {
    const snapshot = superseded?.get(model.id)
    if (snapshot !== undefined) {
      if (sameEntry(model, snapshot)) {
        // Treated as the predecessor's own output: get out of the way; the
        // discovery pass below takes the id over, or nothing does when the
        // new gateway no longer serves it.
        continue
      }
      // The entry differs from what the predecessor published, so it was
      // changed afterwards - curated by the user or edited by the host,
      // which this merge cannot tell apart. Keep it untouched and release
      // the id from plugin ownership.
      carriedSnapshots.delete(model.id)
      result.set(model.id, model)
      continue
    }
    if (!owned.has(model.id)) {
      result.set(model.id, model)
      continue
    }
    const carriedSnapshot = carriedSnapshots.get(model.id)
    if (!discoveredIds.has(model.id)) {
      // Only drop an undiscovered entry while it still matches the plugin's
      // last published snapshot for the id. An owned id without a match
      // (e.g. ownership inherited by a replacement while the user had
      // already curated the id) has no evidence it is plugin output, so it
      // is kept and released, never deleted.
      if (carriedSnapshot !== undefined && sameEntry(model, carriedSnapshot)) continue
      result.set(model.id, model)
      continue
    }
    // Still discovered and owned: keep the live entry (steady-state
    // semantics keep it even when discovery would render different content)
    // and keep the carried snapshot so provenance survives content changes.
    result.set(model.id, model)
    nextOwned.add(model.id)
    if (carriedSnapshot !== undefined) carriedSnapshots.set(model.id, carriedSnapshot)
  }

  for (const model of discovered) {
    if (!result.has(model.id)) {
      result.set(model.id, model)
      nextOwned.add(model.id)
      carriedSnapshots.set(model.id, recordEntry(model))
    }
  }

  // Rolling provenance record: every owned id keeps the snapshot of the
  // last entry the plugin published for it.
  const nextPublished = new Map<string, Model.Info>()
  for (const [id, model] of result) {
    if (!nextOwned.has(id)) continue
    const snapshot = carriedSnapshots.get(id)
    if (snapshot !== undefined) nextPublished.set(id, snapshot)
  }

  return { models: [...result.values()], owned: nextOwned, published: nextPublished }
}

const PLUGIN_ONLY_SETTINGS = [
  'litellm',
  'litellmCompatible',
  'litellm-compatible',
  'litellm_compatible',
  'customHeaders',
  'includeModels',
  'excludeModels',
  'modelCapabilities',
  'modelCompatibility',
  'formatModelNames',
  'modelNameTemplate',
  'managementBaseURL',
  'modelsEndpoint',
  'modelInfoEndpoint',
  'requestTimeoutMs',
  'providerID',
  'routingTags',
  'requestMetadata',
  'modelByKind',
  'logResponseCost',
  'statusTool',
  'healthyOnly',
  'includeModelHealth',
  'includeSpend',
  'budgetWarningPercent',
]
function runtimeSettings(source: ProviderSource): Record<string, unknown> {
  const settings = { ...source.settings }
  for (const key of PLUGIN_ONLY_SETTINGS) {
    delete settings[key]
  }
  settings.baseURL = `${source.baseURL}/v1`
  // Connection-managed credentials are resolved only for discovery. They
  // must not be materialized into provider settings: OpenCode owns
  // credential injection for integrated providers. Explicit credentials
  // (provider settings, plugin options, env) still flow through. A cache-only
  // hydration source only carries a key it actually read from explicit
  // settings; keys derived from the environment/auth store must not be
  // written back and mistaken for explicit config by the next reconcile.
  if (source.cacheOnly) {
    if (source.explicitApiKey !== undefined) {
      settings.apiKey = source.explicitApiKey
    } else if (source.apiKey && !source.usesConnectionCredential) {
      // The runtime needs the env/stored credential during the reload gap, but
      // reconciliation is told this key is provisional so it still prefers a
      // saved connection over it.
      settings.apiKey = source.apiKey
    } else {
      delete settings.apiKey
    }
  } else if (source.apiKey && !source.usesConnectionCredential) {
    settings.apiKey = source.apiKey
  }
  return settings
}

function providerHeaders(
  pluginOptions: Record<string, unknown>,
  settings: Record<string, unknown>,
  provider: ProviderInfo | undefined,
): Record<string, string> {
  return {
    ...readHeaders(pluginOptions.customHeaders),
    ...readCustomHeaders(settings),
    ...readHeaders(provider?.headers),
  }
}

/** The proxy URL and headers a sign-in uses: the configured provider's, else the plugin options'. */
async function signInTarget(
  context: Context,
  pluginOptions: Record<string, unknown>,
  providerID: string,
): Promise<SignInTarget> {
  const providers = await listMatchingProviders(context)
  const provider = providers.find((candidate) => candidate.id === providerID)
  const settings = { ...pluginOptions, ...asRecord(provider?.settings) }
  return {
    baseURL: readString(settings.baseURL),
    headers: providerHeaders(pluginOptions, settings, provider),
  }
}

/**
 * Whether a sign-in may go to `baseURL`. Its token only goes to the proxy that issued it, as on
 * OpenCode 1; a sign-in that names no proxy (OIDC) goes where the provider points.
 */
function signInReaches(signedInTo: string | undefined, baseURL: string | undefined): boolean {
  if (!signedInTo || !baseURL || sameProxy(signedInTo, baseURL)) return true
  logInfo(
    `[opencode-litellm] Not using the LiteLLM sign-in for ${signedInTo}: ${baseURL} must not receive its token.`,
  )
  return false
}

async function makeProviderSource(
  context: Context,
  provider: ProviderInfo | undefined,
  pluginOptions: Record<string, unknown>,
  connectedConfigs?: Map<string, ConnectedLiteLLM | undefined>,
  provisionalApiKeys?: Map<string, string>,
): Promise<ProviderSource | null> {
  const providerSettings = asRecord(provider?.settings)
  const settings = { ...pluginOptions, ...providerSettings }
  const customHeaders = providerHeaders(pluginOptions, settings, provider)
  const configuredBaseURL = readString(settings.baseURL)
  // Credential plus dialog form answers. Which integration to read depends on
  // how the provider got here:
  //   1. a provider wired to its own integration keeps using exactly that one;
  //   2. a config-defined provider owns no integrationID, but `/connect` files
  //      its key under an integration named after the provider id — so for
  //      `litellm-a` the key lives in `litellm-a`, not in `litellm`;
  //   3. the plugin's registered integration is the fallback, so a gateway can
  //      be connected entirely from the web UI with no hand-written config.
  const idHint = provider?.id ?? readString(pluginOptions.providerID)
  const integrationCandidates: string[] = []
  if (provider?.integrationID) {
    // Explicitly linked: authoritative, never widened to another integration.
    integrationCandidates.push(provider.integrationID)
  } else {
    if (idHint) integrationCandidates.push(idHint)
    if (!integrationCandidates.includes(LITELLM_INTEGRATION_ID)) {
      integrationCandidates.push(LITELLM_INTEGRATION_ID)
    }
  }
  let connected: ConnectedLiteLLM | undefined
  // The integration that actually supplied the credential. Recorded on the
  // source so refresh and `credential.switched` re-read the same one.
  let connectedIntegrationID: string | undefined
  for (const candidateID of integrationCandidates) {
    const candidate = await readConnectedConfig(context, candidateID)
    connectedConfigs?.set(candidateID, candidate)
    // A base URL configured for another proxy turns the sign-in off.
    if (
      !candidate ||
      (candidate.credentialID && !signInReaches(candidate.baseURL, configuredBaseURL))
    ) {
      continue
    }
    connected = candidate
    connectedIntegrationID = candidateID
    break
  }
  const id = idHint ?? connected?.providerID ?? CHAT_PROVIDER_ID
  const connectedApiKey = connected?.apiKey
  // Precedence rule: an explicit settings/plugin-options apiKey is the
  // operator's deliberate config and stays first; then a credential the user
  // saved in the box — the ACTIVE connection or the `/connect` entry in the
  // box auth store — which wins over the pod environment. The env is a
  // box-level fallback for users who have not saved a credential, never an
  // override of the user's explicit choice.
  const rawSettingsApiKey = readString(providerSettings.apiKey)
  const provisionalApiKey = provider ? provisionalApiKeys?.get(provider.id) : undefined
  // A cache-only hydration may have written an env/stored key into the live
  // provider settings for in-flight requests. Recognize and ignore it here so
  // reconciliation still selects a saved connection credential.
  const configuredApiKey =
    rawSettingsApiKey !== undefined && rawSettingsApiKey !== provisionalApiKey
      ? rawSettingsApiKey
      : undefined
  const settingsApiKey = configuredApiKey ?? readString(pluginOptions.apiKey)
  if (provisionalApiKey !== undefined && rawSettingsApiKey === provisionalApiKey) {
    // Do not carry the provisional runtime key into the source-owned settings;
    // a later credential switch reads that copy as explicit configuration.
    if (settingsApiKey !== undefined) settings.apiKey = settingsApiKey
    else delete settings.apiKey
  }
  const envApiKey = process.env.LITELLM_API_KEY ?? process.env.LITELLM_MASTER_KEY
  // The key OpenCode stored for this provider in the box auth store — the
  // `/connect` journey on boxes that still keep `auth.json`. OpenCode 2.3 keeps
  // credentials in its own database instead, so this is the legacy fallback;
  // the connection read above is the current path. Still ahead of the env: a
  // saved credential is the user's explicit choice and beats the box-level
  // fallback.
  const storedKey = await getOpenCodeStoredApiKey(id)
  const usesConnectionCredential = settingsApiKey === undefined && connectedApiKey !== undefined
  // Only an OAuth connection is a sign-in; a key saved through `/connect` is the
  // operator's own and may go wherever they pointed the management host.
  const signInCredential = usesConnectionCredential && connected?.signIn === true
  const integrationID =
    provider?.integrationID ??
    (usesConnectionCredential ? connectedIntegrationID : undefined)
  const apiKey = settingsApiKey ?? connectedApiKey ?? storedKey ?? envApiKey
  const filters = readModelFilters(settings)
  const capabilities = parseModelCapabilities(settings.modelCapabilities)
  const compatibility = parseModelCompatibility(settings.modelCompatibility)
  const formatModelNames = readFormatModelNames(settings)
  const modelNameTemplate = readModelNameTemplate(settings)
  // The provider's configured name, or its id when none is set — the same
  // fallback `{provider_name}` documents, so two unnamed providers stay
  // distinguishable.
  const providerName = provider?.name || id
  const naming = { formatModelNames, modelNameTemplate, providerId: id, providerName }
  const endpoints = readDiscoveryEndpoints(settings)
  const requestTimeoutMs = readRequestTimeoutMs(settings)
  const routing = parseRequestRouting(settings)
  // Explicit config beats the URL typed into the dialog, which beats the
  // environment and local port probing.
  const detectedBaseURL = configuredBaseURL
    ? normalizeBaseURL(configuredBaseURL)
    : connected?.baseURL
      ? normalizeBaseURL(connected.baseURL)
      : await autoDetectLiteLLM(
          apiKey,
          customHeaders,
          // A sign-in only goes to a proxy named for it: probing local ports
          // would hand its token to whatever answers there.
          usesConnectionCredential && connected?.credentialID ? [] : undefined,
        )

  if (!detectedBaseURL) {
    return null
  }

  const baseURL = normalizeBaseURL(detectedBaseURL)
  // The cache key is isolated by the effective credential (a fingerprint, never
  // the raw key): a credential change starts a fresh discovery instead of
  // serving another credential's cached model list. A sign-in is keyed by its
  // credential id, because its access token rotates on every refresh.
  const cacheKey = buildCacheKey(id, baseURL, filters, capabilities, naming, (usesConnectionCredential ? connected?.credentialID : undefined) ?? apiKey, endpoints)
  const cacheEntry = readModelCacheEntry(cacheKey)
  let entries = cacheEntry?.models ?? null
  let responsesIds = cacheEntry?.responsesIds ?? []
  let hints = cacheEntry?.hints ?? {}

  if (!entries || Object.keys(entries).length === 0) {
    const discovered = await withTimeout(
      discoverModels(
        baseURL,
        apiKey,
        customHeaders,
        id,
        filters,
        capabilities,
        naming,
        endpoints,
        signInCredential,
        requestTimeoutMs,
      ),
      discoveryTimeoutMs(requestTimeoutMs),
    )
    if (discovered && Object.keys(discovered.models).length > 0) {
      entries = discovered.models
      responsesIds = discovered.responsesIds
      hints = discovered.hints
      writeModelCache(cacheKey, entries, responsesIds, hints, discovered.displayNames, discovered.partial)
    } else {
      entries = null
      responsesIds = []
      hints = {}
    }
  } else {
    logInfo(
      `[opencode-litellm] Loaded ${Object.keys(entries).length} models from cache for provider "${id}" (${baseURL}); refresh happens in the background on new sessions.`,
    )
  }

  const providerPackage = provider?.package || OPENAI_COMPATIBLE_PACKAGE
  return {
    id,
    name: provider?.name || 'LiteLLM (proxy)',
    activation: provider?.activation ?? 'enabled',
    package: providerPackage,
    settings,
    headers: customHeaders,
    integrationID,
    usesConnectionCredential,
    signInCredential,
    credentialReloadRequired: false,
    refreshRequired: false,
    fromFallback: provider === undefined,
    pendingPublication: true,
    cacheOnly: false,
    baseURL,
    apiKey,
    explicitApiKey: settingsApiKey,
    customHeaders: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
    filters,
    capabilities,
    compatibility,
    formatModelNames,
    modelNameTemplate,
    providerName,
    endpoints,
    requestTimeoutMs,
    routing,
    cacheKey,
    models: toProviderModels(id, entries ?? {}, {
      providerPackage,
      responsesIds: new Set(responsesIds),
      hints,
      compatibility,
    }),
    ownedModelIds: new Set<string>(),
    publishedModels: new Map<string, Model.Info>(),
    supersededModels: undefined,
  }
}

/**
 * Read a provider record from an editor.list() entry. The host returns
 * `{ provider, models }` records; accept a bare provider info too so callers
 * (and older test doubles) that expose the provider directly still work.
 */
function providerFromEditorEntry(entry: unknown): ProviderInfo | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const record = entry as { provider?: unknown; info?: unknown; id?: unknown }
  const candidate =
    record.provider && typeof record.provider === 'object'
      ? record.provider
      : record.info && typeof record.info === 'object'
        ? record.info
        : entry
  const id = (candidate as { id?: unknown }).id
  return typeof id === 'string' ? (candidate as ProviderInfo) : undefined
}

/**
 * Synchronously build a provisional source for a configured provider from the
 * warm disk cache. OpenCode 2 re-registers user-configured providers after
 * plugin setup and runs the provider transform while doing so; without this,
 * their models are absent until the async reconcile finishes and calls
 * `reload()`, which can fail an in-flight session with "Model unavailable".
 *
 * Only credentials that can be resolved synchronously are considered (the
 * snapshot of connection reads captured during setup, explicit settings/env
 * keys, and the stored auth file). Returns null on a cache miss or when the
 * base URL needs async connection/auto-detection; the normal discovery path
 * remains authoritative and replaces this source on the next reconcile.
 */
function makeCachedProviderSource(
  provider: ProviderInfo,
  pluginOptions: Record<string, unknown>,
  connectedConfigs: ReadonlyMap<string, ConnectedLiteLLM | undefined>,
): ProviderSource | null {
  const providerSettings = asRecord(provider.settings)
  const settings = { ...pluginOptions, ...providerSettings }
  const customHeaders = providerHeaders(pluginOptions, settings, provider)
  const configuredBaseURL = readString(settings.baseURL)
  const id = provider.id
  const integrationCandidates: string[] = []
  if (provider.integrationID) {
    integrationCandidates.push(provider.integrationID)
  } else {
    integrationCandidates.push(id)
    if (id !== LITELLM_INTEGRATION_ID) integrationCandidates.push(LITELLM_INTEGRATION_ID)
  }
  let connected: ConnectedLiteLLM | undefined
  let connectedIntegrationID: string | undefined
  for (const candidateID of integrationCandidates) {
    const candidate = connectedConfigs.get(candidateID)
    if (
      !candidate ||
      (candidate.credentialID && !signInReaches(candidate.baseURL, configuredBaseURL))
    ) {
      continue
    }
    connected = candidate
    connectedIntegrationID = candidateID
    break
  }
  const envBaseURL = process.env.LITELLM_BASE_URL?.trim()
  const baseURL = configuredBaseURL
    ? normalizeBaseURL(configuredBaseURL)
    : connected?.baseURL
      ? normalizeBaseURL(connected.baseURL)
      : envBaseURL
        ? normalizeBaseURL(envBaseURL)
        : undefined
  if (!baseURL) return null

  const connectedApiKey = connected?.apiKey
  const settingsApiKey = readString(providerSettings.apiKey) ?? readString(pluginOptions.apiKey)
  const envApiKey = process.env.LITELLM_API_KEY ?? process.env.LITELLM_MASTER_KEY
  const storedKey = getOpenCodeStoredApiKeySync(id)
  const usesConnectionCredential = settingsApiKey === undefined && connectedApiKey !== undefined
  const signInCredential = usesConnectionCredential && connected?.signIn === true
  const integrationID =
    provider.integrationID ??
    (usesConnectionCredential ? connectedIntegrationID : undefined)
  const apiKey = settingsApiKey ?? connectedApiKey ?? storedKey ?? envApiKey
  const filters = readModelFilters(settings)
  const capabilities = parseModelCapabilities(settings.modelCapabilities)
  const compatibility = parseModelCompatibility(settings.modelCompatibility)
  const formatModelNames = readFormatModelNames(settings)
  const modelNameTemplate = readModelNameTemplate(settings)
  const providerName = provider.name || id
  const naming = { formatModelNames, modelNameTemplate, providerId: id, providerName }
  const endpoints = readDiscoveryEndpoints(settings)
  const requestTimeoutMs = readRequestTimeoutMs(settings)
  const routing = parseRequestRouting(settings)
  const cacheKey = buildCacheKey(
    id,
    baseURL,
    filters,
    capabilities,
    naming,
    (usesConnectionCredential ? connected?.credentialID : undefined) ?? apiKey,
    endpoints,
  )
  const cacheEntry = readModelCacheEntry(cacheKey)
  if (!cacheEntry || Object.keys(cacheEntry.models).length === 0) return null
  const providerPackage = provider.package || OPENAI_COMPATIBLE_PACKAGE
  const models = toProviderModels(id, cacheEntry.models, {
    providerPackage,
    responsesIds: new Set(cacheEntry.responsesIds),
    hints: cacheEntry.hints,
    compatibility,
  })
  if (models.length === 0) return null
  logInfo(
    `[opencode-litellm] Loaded ${models.length} models from cache for provider "${id}" (${baseURL}) during registration; refresh continues in the background.`,
  )
  return {
    id,
    name: provider.name || 'LiteLLM (proxy)',
    activation: provider.activation ?? 'enabled',
    package: providerPackage,
    settings,
    headers: customHeaders,
    integrationID,
    usesConnectionCredential,
    signInCredential,
    credentialReloadRequired: false,
    refreshRequired: false,
    fromFallback: false,
    pendingPublication: true,
    cacheOnly: true,
    baseURL,
    apiKey,
    explicitApiKey: settingsApiKey,
    customHeaders: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
    filters,
    capabilities,
    compatibility,
    formatModelNames,
    modelNameTemplate,
    providerName,
    endpoints,
    requestTimeoutMs,
    routing,
    cacheKey,
    models,
    ownedModelIds: new Set<string>(),
    publishedModels: new Map<string, Model.Info>(),
    supersededModels: undefined,
  }
}

/**
 * Capture active connections before the provider transform can run. During
 * setup the host has not registered configured providers yet, so the source
 * construction path only sees the plugin's own integration. Prefetch the
 * integrations the host exposes (including provider-specific LiteLLM
 * integrations such as `litellm-team-a`) so synchronous hydration can
 * reproduce the exact credential-keyed cache identity.
 */
async function captureConnectedConfigs(
  context: Context,
  connectedConfigs: Map<string, ConnectedLiteLLM | undefined>,
): Promise<void> {
  const integrationIDs = new Set<string>()
  try {
    if (typeof context.integration?.list === 'function') {
      const listed = await context.integration.list()
      for (const integration of listed?.data ?? []) {
        const id = readString((integration as { id?: unknown }).id)
        if (id && isLiteLLMProvider(id, {})) integrationIDs.add(id)
      }
    }
  } catch {
    // Integration listing is host-dependent and best-effort.
  }
  await Promise.all(
    [...integrationIDs].map(async (integrationID) => {
      if (connectedConfigs.has(integrationID)) return
      connectedConfigs.set(integrationID, await readConnectedConfig(context, integrationID))
    }),
  )
}

function logInfo(message: string): void {
  console.log(message)
}

type RefreshOutcome = 'updated' | 'unchanged' | 'skipped' | 'failed'

async function refreshProviderSource(
  context: Context,
  source: ProviderSource,
  inFlight: Map<string, Promise<RefreshOutcome>>,
): Promise<RefreshOutcome> {
  // A credential switch can re-key the source while this refresh awaits, so
  // the refresh keeps the key it started with for its cache and registration.
  const cacheKey = source.cacheKey
  const activeRefresh = inFlight.get(cacheKey)
  if (activeRefresh) {
    const outcome = await activeRefresh
    if (source.refreshRequired) return refreshProviderSource(context, source, inFlight)
    return outcome
  }

  const savedAt = readModelCacheSavedAt(cacheKey)
  if (
    !source.refreshRequired &&
    savedAt !== null &&
    Date.now() - savedAt < REFRESH_MIN_INTERVAL_MS
  ) {
    return 'skipped'
  }

  let refresh!: Promise<RefreshOutcome>
  refresh = (async (): Promise<RefreshOutcome> => {
    try {
      // A sign-in's access token rotates; resolving the connection refreshes an
      // expiring one, so discovery does not run with a token that has expired.
      if (source.usesConnectionCredential && source.integrationID) {
        const connected = await readConnectedConfig(context, source.integrationID)
        if (
          connected?.apiKey &&
          (!connected.credentialID || signInReaches(connected.baseURL, source.baseURL))
        ) {
          source.apiKey = connected.apiKey
        }
      }
      const apiKey = source.apiKey
      const discovered = await withTimeout(
        discoverModels(
          source.baseURL,
          apiKey,
          source.customHeaders,
          source.id,
          source.filters,
          source.capabilities,
          {
            formatModelNames: source.formatModelNames,
            modelNameTemplate: source.modelNameTemplate,
            providerId: source.id,
            providerName: source.providerName,
          },
          source.endpoints,
          source.signInCredential,
          source.requestTimeoutMs,
        ),
        discoveryTimeoutMs(source.requestTimeoutMs),
      )
      if (!discovered || Object.keys(discovered.models).length === 0) return 'failed'
      if (apiKey !== source.apiKey || cacheKey !== source.cacheKey) return 'skipped'
      if (!shouldReplaceModelCache(cacheKey, discovered.partial)) {
        logInfo(
          `[opencode-litellm] Kept the cached model list for provider "${source.id}": the refresh had no model info, so it lacks reasoning efforts and costs.`,
        )
        return 'unchanged'
      }

      const models = toProviderModels(source.id, discovered.models, {
        providerPackage: source.package,
        responsesIds: new Set(discovered.responsesIds),
        hints: discovered.hints,
        compatibility: source.compatibility,
      })
      if (JSON.stringify(models) === JSON.stringify(source.models)) {
        writeModelCache(
          cacheKey,
          discovered.models,
          discovered.responsesIds,
          discovered.hints,
          discovered.displayNames,
          discovered.partial,
        )
        source.refreshRequired = false
        return 'unchanged'
      }

      const previousModels = source.models
      source.models = models
      try {
        await context.provider.reload()
      } catch (error) {
        source.models = previousModels
        throw error
      }

      writeModelCache(
        cacheKey,
        discovered.models,
        discovered.responsesIds,
        discovered.hints,
        discovered.displayNames,
        discovered.partial,
      )
      // A switch during the reload leaves the new credential's refresh pending.
      if (source.cacheKey === cacheKey) source.refreshRequired = false
      logInfo(
        `[opencode-litellm] Refreshed ${models.length} models for provider "${source.id}"; the provider registry was reloaded.`,
      )
      return 'updated'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logInfo(`[opencode-litellm] Background refresh failed for provider "${source.id}": ${message}`)
      return 'failed'
    } finally {
      if (inFlight.get(cacheKey) === refresh) inFlight.delete(cacheKey)
    }
  })()
  inFlight.set(cacheKey, refresh)
  return refresh
}

async function refreshConnectionCredential(
  context: Context,
  source: ProviderSource,
): Promise<boolean> {
  // The gate is the integration's presence, not the current credential choice:
  // setup may run before the user saves a credential, and the first save must
  // refresh this source instead of leaving it on the environment key.
  if (!source.integrationID) return false

  try {
    const connection = await context.integration.connection.active(source.integrationID)
    const credential = connection
      ? await context.integration.connection.resolve(connection)
      : undefined
    let connectionKey = connectionApiKey(credential)
    // A new sign-in may be for another proxy than the one this source points to.
    if (
      connectionKey !== undefined &&
      credential?.type === 'oauth' &&
      !signInReaches(readString(credential.metadata?.baseURL), source.baseURL)
    ) {
      connectionKey = undefined
    }
    const settingsApiKey = source.explicitApiKey
    let nextKey: string | undefined
    let nextUsesConnection: boolean
    let nextSignIn: boolean
    if (connectionKey !== undefined) {
      // An explicit settings apiKey stays first; a connection credential takes
      // over the environment/auto-detected key.
      nextKey = settingsApiKey ?? connectionKey
      nextUsesConnection = settingsApiKey === undefined
      // A sign-in token is bound to the proxy that issued it; a key is not.
      nextSignIn = nextUsesConnection && credential?.type === 'oauth'
    } else {
      // The connection credential is gone (the connection was removed or its
      // credential cleared): fall back through the stored credential / env key
      // — the same precedence `makeProviderSource` uses — instead of retaining
      // the previous connection key, which `runtimeSettings` would otherwise
      // materialize into provider settings.
      const storedKey = await getOpenCodeStoredApiKey(source.id)
      const envKey = process.env.LITELLM_API_KEY ?? process.env.LITELLM_MASTER_KEY
      nextKey = settingsApiKey ?? storedKey ?? envKey
      nextUsesConnection = false
      nextSignIn = false
    }
    if (
      nextKey === source.apiKey &&
      nextUsesConnection === source.usesConnectionCredential &&
      nextSignIn === source.signInCredential
    ) {
      return false
    }
    source.apiKey = nextKey
    source.usesConnectionCredential = nextUsesConnection
    source.signInCredential = nextSignIn
    // The cache key carries the credential identity, so a switch must re-key
    // the source; otherwise the partial-list guard reads the old credential's
    // cache. A sign-in is keyed by its credential id, as in makeProviderSource.
    const credentialID =
      nextUsesConnection && credential?.type === 'oauth' && connection?.type === 'credential'
        ? connection.id
        : undefined
    source.cacheKey = buildCacheKey(
      source.id,
      source.baseURL,
      source.filters,
      source.capabilities,
      {
        formatModelNames: source.formatModelNames,
        modelNameTemplate: source.modelNameTemplate,
        providerId: source.id,
        providerName: source.providerName,
      },
      credentialID ?? nextKey,
      source.endpoints,
    )
    // Publish the new credential's cached inventory with the reload, because
    // the partial-list guard keeps that cache instead of re-reading it.
    const cacheEntry = readModelCacheEntry(source.cacheKey)
    if (cacheEntry && Object.keys(cacheEntry.models).length > 0) {
      source.models = toProviderModels(source.id, cacheEntry.models, {
        providerPackage: source.package,
        responsesIds: new Set(cacheEntry.responsesIds),
        hints: cacheEntry.hints,
        compatibility: source.compatibility,
      })
    }
    source.credentialReloadRequired = true
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logInfo(`[opencode-litellm] Could not refresh credentials for provider "${source.id}": ${message}`)
    return false
  }
}

async function refreshProviderSources(
  context: Context,
  sources: ProviderSource[],
  inFlight: Map<string, Promise<RefreshOutcome>>,
): Promise<Map<string, RefreshOutcome>> {
  // Cache-only sources are provisional: reconcile replaces them with an
  // authoritative source on fresh connection data. Refreshing one before that
  // could adopt a new credential while retaining the old credential's cache
  // key and misfile its inventory under the previous credential.
  const refreshable = sources.filter((source) => !source.cacheOnly)
  const outcomes = new Map<string, RefreshOutcome>()
  for (const source of sources) outcomes.set(source.id, 'skipped')
  const pendingCredentialReload = refreshable.filter((source) => source.credentialReloadRequired)
  if (pendingCredentialReload.length > 0) {
    try {
      await context.provider.reload()
      for (const source of pendingCredentialReload) source.credentialReloadRequired = false
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logInfo(`[opencode-litellm] Could not reload providers after a credential switch: ${message}`)
      for (const source of refreshable) outcomes.set(source.id, 'failed')
      return outcomes
    }
  }

  await Promise.all(
    refreshable.map(async (source) => {
      outcomes.set(source.id, await refreshProviderSource(context, source, inFlight))
    }),
  )
  return outcomes
}

/**
 * LiteLLM-shaped providers the host currently exposes.
 *
 * OpenCode 2 registers user-configured providers *after* plugin setup, so the
 * list has to be re-read on later `provider.updated` events instead of being
 * trusted once at startup. Otherwise a `providers.litellm.settings.baseURL`
 * config is invisible to the plugin and discovery silently falls back to
 * auto-detection.
 */
async function listMatchingProviders(context: Context): Promise<ProviderInfo[]> {
  try {
    const providers = (await context.provider.list()).data
    return providers.filter((provider) =>
      isLiteLLMProvider(provider.id, asRecord(provider.settings)),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logInfo(`[opencode-litellm] Could not read configured providers: ${message}`)
    return []
  }
}

/**
 * Discover and add sources for LiteLLM providers that have appeared since the
 * last reconciliation. Ids already present are left untouched *unless* the
 * existing entry is a fallback that never came from a host-registered
 * provider — in that case it is replaced, so merging a late provider overrides
 * the option/env/auto-detected endpoint (including its baseURL and
 * credentials). Safe to call repeatedly (startup, `provider.updated`,
 * `session.created`). Returns sources that still need publishing via
 * `reload()` (new providers plus any whose previous publication failed).
 */
async function reconcileProviderSources(
  context: Context,
  pluginOptions: Record<string, unknown>,
  sources: Map<string, ProviderSource>,
  connectedConfigs?: Map<string, ConnectedLiteLLM | undefined>,
  provisionalApiKeys?: Map<string, string>,
): Promise<ProviderSource[]> {
  const changed: ProviderSource[] = []
  for (const provider of await listMatchingProviders(context)) {
    const existing = sources.get(provider.id)
    // Skip sources that are both configured (not a fallback) and already
    // published; a pending configured source must be returned so it is retried.
    if (existing && !existing.fromFallback && !existing.pendingPublication) continue
    const source = await makeProviderSource(
      context,
      provider,
      pluginOptions,
      connectedConfigs,
      provisionalApiKeys,
    )
    if (!source) continue
    // A source replacing this id's predecessor inherits its provenance
    // record: the exact entries the predecessor published (or an inherited
    // snapshot the predecessor itself had not spent yet). `providerName` and
    // `modelNameTemplate` are baked into discovered names at discovery time,
    // and ids alone cannot distinguish the plugin's stale rendering from an
    // entry the user curated under the same id — so the successor carries the
    // entries themselves, and its first merge replaces only entries that
    // still match (see mergeProviderModels). For a fallback predecessor this
    // is what re-renders its output with the configured provider's naming;
    // for a pending configured one it can only affect entries the failed
    // attempt actually published.
    if (existing) source.supersededModels = existing.supersededModels ?? existing.publishedModels
    sources.set(source.id, source)
    changed.push(source)
  }
  return changed
}

/**
 * Build and publish a source from the dialog's active credential.
 *
 * Called for the first connect with nothing bound yet, and to rebuild
 * dialog-built sources after a credential switch — a reconnect may move the
 * gateway to a new base URL or provider id, so those sources are re-derived
 * wholesale instead of key-refreshed.
 *
 * An existing source for the same id is left untouched unless it is a pure
 * auto-detection/dialog-built fallback (no explicit baseURL in
 * options/config): a fallback only stands in until a real endpoint is
 * known, so the dialog's answers take over from it. Explicit option/env
 * baseURLs — and host-registered providers — keep winning and are never
 * replaced. Replaced sources carry their provenance record (the exact
 * entries they published) so the successor's first merge re-renders its own
 * stale output while preserving curated entries, and sources
 * replaced under a different id are dropped from `sources` and marked in
 * `staleProviderIds` for removal from the provider registry.
 */
async function publishConnectedSource(
  context: Context,
  pluginOptions: Record<string, unknown>,
  sources: Map<string, ProviderSource>,
  staleProviderIds: Set<string>,
  replacing: ProviderSource[] = [],
): Promise<void> {
  try {
    const source = await makeProviderSource(context, undefined, pluginOptions)
    if (!source) return
    const existing = sources.get(source.id)
    if (existing && !(existing.fromFallback && !readString(existing.settings.baseURL))) return
    const previous = existing ?? replacing.find((candidate) => candidate.id === source.id)
    // Same carry as a configured provider replacing a fallback: the exact
    // entries the predecessor published let the first merge replace only
    // the predecessor's own output and preserve curated entries.
    if (previous) {
      source.ownedModelIds = new Set(previous.ownedModelIds)
      source.supersededModels = previous.supersededModels ?? previous.publishedModels
    }
    for (const previousSource of replacing) {
      if (previousSource.id === source.id) continue
      const mapped = sources.get(previousSource.id)
      if (mapped === previousSource) sources.delete(previousSource.id)
      // Absent from the map means an earlier attempt already removed it but
      // failed before reloading — still owed a registry removal. A different
      // live source under the id (e.g. a host-registered provider took over)
      // is left entirely alone.
      if (mapped === previousSource || mapped === undefined) {
        staleProviderIds.add(previousSource.id)
      }
    }
    sources.set(source.id, source)
    await context.provider.reload()
    source.pendingPublication = false
    logInfo(
      `[opencode-litellm] Registered provider "${source.id}" from the connected LiteLLM credential.`,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logInfo(`[opencode-litellm] Could not register the connected provider: ${message}`)
  }
}

/**
 * Session hooks for the providers this plugin owns. Each hook is scoped to
 * one provider id, so requests to other providers skip it entirely.
 *
 * - `http.request`: strips plugin-only settings, adds LiteLLM routing tags /
 *   spend metadata, and rewrites the model for configured request kinds.
 * - `http.response`: reads LiteLLM telemetry (cost, fallback, call id) and
 *   remembers `Retry-After` for throttled/error responses.
 * - `retry`: honors that `Retry-After` hint when the host is about to retry.
 *
 * `ensure()` registers hooks for sources added since the last call. Hosts
 * without session hooks are skipped.
 */
function createSessionHooks(
  context: Context,
  sources: ReadonlyMap<string, ProviderSource>,
  telemetryStats: Map<string, ProviderTelemetryStats>,
): { ensure(): void; dispose(): Promise<void> } {
  const registrations = new Map<
    string,
    Promise<Array<{ dispose(): Promise<void> } | undefined> | undefined>
  >()
  const retryHints = new Map<string, RetryAfterHint>()
  const requestStarts = new Map<string, number>()
  const requestKey = (
    sessionID: string,
    providerID: string,
    agentID: string,
    modelID: string,
    kind: string,
  ): string => `${sessionID}\u0000${providerID}\u0000${agentID}\u0000${modelID}\u0000${kind}`
  const retryKey = (
    sessionID: string,
    providerID: string,
    agentID: string,
    modelID: string,
  ): string => `${sessionID}\u0000${providerID}\u0000${agentID}\u0000${modelID}`

  return {
    ensure() {
      if (!context.session?.hook) return
      const hook = context.session.hook.bind(context.session)
      for (const providerID of sources.keys()) {
        if (registrations.has(providerID)) continue
        registrations.set(
          providerID,
          (async () => {
            const registerOptional = async (
              name: 'http.response' | 'retry',
              callback: (event: any) => void | Promise<void>,
            ): Promise<{ dispose(): Promise<void> } | undefined> => {
              try {
                return await hook(name, callback, { providerID })
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                logInfo(
                  `[opencode-litellm] Could not register the "${name}" hook for "${providerID}": ${message}`,
                )
                return undefined
              }
            }

            // Start all three registrations in the same tick. The request hook
            // is the primary one: if it fails, optional registrations are
            // disposed and the next `ensure()` retries.
            const requestPromise = hook(
              'http.request',
              async (event) => {
                // The id may have been replaced since the hook was registered.
                const source = sources.get(event.model.providerID)
                if (!source) return
                event.request = await applyRequestRouting(
                  event.request,
                  source.routing,
                  {
                    providerId: source.id,
                    providerName: source.providerName,
                    modelId: String(event.model.id ?? ''),
                    agent: String(event.agent ?? ''),
                    sessionId: String(event.sessionID ?? ''),
                    kind: event.kind,
                  },
                  PLUGIN_ONLY_SETTINGS,
                )
                requestStarts.set(
                  requestKey(
                    String(event.sessionID ?? ''),
                    source.id,
                    String(event.agent ?? ''),
                    String(event.model.id ?? ''),
                    String(event.kind ?? ''),
                  ),
                  Date.now(),
                )
              },
              { providerID },
            )
            const responsePromise = registerOptional('http.response', (event) => {
              const source = sources.get(event.model.providerID)
              if (!source) return
              const telemetry = readResponseTelemetry(event.response.headers)
              const modelID = String(event.model.id ?? '')
              const startKey = requestKey(
                String(event.sessionID ?? ''),
                source.id,
                String(event.agent ?? ''),
                modelID,
                String(event.kind ?? ''),
              )
              const started = requestStarts.get(startKey)
              if (started !== undefined) requestStarts.delete(startKey)
              const latencyMs = started !== undefined ? Math.max(0, Date.now() - started) : undefined
              const stats = recordResponseTelemetry(
                telemetryStats,
                source.id,
                telemetry,
                Date.now(),
                modelID,
                event.response.status,
                latencyMs,
              )
              if (
                event.response.status === 429 &&
                stats.rateLimited === RATE_LIMIT_WARNING_THRESHOLD
              ) {
                logInfo(
                  `[opencode-litellm] LiteLLM returned ${stats.rateLimited} rate-limit/quota responses for provider "${source.id}"; check the key budget or proxy limits.`,
                )
              }
              const key = retryKey(
                String(event.sessionID),
                source.id,
                String(event.agent ?? ''),
                modelID,
              )
              // A newer response supersedes any previous hint for this
              // request identity, so a stale hint can never retry a different
              // failed request.
              retryHints.delete(key)
              if (isRetryableStatus(event.response.status)) {
                const retryAfter = readRetryAfterMs(event.response.headers)
                if (retryAfter !== undefined) {
                  const delayMs = clampRetryAfterMs(retryAfter)
                  retryHints.set(key, {
                    delayMs,
                    status: event.response.status,
                    // Keep the hint long enough for the host to schedule the
                    // retry even when the header asks for a short delay.
                    expiresAt: Date.now() + Math.max(delayMs, 60_000),
                  })
                }
              }
              if (
                (telemetry.attemptedFallbacks ?? 0) > 0 ||
                telemetry.fallbackReason !== undefined
              ) {
                const details = [
                  telemetry.modelGroup ?? modelID,
                  telemetry.modelID ? `deployment=${telemetry.modelID}` : undefined,
                  telemetry.fallbackReason ? `reason=${telemetry.fallbackReason}` : undefined,
                  telemetry.callID ? `call=${telemetry.callID}` : undefined,
                ]
                  .filter(Boolean)
                  .join(' ')
                logInfo(
                  `[opencode-litellm] LiteLLM served a fallback response for "${modelID}"${details ? ` (${details})` : ''}.`,
                )
              }
              if (source.routing.logResponseCost && telemetry.cost !== undefined) {
                logInfo(
                  `[opencode-litellm] LiteLLM request cost $${telemetry.cost} for "${modelID}"${telemetry.callID ? ` (call=${telemetry.callID})` : ''}.`,
                )
              }
            })
            const retryPromise = registerOptional('retry', (event) => {
              const source = sources.get(event.model.providerID)
              if (!source) return
              const key = retryKey(
                String(event.sessionID),
                source.id,
                String(event.agent ?? ''),
                String(event.model.id ?? ''),
              )
              const hint = retryHints.get(key)
              if (!hint) return
              retryHints.delete(key)
              if (hint.expiresAt < Date.now()) return
              if (!isRetryableStatus(event.error?.status)) return
              // The hint must belong to this failure and the host must still
              // consider the request retryable; never flip an explicit refusal.
              if (event.error.status !== hint.status) return
              if (!event.decision?.retry) return
              event.decision = { retry: true, delay: hint.delayMs }
            })

            let requestRegistration: { dispose(): Promise<void> }
            try {
              requestRegistration = await requestPromise
            } catch (error) {
              const optional = await Promise.all([responsePromise, retryPromise])
              await Promise.all(optional.map((registration) => registration?.dispose()))
              throw error
            }
            const optional = await Promise.all([responsePromise, retryPromise])
            return [requestRegistration, ...optional]
          })().catch((error: unknown) => {
            // Forget the failure so the next `ensure()` retries.
            registrations.delete(providerID)
            const message = error instanceof Error ? error.message : String(error)
            logInfo(
              `[opencode-litellm] Could not register the request hook for "${providerID}": ${message}`,
            )
            return undefined
          }),
        )
      }
    },
    async dispose() {
      const settled = await Promise.all(registrations.values())
      registrations.clear()
      retryHints.clear()
      requestStarts.clear()
      await Promise.all(
        settled.flatMap((registrationsForProvider) =>
          (registrationsForProvider ?? []).map((registration) => registration?.dispose()),
        ),
      )
    },
  }
}

const definition = Plugin.define({
  id: 'opencode-litellm',
  async setup(context) {
    // OpenCode 1.18.x embeds a v2 plugin host whose context has no `provider`
    // domain. It still calls `setup` on any plugin that exports one, but those
    // versions are served by the `server()` entrypoint below. Bail out before
    // touching the logger so `server()`'s client-backed logging stays intact.
    if (!context.provider) return

    initV2Logging()

    const pluginOptions = asRecord(context.options)
    const sources = new Map<string, ProviderSource>()
    // Last connected-config reads seen during setup and reconciliation. The
    // provider transform runs synchronously, so it uses this snapshot to
    // rebuild a configured provider's cache key while the host re-registers it.
    const connectedConfigs = new Map<string, ConnectedLiteLLM | undefined>()
    // Keys written into live provider settings only for the reload gap by a
    // cache-only hydration: runtime requests authenticate with them, while
    // reconciliation recognizes and ignores them when resolving explicit config.
    const provisionalApiKeys = new Map<string, string>()
    // Providers the dialog replaced under a new id; the transform below
    // removes them from the registry on the next reload.
    const staleProviderIds = new Set<string>()
    const telemetryStats = new Map<string, ProviderTelemetryStats>()
    const sessionHooks = createSessionHooks(context, sources, telemetryStats)

    // Surface LiteLLM in the connect-provider dialog so gateways can be
    // connected from the web UI. Purely additive: a host without the
    // integration API, or a failed registration, keeps every other auth path.
    const integrationRegistration = await registerLiteLLMIntegration(context, (providerID) =>
      signInTarget(context, pluginOptions, providerID),
    )

    // First pass. On OpenCode 2 the host has not registered user-configured
    // providers yet, so this typically finds only built-ins; the event loop
    // below reconciles again when they appear.
    await reconcileProviderSources(
      context,
      pluginOptions,
      sources,
      connectedConfigs,
      provisionalApiKeys,
    )
    // With no configured provider, fall back to purely option/env-driven
    // discovery so `LITELLM_BASE_URL` and plugin options keep working.
    if (sources.size === 0) {
      const fallback = await makeProviderSource(
        context,
        undefined,
        pluginOptions,
        connectedConfigs,
      )
      if (fallback) sources.set(fallback.id, fallback)
    }
    if (sources.size === 0) {
      logInfo(
        '[opencode-litellm] No LiteLLM proxy found. Configure providers.litellm.settings.baseURL or start LiteLLM on port 4000/8000/8080.',
      )
    }
    // The transform runs synchronously when the host registers configured
    // providers. Resolve any provider-specific connections now so hydration
    // can compute their credential-scoped cache key.
    await captureConnectedConfigs(context, connectedConfigs)

    const providerRegistration = await context.provider.transform((editor) => {
      // Sources replaced under a different id leave their registry entries
      // behind; drop them before publishing the current sources.
      for (const id of staleProviderIds) editor.remove(id)
      staleProviderIds.clear()

      // On an instance reload the host registers configured providers after
      // setup and runs this transform. Hydrate them from the warm disk cache
      // right away so a session mid-turn never sees an empty model list while
      // the async reconcile is still building the authoritative source.
      for (const entry of editor.list()) {
        const provider = providerFromEditorEntry(entry)
        if (!provider) continue
        if (!isLiteLLMProvider(provider.id, asRecord(provider.settings))) continue
        if (sources.has(provider.id)) continue
        const hydrated = makeCachedProviderSource(provider, pluginOptions, connectedConfigs)
        if (!hydrated) continue
        if (
          hydrated.explicitApiKey === undefined &&
          hydrated.apiKey &&
          !hydrated.usesConnectionCredential
        ) {
          provisionalApiKeys.set(hydrated.id, hydrated.apiKey)
        }
        sources.set(hydrated.id, hydrated)
      }

      for (const source of sources.values()) {
        const current = editor.get(source.id)
        if (current) {
          editor.update(source.id, (provider) => {
            provider.package = source.package
            provider.name = source.name
            // Bind the provider to the integration its credential comes from,
            // so OpenCode keeps injecting the key after a credential switch.
            if (source.usesConnectionCredential && source.integrationID) {
              provider.integrationID = Integration.ID.make(source.integrationID)
            }
            const settings = {
              ...(provider.settings ?? {}),
              ...runtimeSettings(source),
            }
            // Integration-managed credentials never belong in settings,
            // even if a stale apiKey was materialized there previously.
            if (source.usesConnectionCredential) delete settings.apiKey
            provider.settings = settings
            if (Object.keys(source.headers).length > 0) {
              provider.headers = { ...provider.headers, ...source.headers }
            }
          })
          const merged = mergeProviderModels(
            current.models.values(),
            source.models,
            source.ownedModelIds,
            source.supersededModels,
            source.publishedModels,
          )
          source.ownedModelIds = merged.owned
          source.publishedModels = merged.published
          // The one-shot replacement snapshot is spent: later merges on this
          // source use the steady-state semantics alone.
          source.supersededModels = undefined
          editor.models.set(source.id, merged.models)
          if (!source.cacheOnly) provisionalApiKeys.delete(source.id)
        } else {
          source.ownedModelIds = new Set(source.models.map((model) => model.id))
          source.publishedModels = new Map(
            source.models.map((model) => [model.id, recordEntry(model)]),
          )
          // Nothing to replace under a brand-new provider id: any inherited
          // snapshot is spent here too, so it never leaks into a later merge.
          source.supersededModels = undefined
          editor.add({
            info: {
              ...Provider.Info.empty(Provider.ID.make(source.id)),
              name: source.name,
              activation: source.activation,
              package: source.package,
              settings: runtimeSettings(source),
              headers: source.headers,
              // With `integrationID` set, OpenCode resolves the API key from
              // the connected credential at request time — the key itself
              // never enters provider settings.
              ...(source.usesConnectionCredential && source.integrationID
                ? { integrationID: Integration.ID.make(source.integrationID) }
                : {}),
            },
            models: source.models,
          })
          if (!source.cacheOnly) provisionalApiKeys.delete(source.id)
        }
      }
      // The initial transform is itself the publication step for sources built
      // during setup, so they are no longer "pending" after this point. A
      // cache-hydrated source stays pending so reconcile replaces it with the
      // authoritative source (and its refreshed credential/base URL) soon.
      for (const source of sources.values()) {
        if (!source.cacheOnly) source.pendingPublication = false
      }
      sessionHooks.ensure()
    })

    sessionHooks.ensure()

    const controller = new AbortController()
    const inFlight = new Map<string, Promise<RefreshOutcome>>()

    // Reconciliation is kicked off from the event loop, which must not block on
    // discovery. Overlapping triggers are folded into one follow-up pass, so a
    // provider that shows up mid-discovery is neither missed nor discovered
    // twice.
    let reconcileRunning: Promise<void> | null = null
    let reconcileAgain = false

    const reconcileOnce = async (): Promise<void> => {
      // A newly built source is only "published" once `reload()` succeeds. Until
      // then it stays `pendingPublication`, so the next pass returns and retries
      // it instead of skipping it forever after a transient reload failure.
      let pending: ProviderSource[]
      try {
        pending = await reconcileProviderSources(
          context,
          pluginOptions,
          sources,
          connectedConfigs,
          provisionalApiKeys,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Could not reconcile configured providers: ${message}`)
        return
      }
      if (pending.length === 0) return
      try {
        await context.provider.reload()
        for (const source of pending) {
          source.pendingPublication = false
          provisionalApiKeys.delete(source.id)
        }
        logInfo(
          `[opencode-litellm] Registered ${pending.length} newly configured LiteLLM provider(s).`,
        )
      } catch (error) {
        // Leave `pendingPublication` set so the next trigger retries instead of
        // treating these sources as already published.
        const message = error instanceof Error ? error.message : String(error)
        logInfo(
          `[opencode-litellm] Could not reload providers after discovering a new provider; will retry: ${message}`,
        )
      }
    }

    const reconcileAndReload = async (): Promise<void> => {
      if (reconcileRunning) {
        reconcileAgain = true
        return reconcileRunning
      }
      reconcileRunning = (async () => {
        do {
          reconcileAgain = false
          await reconcileOnce()
        } while (reconcileAgain)
      })().finally(() => {
        reconcileRunning = null
        // A trigger can land in the gap between the loop's final check and this
        // continuation. Without re-checking, that update would be dropped.
        if (reconcileAgain) void reconcileAndReload()
      })
      return reconcileRunning
    }

    const STATUS_TIMEOUT_MS = 5000
    const collectStatuses = async (
      options: {
        provider?: string
        includeHealth?: boolean
        includeUsage?: boolean
        includeModelHealth?: boolean
        includeSpend?: boolean
      } = {},
    ): Promise<ProviderStatusSummary[]> => {
      const current = [...sources.values()].filter(
        (source) => !options.provider || source.id === options.provider,
      )
      const includeHealth = options.includeHealth !== false
      const includeUsage = options.includeUsage !== false
      return Promise.all(
        current.map(async (source) => {
          const timeoutMs = Math.min(source.requestTimeoutMs, STATUS_TIMEOUT_MS)
          const includeModelHealth =
            options.includeModelHealth !== undefined
              ? options.includeModelHealth
              : readIncludeModelHealth(source.settings)
          const includeSpend =
            options.includeSpend !== undefined
              ? options.includeSpend
              : readIncludeSpend(source.settings)
          // Sign-in tokens rotate; resolve the current connection for the
          // probe without changing the source's cache identity.
          let probeKey = source.apiKey
          if (source.usesConnectionCredential && source.integrationID) {
            const connected = await readConnectedConfig(context, source.integrationID)
            if (
              connected?.apiKey &&
              (!connected.credentialID || signInReaches(connected.baseURL, source.baseURL))
            ) {
              probeKey = connected.apiKey
            }
          }
          const budgetWarningPercent = readBudgetWarningPercent(source.settings)
          const [health, usageResult, modelHealthResult, spendResult] = await Promise.all([
            includeHealth
              ? probeLiteLLMHealth(
                  source.baseURL,
                  probeKey,
                  source.customHeaders,
                  source.endpoints,
                  timeoutMs,
                  source.signInCredential,
                )
              : Promise.resolve(undefined),
            includeUsage
              ? fetchKeyUsage(source.baseURL, probeKey, source.customHeaders, timeoutMs)
              : Promise.resolve(undefined),
            includeModelHealth
              ? fetchModelHealth(
                  source.baseURL,
                  probeKey,
                  source.customHeaders,
                  Math.min(source.requestTimeoutMs, 30_000),
                )
              : Promise.resolve(undefined),
            includeSpend
              ? fetchSpendSummary(
                  source.baseURL,
                  probeKey,
                  source.customHeaders,
                  Math.min(source.requestTimeoutMs, 10_000),
                )
              : Promise.resolve(undefined),
          ])
          const lowBudget = budgetWarning(usageResult?.usage, budgetWarningPercent)
          if (lowBudget) {
            logInfo(`[opencode-litellm] Provider "${source.id}": ${lowBudget}.`)
          }
          return {
            id: source.id,
            name: source.name,
            baseURL: source.baseURL,
            modelCount: source.models.length,
            modelIds: source.models.map((model) => String(model.id)),
            fallbackSource: source.fromFallback,
            cacheSavedAt: readModelCacheSavedAt(source.cacheKey) ?? undefined,
            health,
            usage: usageResult?.usage,
            usageError: usageResult?.usage ? undefined : usageResult?.error,
            usageStatus: usageResult?.status,
            modelHealth: modelHealthResult?.health,
            modelHealthError:
              modelHealthResult && !modelHealthResult.health ? modelHealthResult.error : undefined,
            modelHealthStatus: modelHealthResult?.status,
            spend: spendResult?.spend,
            spendError: spendResult && !spendResult.spend ? spendResult.error : undefined,
            spendStatus: spendResult?.status,
            budgetWarningPercent,
            stats: telemetryStats.get(source.id),
          }
        }),
      )
    }

    // /litellm-refresh: force an immediate model refresh for every owned
    // provider, bypassing the background throttle. /litellm-status: show a
    // health/spend summary. Both log and post a synthetic session message so
    // the result is visible in TUI, Desktop and web clients.
    const postCommandResult = async (sessionID: string, text: string): Promise<void> => {
      logInfo(`[opencode-litellm] ${text}`)
      if (typeof context.session?.synthetic !== 'function') return
      try {
        await context.session.synthetic({
          sessionID: sessionID as never,
          text,
          description: 'LiteLLM',
          // Display only: never start a model turn from command feedback.
          resume: false,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Could not post the command result to the session: ${message}`)
      }
    }
    const runManualRefresh = async (): Promise<string> => {
      await reconcileAndReload()
      const current = [...sources.values()]
      for (const source of current) source.refreshRequired = true
      const outcomes = await refreshProviderSources(context, current, inFlight)
      return current.length === 0
        ? 'Manual refresh: no LiteLLM providers registered.'
        : `Manual refresh: ${current
            .map((source) => `${source.id}=${outcomes.get(source.id) ?? 'skipped'}`)
            .join(', ')}.`
    }
    let commandRegistration: { dispose(): Promise<void> } | undefined
    if (context.command?.transform) {
      try {
        commandRegistration = await context.command.transform((editor) => {
          editor.add({
            name: 'litellm-refresh',
            description: 'Refresh LiteLLM models from the configured proxy now',
            execute: async (input) => {
              await postCommandResult(input.sessionID, await runManualRefresh())
            },
          })
          editor.add({
            name: 'litellm-status',
            description: 'Show LiteLLM proxy health, model counts and spend/budget summary',
            execute: async (input) => {
              await reconcileAndReload()
              const report = formatStatusReport(await collectStatuses())
              await postCommandResult(input.sessionID, report)
            },
          })
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Could not register the LiteLLM commands: ${message}`)
      }
    }

    // RPC lets the TUI part fetch the authoritative server report (including
    // connection-managed credentials and telemetry stats) and trigger refresh.
    let rpcRegistration: { dispose(): Promise<void> } | undefined
    if (context.rpc?.register) {
      try {
        rpcRegistration = await context.rpc.register(LiteLLMRpc, {
          status: async (input) => {
            const request = asRecord(input)
            const statuses = await collectStatuses({
              provider:
                typeof request.provider === 'string' && request.provider.trim()
                  ? request.provider.trim()
                  : undefined,
              includeHealth:
                typeof request.includeHealth === 'boolean' ? request.includeHealth : undefined,
              includeUsage:
                typeof request.includeUsage === 'boolean' ? request.includeUsage : undefined,
              includeModelHealth:
                typeof request.includeModelHealth === 'boolean'
                  ? request.includeModelHealth
                  : undefined,
              includeSpend:
                typeof request.includeSpend === 'boolean' ? request.includeSpend : undefined,
            })
            return { report: formatStatusReport(statuses) }
          },
          refresh: async () => ({ text: await runManualRefresh() }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Could not register the status RPC: ${message}`)
      }
    }

    // Opt-in agent tool exposing the same status report inline. Disabled by
    // default so it does not add a tool to every session; enable with the
    // `statusTool: true` plugin option or LITELLM_STATUS_TOOL=true.
    const statusToolEnabled =
      pluginOptions.statusTool === true || process.env.LITELLM_STATUS_TOOL === 'true'
    let toolRegistration: { dispose(): Promise<void> } | undefined
    if (statusToolEnabled && context.tool?.transform) {
      try {
        toolRegistration = await context.tool.transform((editor) => {
          editor.add({
            name: 'litellm_status',
            description:
              'Report LiteLLM proxy health, model counts, key spend/budget and observed response cost/fallbacks.',
            // Offer the tool to the model directly; omit Code Mode so agents
            // that do not use the `execute` wrapper can still call it.
            options: { codemode: false },
            input: {
              type: 'object',
              properties: {
                provider: {
                  type: 'string',
                  description: 'Only report the provider with this id.',
                },
                includeHealth: {
                  type: 'boolean',
                  description: 'Probe the proxy readiness endpoint (default true).',
                },
                includeUsage: {
                  type: 'boolean',
                  description: 'Read key spend and budget from /key/info (default true).',
                },
                includeModelHealth: {
                  type: 'boolean',
                  description:
                    'Query per-deployment health from /health (opt-in; may send real test requests).',
                },
                includeSpend: {
                  type: 'boolean',
                  description: 'Read reported spend over the last 7 days from /spend/logs (opt-in).',
                },
              },
              additionalProperties: false,
            },
            execute: async (input: unknown) => {
              const request =
                input && typeof input === 'object'
                  ? (input as Record<string, unknown>)
                  : ({} as Record<string, unknown>)
              const statuses = await collectStatuses({
                provider:
                  typeof request.provider === 'string' && request.provider.trim()
                    ? request.provider.trim()
                    : undefined,
                includeHealth:
                  typeof request.includeHealth === 'boolean'
                    ? request.includeHealth
                    : undefined,
                includeUsage:
                  typeof request.includeUsage === 'boolean' ? request.includeUsage : undefined,
                includeModelHealth:
                  typeof request.includeModelHealth === 'boolean'
                    ? request.includeModelHealth
                    : undefined,
                includeSpend:
                  typeof request.includeSpend === 'boolean' ? request.includeSpend : undefined,
              })
              const report = formatStatusReport(statuses)
              return { content: report }
            },
          })
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Could not register the status tool: ${message}`)
      }
    }

    void (async () => {
      try {
        for await (const event of context.event.subscribe({ signal: controller.signal })) {
          if (event.type === 'provider.updated') {
            void reconcileAndReload()
            continue
          }
          if (event.type === 'credential.switched') {
            // A switch can invalidate the connection snapshot used by
            // synchronous cache hydration; later hydrations fall back to
            // explicit/stored/env credentials until reconciliation re-reads.
            connectedConfigs.clear()
            // A cache-only source is still provisional. Rebuild it from the
            // freshly switched credential now instead of refreshing it under
            // the old cache identity or waiting for another event.
            if (
              [...sources.values()].some(
                (source) =>
                  source.cacheOnly &&
                  (source.integrationID === undefined ||
                    source.integrationID === event.data.integrationID),
              )
            ) {
              await reconcileAndReload()
            }
            // Sources the plugin built from the dialog re-derive everything
            // (key, baseURL, provider id) from the active connection, so a
            // reconnect can legitimately move them to a different gateway.
            // Configured sources only refresh their key: config outranks the
            // dialog for everything but the key.
            const dialogBuilt = [...sources.values()].filter(
              (source) =>
                source.integrationID === event.data.integrationID &&
                source.fromFallback &&
                source.usesConnectionCredential &&
                !readString(source.settings.baseURL),
            )
            const changedSources = (await Promise.all(
              [...sources.values()]
                .filter(
                  (source) =>
                    source.integrationID === event.data.integrationID && !source.cacheOnly,
                )
                .map(async (source) =>
                  (await refreshConnectionCredential(context, source)) ? source : undefined,
                ),
            )).filter((source): source is ProviderSource => source !== undefined)
            for (const source of changedSources) {
              source.credentialReloadRequired = true
              source.refreshRequired = true
            }
            const keyOnlySources = changedSources.filter((source) => !dialogBuilt.includes(source))
            if (keyOnlySources.length > 0) {
              await refreshProviderSources(context, keyOnlySources, inFlight)
            }
            if (
              event.data.integrationID === LITELLM_INTEGRATION_ID &&
              (dialogBuilt.length > 0 || changedSources.length === 0)
            ) {
              // Rebuild dialog-built sources from the fresh credential — or,
              // when no source is bound yet, publish the first one, taking
              // over from a keyless auto-detection fallback if one exists.
              await publishConnectedSource(
                context,
                pluginOptions,
                sources,
                staleProviderIds,
                dialogBuilt,
              )
            }
            continue
          }
          if (event.type !== 'session.created') continue
          // Retry hook registrations that failed, even when nothing reloads.
          sessionHooks.ensure()
          void (async () => {
            await reconcileAndReload()
            await refreshProviderSources(context, [...sources.values()], inFlight)
          })()
        }
      } catch (error) {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        logInfo(`[opencode-litellm] Event subscription failed: ${message}`)
      }
    })()

    // A provider can register during setup's own auto-detection probes, before
    // the subscription above is established; that `provider.updated` would be
    // lost until the next session. One idempotent pass right after subscribing
    // closes that window.
    void reconcileAndReload()

    return async () => {
      controller.abort()
      await providerRegistration.dispose()
      await sessionHooks.dispose()
      await commandRegistration?.dispose()
      await rpcRegistration?.dispose()
      await toolRegistration?.dispose()
      await integrationRegistration?.dispose()
    }
  },
})

export default definition
