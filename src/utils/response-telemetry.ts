// LiteLLM response telemetry and retry hints. LiteLLM reports the billed cost,
// deployment id, call id, and any proxy-side fallback attempts through
// response headers; its Retry-After on 429/503 should drive client retries.

export const MAX_RETRY_AFTER_MS = 60_000
export const RATE_LIMIT_WARNING_THRESHOLD = 3

export interface LiteLLMResponseTelemetry {
  cost?: number
  callID?: string
  modelID?: string
  modelGroup?: string
  attemptedFallbacks?: number
  fallbackReason?: string
  maxRetries?: number
}

export interface RetryAfterHint {
  delayMs: number
  expiresAt: number
  /** HTTP status of the response that supplied the hint. */
  status: number
}

/** In-memory response telemetry observed for one model since startup. */
export interface ModelTelemetryStats {
  responses: number
  fallbacks: number
  rateLimited: number
  totalCost: number
  totalLatencyMs: number
  latencySamples: number
  lastCallID?: string
  lastModelID?: string
  lastResponseAt?: number
}

/** In-memory response telemetry observed for one provider since startup. */
export interface ProviderTelemetryStats {
  responses: number
  fallbacks: number
  rateLimited: number
  totalCost: number
  totalLatencyMs: number
  latencySamples: number
  lastCost?: number
  lastCallID?: string
  lastModelID?: string
  lastModelGroup?: string
  lastFallbackReason?: string
  lastResponseAt?: number
  models: Record<string, ModelTelemetryStats>
}

/** Fold one response's LiteLLM telemetry into the provider's running stats. */
export function recordResponseTelemetry(
  stats: Map<string, ProviderTelemetryStats>,
  providerID: string,
  telemetry: LiteLLMResponseTelemetry,
  now = Date.now(),
  logicalModelID?: string,
  httpStatus?: number,
  latencyMs?: number,
): ProviderTelemetryStats {
  let entry = stats.get(providerID)
  if (!entry) {
    entry = {
      responses: 0,
      fallbacks: 0,
      rateLimited: 0,
      totalCost: 0,
      totalLatencyMs: 0,
      latencySamples: 0,
      models: {},
    }
    stats.set(providerID, entry)
  }
  const fallback =
    (telemetry.attemptedFallbacks ?? 0) > 0 || telemetry.fallbackReason !== undefined
  const rateLimited = httpStatus === 429
  entry.responses += 1
  entry.lastResponseAt = now
  if (rateLimited) entry.rateLimited += 1
  if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0) {
    entry.totalLatencyMs += latencyMs
    entry.latencySamples += 1
  }
  if (telemetry.cost !== undefined) {
    entry.totalCost += telemetry.cost
    entry.lastCost = telemetry.cost
  }
  if (telemetry.callID !== undefined) entry.lastCallID = telemetry.callID
  if (telemetry.modelID !== undefined) entry.lastModelID = telemetry.modelID
  if (telemetry.modelGroup !== undefined) entry.lastModelGroup = telemetry.modelGroup
  if (fallback) {
    entry.fallbacks += 1
    if (telemetry.fallbackReason !== undefined) entry.lastFallbackReason = telemetry.fallbackReason
  }
  if (logicalModelID) {
    let model = entry.models[logicalModelID]
    if (!model) {
      model = {
        responses: 0,
        fallbacks: 0,
        rateLimited: 0,
        totalCost: 0,
        totalLatencyMs: 0,
        latencySamples: 0,
      }
      entry.models[logicalModelID] = model
    }
    model.responses += 1
    model.lastResponseAt = now
    if (rateLimited) model.rateLimited += 1
    if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0) {
      model.totalLatencyMs += latencyMs
      model.latencySamples += 1
    }
    if (telemetry.cost !== undefined) model.totalCost += telemetry.cost
    if (telemetry.callID !== undefined) model.lastCallID = telemetry.callID
    if (telemetry.modelID !== undefined) model.lastModelID = telemetry.modelID
    if (fallback) model.fallbacks += 1
  }
  return entry
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

function readNumber(value: string | null): number | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function readText(value: string | null): string | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** Read the LiteLLM-specific response headers. Missing/malformed values are omitted. */
export function readResponseTelemetry(headers: Headers): LiteLLMResponseTelemetry {
  const telemetry: LiteLLMResponseTelemetry = {}
  const cost = readNumber(headers.get('x-litellm-response-cost'))
  if (cost !== undefined) telemetry.cost = cost
  const callID = readText(headers.get('x-litellm-call-id'))
  if (callID) telemetry.callID = callID
  const modelID = readText(headers.get('x-litellm-model-id'))
  if (modelID) telemetry.modelID = modelID
  const modelGroup = readText(headers.get('x-litellm-model-group'))
  if (modelGroup) telemetry.modelGroup = modelGroup
  const fallbacks = readNumber(headers.get('x-litellm-attempted-fallbacks'))
  if (fallbacks !== undefined) telemetry.attemptedFallbacks = fallbacks
  const fallbackReason = readText(headers.get('x-litellm-fallback-reason'))
  if (fallbackReason) telemetry.fallbackReason = fallbackReason
  const maxRetries = readNumber(headers.get('x-litellm-max-retries'))
  if (maxRetries !== undefined) telemetry.maxRetries = maxRetries
  return telemetry
}

/**
 * Parse a `Retry-After` header into milliseconds. Supports both delta-seconds
 * and HTTP-date forms; returns undefined when absent or unparseable.
 */
export function readRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const raw = headers.get('retry-after')
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    if (trimmed.startsWith('-')) return undefined
    return Math.max(0, Math.round(Number(trimmed) * 1000))
  }
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - now)
}

/** Whether a status code is worth a client retry when LiteLLM asked for one. */
export function isRetryableStatus(status: number | undefined): boolean {
  return status !== undefined && RETRYABLE_STATUSES.has(status)
}

/** Store a Retry-After hint keyed by session/model, capped to a sane delay. */
export function clampRetryAfterMs(delayMs: number): number {
  if (!Number.isFinite(delayMs)) return 0
  return Math.min(Math.max(0, Math.round(delayMs)), MAX_RETRY_AFTER_MS)
}
