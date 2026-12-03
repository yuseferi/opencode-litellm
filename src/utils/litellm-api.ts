import type {
  LiteLLMModel,
  LiteLLMModelInfo,
  LiteLLMModelInfoEntry,
  LiteLLMModelInfoResponse,
  LiteLLMModelsResponse,
} from '../types'
import { CAPABILITY_FLAGS } from './model-capabilities'
import { resolveReasoningEfforts } from './reasoning-efforts'

export const DEFAULT_LITELLM_URL = 'http://localhost:4000'
const MODELS_ENDPOINT = '/v1/models'
const MODEL_INFO_ENDPOINT = '/v1/model/info'
// Health checks fail fast so auto-detection stays snappy; the actual
// discovery fetches get a generous budget because `/v1/model/info`
// payloads from remote proxies with many database-defined models can
// be large and slow to generate.
const HEALTH_TIMEOUT_MS = 3000
const DEFAULT_FETCH_TIMEOUT_MS = 15000

/**
 * Per-request timeout for discovery fetches (`/v1/models`,
 * `/v1/model/info`), overridable via `LITELLM_REQUEST_TIMEOUT_MS` for
 * proxies that legitimately need longer than the 15 s default (issue
 * #20). Invalid values fall back to the default.
 */
export function getRequestTimeoutMs(): number {
  const raw = process.env.LITELLM_REQUEST_TIMEOUT_MS
  if (!raw) return DEFAULT_FETCH_TIMEOUT_MS
  // Number() (not parseInt) so '12.5' or '60abc' fall back to the
  // default instead of silently truncating to a bogus 12 ms timeout.
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_FETCH_TIMEOUT_MS
  return parsed
}

/**
 * Normalise a base URL so the rest of the plugin can rely on a
 * predictable shape (no trailing slash, no `/v1` suffix).
 */
export function normalizeBaseURL(baseURL: string = DEFAULT_LITELLM_URL): string {
  let normalized = baseURL.replace(/\/+$/, '')
  if (normalized.endsWith('/v1')) {
    normalized = normalized.slice(0, -3)
  }
  return normalized
}

/**
 * Optional overrides for where discovery looks. Each field is left unset when
 * it matches the default, so default configs keep their cache identity.
 */
export interface DiscoveryEndpoints {
  /** Host serving the model-info endpoint when it differs from the model host. */
  managementBaseURL?: string
  modelsEndpoint?: string
  modelInfoEndpoint?: string
}

function readEndpointPath(raw: unknown, fallback: string): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return path === fallback ? undefined : path
}

function readNonEmpty(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

/**
 * Read `managementBaseURL`, `modelsEndpoint` and `modelInfoEndpoint` from a
 * provider's options/settings, falling back to `LITELLM_MANAGEMENT_BASE_URL`,
 * `LITELLM_MODELS_ENDPOINT` and `LITELLM_MODEL_INFO_ENDPOINT`.
 */
export function readDiscoveryEndpoints(options: Record<string, unknown>): DiscoveryEndpoints {
  const management =
    readNonEmpty(options.managementBaseURL) ?? readNonEmpty(process.env.LITELLM_MANAGEMENT_BASE_URL)
  const models = readEndpointPath(
    options.modelsEndpoint ?? process.env.LITELLM_MODELS_ENDPOINT,
    MODELS_ENDPOINT,
  )
  const info = readEndpointPath(
    options.modelInfoEndpoint ?? process.env.LITELLM_MODEL_INFO_ENDPOINT,
    MODEL_INFO_ENDPOINT,
  )
  const endpoints: DiscoveryEndpoints = {}
  if (management) endpoints.managementBaseURL = normalizeBaseURL(management)
  if (models) endpoints.modelsEndpoint = models
  if (info) endpoints.modelInfoEndpoint = info
  return endpoints
}

/** Build a full URL for a given API endpoint. */
export function buildAPIURL(baseURL: string, endpoint: string = MODELS_ENDPOINT): string {
  return `${normalizeBaseURL(baseURL)}${endpoint}`
}

function buildHeaders(apiKey?: string, customHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  const key = apiKey ?? process.env.LITELLM_API_KEY ?? process.env.LITELLM_MASTER_KEY
  if (key) {
    headers['Authorization'] = `Bearer ${key}`
  }
  if (customHeaders) {
    Object.assign(headers, customHeaders)
  }
  return headers
}

/** Lightweight ping to see whether a LiteLLM server is reachable. */
export async function checkLiteLLMHealth(
  baseURL: string = DEFAULT_LITELLM_URL,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  endpoints: DiscoveryEndpoints = {},
): Promise<boolean> {
  const ping = async (url: string): Promise<boolean> => {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: buildHeaders(apiKey, customHeaders),
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      })
      // 401 still means a server is alive — we just don't have the right
      // credentials. Surface that as "unhealthy" so the user is prompted
      // to set LITELLM_API_KEY.
      return response.ok
    } catch {
      return false
    }
  }
  if (await ping(buildAPIURL(baseURL, endpoints.modelsEndpoint))) return true
  // A proxy whose model host has no usable models endpoint can still be
  // healthy on the management host.
  return ping(infoURL(baseURL, endpoints))
}

/** Discover all models exposed by a LiteLLM proxy. */
export async function discoverLiteLLMModels(
  baseURL: string = DEFAULT_LITELLM_URL,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  endpoints: DiscoveryEndpoints = {},
): Promise<LiteLLMModel[]> {
  const url = buildAPIURL(baseURL, endpoints.modelsEndpoint)
  const response = await fetch(url, {
    method: 'GET',
    headers: buildHeaders(apiKey, customHeaders),
    signal: AbortSignal.timeout(getRequestTimeoutMs()),
  })

  if (!response.ok) {
    throw new Error(`LiteLLM responded with HTTP ${response.status} ${response.statusText}`)
  }

  const data = (await response.json()) as LiteLLMModelsResponse
  return data.data ?? []
}

function infoURL(baseURL: string, endpoints: DiscoveryEndpoints): string {
  return buildAPIURL(
    endpoints.managementBaseURL ?? baseURL,
    endpoints.modelInfoEndpoint ?? MODEL_INFO_ENDPOINT,
  )
}

/** Fetch the raw `/v1/model/info` entries from the management host (or `baseURL`). */
export async function fetchLiteLLMModelInfoEntries(
  baseURL: string = DEFAULT_LITELLM_URL,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  endpoints: DiscoveryEndpoints = {},
): Promise<LiteLLMModelInfoEntry[]> {
  const response = await fetch(infoURL(baseURL, endpoints), {
    method: 'GET',
    headers: buildHeaders(apiKey, customHeaders),
    signal: AbortSignal.timeout(getRequestTimeoutMs()),
  })

  if (!response.ok) {
    throw new Error(`LiteLLM responded with HTTP ${response.status} ${response.statusText}`)
  }

  const data = (await response.json()) as LiteLLMModelInfoResponse
  return data.data ?? []
}

/**
 * Build a model list from `/v1/model/info` entries, for proxies whose models
 * endpoint is unusable. Duplicate `model_name`s (several deployments behind
 * one name) collapse to the first entry.
 */
export function modelsFromInfoEntries(entries: LiteLLMModelInfoEntry[]): LiteLLMModel[] {
  const models = new Map<string, LiteLLMModel>()
  for (const entry of entries) {
    if (!entry.model_name || models.has(entry.model_name)) continue
    const info = entry.model_info
    models.set(entry.model_name, {
      id: entry.model_name,
      object: 'model',
      ...(info?.mode !== undefined ? { mode: info.mode } : {}),
      ...(info?.max_input_tokens !== undefined ? { max_input_tokens: info.max_input_tokens } : {}),
      ...(info?.max_output_tokens !== undefined ? { max_output_tokens: info.max_output_tokens } : {}),
    })
  }
  return [...models.values()]
}

/** Index `/v1/model/info` entries by every alias LiteLLM may use for a model. */
export function buildModelInfoMap(entries: LiteLLMModelInfoEntry[]): Map<string, LiteLLMModelInfo> {
  const infoByName = new Map<string, LiteLLMModelInfo>()
  for (const entry of entries) {
    if (!entry.model_info) continue
    // Some deployments set capability flags on the params block rather
    // than inside model_info. Fill those gaps so enrichment sees them.
    const info: LiteLLMModelInfo = { ...entry.model_info }
    for (const flag of CAPABILITY_FLAGS) {
      const paramsValue = entry.litellm_params?.[flag]
      if (info[flag] == null && typeof paramsValue === 'boolean') {
        info[flag] = paramsValue
      }
    }

    info.supports_reasoning_efforts = resolveReasoningEfforts(info, entry.litellm_params)

    // Index under every alias LiteLLM may use for this model — the
    // `/v1/models` id can match any of them depending on how the
    // deployment names its entries (alias vs upstream model string).
    const keys = [
      entry.model_name,
      entry.model_info.key,
      typeof entry.litellm_params?.model === 'string' ? entry.litellm_params.model : undefined,
    ]
    for (const key of keys) {
      if (key && !infoByName.has(key)) {
        infoByName.set(key, info)
      }
    }
  }
  return infoByName
}

/**
 * Fetch per-model metadata (`mode`, token limits, capability flags and the
 * optional `display_name`) from `/v1/model/info`, keyed by model name.
 * `/v1/models` omits these fields for database-defined models, so
 * classification (e.g. filtering out embedding models) relies on this
 * endpoint.
 */
export async function discoverLiteLLMModelInfo(
  baseURL: string = DEFAULT_LITELLM_URL,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  endpoints: DiscoveryEndpoints = {},
): Promise<Map<string, LiteLLMModelInfo>> {
  return buildModelInfoMap(await fetchLiteLLMModelInfoEntries(baseURL, apiKey, customHeaders, endpoints))
}

/**
 * Use an explicit LITELLM_BASE_URL when set; otherwise try `ports` on localhost,
 * by default the most common ones. The default `litellm --port` is 4000, with
 * 8000 and 8080 also common.
 */
export async function autoDetectLiteLLM(
  apiKey?: string,
  customHeaders?: Record<string, string>,
  ports: readonly number[] = [4000, 8000, 8080],
): Promise<string | null> {
  const configuredBaseURL = process.env.LITELLM_BASE_URL?.trim()
  if (configuredBaseURL) return normalizeBaseURL(configuredBaseURL)

  for (const port of ports) {
    const baseURL = `http://localhost:${port}`
    if (await checkLiteLLMHealth(baseURL, apiKey, customHeaders)) {
      return baseURL
    }
  }
  return null
}
