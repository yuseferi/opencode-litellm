// Proxy health and spend/budget visibility for the `/litellm-status` command
// and the opt-in `litellm_status` tool. Network helpers degrade to structured
// errors rather than throwing, so a status report always renders.

import {
  buildAPIURL,
  normalizeBaseURL,
  sameOriginURL,
  type DiscoveryEndpoints,
} from './litellm-api'
import type { ProviderTelemetryStats } from './response-telemetry'

export interface HealthProbeResult {
  healthy: boolean
  status?: number
  latencyMs: number
  db?: string
  version?: string
  error?: string
}

export interface KeyUsageInfo {
  spend?: number
  maxBudget?: number
  budgetDuration?: string
  budgetResetAt?: string
  keyAlias?: string
  rpmLimit?: number
  tpmLimit?: number
  models?: string[]
}

export interface KeyUsageResult {
  usage?: KeyUsageInfo
  status?: number
  error?: string
}

export interface ProviderStatusSummary {
  id: string
  name: string
  baseURL: string
  modelCount: number
  modelIds: string[]
  fallbackSource: boolean
  cacheSavedAt?: number
  health?: HealthProbeResult
  usage?: KeyUsageInfo
  usageError?: string
  usageStatus?: number
  stats?: ProviderTelemetryStats
}

const DEFAULT_STATUS_TIMEOUT_MS = 5000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string')
  return out.length > 0 ? out : undefined
}

function requestHeaders(
  apiKey: string | undefined,
  customHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (customHeaders) Object.assign(headers, customHeaders)
  return headers
}

function redactURLsInText(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi, (url) => redactURL(url))
}

function errorName(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout'
    return redactURLsInText(error.message || error.name)
  }
  return redactURLsInText(String(error))
}

/**
 * Probe LiteLLM's lightweight readiness endpoint (`/health/readiness`). Older
 * proxies without that path fall back to the configured models endpoint.
 */
export async function probeLiteLLMHealth(
  baseURL: string,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  endpoints: DiscoveryEndpoints = {},
  timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
  signInCredential = false,
): Promise<HealthProbeResult> {
  const started = Date.now()
  const headers = requestHeaders(apiKey, customHeaders)
  const timeout = Math.max(1, timeoutMs)
  const readinessURL = `${normalizeBaseURL(baseURL)}/health/readiness`
  try {
    const response = await fetch(readinessURL, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeout),
    })
    const latencyMs = Date.now() - started
    if (response.ok) {
      let db: string | undefined
      let version: string | undefined
      try {
        const body = await response.json()
        if (isRecord(body)) {
          db = readString(body.db)
          version = readString(body.version)
        }
      } catch {
        // A non-JSON body is fine; the HTTP status already proves liveness.
      }
      return { healthy: true, status: response.status, latencyMs, db, version }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return probeModels(
        baseURL,
        apiKey,
        customHeaders,
        endpoints,
        started,
        timeout,
        signInCredential,
      )
    }
    let db: string | undefined
    try {
      const body = await response.json()
      if (isRecord(body) && typeof body.db === 'string') db = body.db
    } catch {
      // ignore non-JSON error bodies
    }
    return {
      healthy: false,
      status: response.status,
      latencyMs,
      db,
      error: `HTTP ${response.status}`,
    }
  } catch (error) {
    return { healthy: false, latencyMs: Date.now() - started, error: errorName(error) }
  }
}

async function probeModels(
  baseURL: string,
  apiKey: string | undefined,
  customHeaders: Record<string, string> | undefined,
  endpoints: DiscoveryEndpoints,
  started: number,
  timeout: number,
  signInCredential: boolean,
): Promise<HealthProbeResult> {
  try {
    const url = buildAPIURL(baseURL, endpoints.modelsEndpoint)
    // A sign-in token is bound to the proxy that issued it; never send it to a
    // cross-origin custom models endpoint. Operator API keys may go anywhere
    // they configured.
    const targetKey =
      signInCredential && !sameOriginURL(url, normalizeBaseURL(baseURL)) ? undefined : apiKey
    const remaining = Math.max(1, timeout - (Date.now() - started))
    const response = await fetch(url, {
      method: 'GET',
      headers: requestHeaders(targetKey, customHeaders),
      signal: AbortSignal.timeout(remaining),
    })
    return {
      healthy: response.ok,
      status: response.status,
      latencyMs: Date.now() - started,
      ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
    }
  } catch (error) {
    return { healthy: false, latencyMs: Date.now() - started, error: errorName(error) }
  }
}

/** Extract the fields we display from a LiteLLM `/key/info` response. */
export function parseKeyUsage(payload: unknown): KeyUsageInfo {
  if (!isRecord(payload)) return {}
  const source = isRecord(payload.info) ? payload.info : payload
  const usage: KeyUsageInfo = {}
  const spend = readNumber(source.spend)
  if (spend !== undefined) usage.spend = spend
  const maxBudget = readNumber(source.max_budget)
  if (maxBudget !== undefined) usage.maxBudget = maxBudget
  const budgetDuration = readString(source.budget_duration)
  if (budgetDuration) usage.budgetDuration = budgetDuration
  const budgetResetAt = readString(source.budget_reset_at)
  if (budgetResetAt) usage.budgetResetAt = budgetResetAt
  const keyAlias = readString(source.key_alias) ?? readString(source.key_name)
  if (keyAlias) usage.keyAlias = keyAlias
  const rpmLimit = readNumber(source.rpm_limit)
  if (rpmLimit !== undefined) usage.rpmLimit = rpmLimit
  const tpmLimit = readNumber(source.tpm_limit)
  if (tpmLimit !== undefined) usage.tpmLimit = tpmLimit
  const models = readStringArray(source.models)
  if (models) usage.models = models
  return usage
}

/** Fetch spend/budget details for the active credential (`GET /key/info`). */
export async function fetchKeyUsage(
  baseURL: string,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
): Promise<KeyUsageResult> {
  if (!apiKey) return { error: 'no API key available' }
  try {
    const response = await fetch(`${normalizeBaseURL(baseURL)}/key/info`, {
      method: 'GET',
      headers: requestHeaders(apiKey, customHeaders),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
    if (!response.ok) {
      return { status: response.status, error: `HTTP ${response.status}` }
    }
    const payload = await response.json()
    return { usage: parseKeyUsage(payload), status: response.status }
  } catch (error) {
    return { error: errorName(error) }
  }
}

function formatUSD(value: number): string {
  if (!Number.isFinite(value)) return `$${value}`
  if (value === 0) return '$0'
  const digits = Math.abs(value) < 0.01 ? 6 : Math.abs(value) < 1 ? 4 : 2
  const fixed = value.toFixed(digits)
  const trimmed = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed
  return `$${trimmed}`
}

export function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

function formatHealth(health: HealthProbeResult): string {
  const latency = `${health.latencyMs}ms`
  if (health.healthy) {
    const extras = [
      health.status ? `HTTP ${health.status}` : undefined,
      health.db ? `db=${health.db}` : undefined,
      health.version ? `version=${health.version}` : undefined,
    ]
      .filter(Boolean)
      .join(', ')
    return `healthy (${extras ? `${extras}, ` : ''}${latency})`
  }
  const reason = health.error ?? (health.status ? `HTTP ${health.status}` : 'unreachable')
  const db = health.db ? `, db=${health.db}` : ''
  return `unhealthy: ${reason}${db} (${latency})`
}

function formatUsage(summary: ProviderStatusSummary): string | undefined {
  const usage = summary.usage
  if (!usage) {
    if (!summary.usageError) return undefined
    const statusNote =
      summary.usageStatus === 401 || summary.usageStatus === 403 || summary.usageStatus === 404
        ? '; /key/info requires a virtual key'
        : ''
    return `unavailable (${summary.usageError}${statusNote})`
  }
  const parts: string[] = []
  const spend = usage.spend ?? 0
  if (usage.maxBudget !== undefined && usage.maxBudget > 0) {
    const percent = ((spend / usage.maxBudget) * 100).toFixed(1)
    const remaining = Math.max(0, usage.maxBudget - spend)
    parts.push(
      `spend ${formatUSD(spend)} / budget ${formatUSD(usage.maxBudget)} (${percent}% used, ${formatUSD(remaining)} remaining)`,
    )
  } else if (usage.spend !== undefined) {
    parts.push(`spend ${formatUSD(usage.spend)} (no budget cap)`)
  }
  if (usage.keyAlias) parts.push(`key=${usage.keyAlias}`)
  if (usage.budgetResetAt) parts.push(`resets ${usage.budgetResetAt}`)
  if (usage.rpmLimit !== undefined) parts.push(`rpm=${usage.rpmLimit}`)
  if (usage.tpmLimit !== undefined) parts.push(`tpm=${usage.tpmLimit}`)
  return parts.length > 0 ? parts.join('; ') : 'no spend data'
}

const SENSITIVE_QUERY_KEY = /key|token|secret|passw|auth|signature|credential/i

/** Remove URL credentials and redact sensitive query values for display. */
export function redactURL(raw: string): string {
  let out = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1')
  const hashIndex = out.indexOf('#')
  const hash = hashIndex >= 0 ? out.slice(hashIndex) : ''
  const withoutHash = hashIndex >= 0 ? out.slice(0, hashIndex) : out
  const queryIndex = withoutHash.indexOf('?')
  if (queryIndex >= 0) {
    const base = withoutHash.slice(0, queryIndex)
    const params = new URLSearchParams(withoutHash.slice(queryIndex + 1))
    let changed = false
    for (const key of [...params.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) {
        params.set(key, '[redacted]')
        changed = true
      }
    }
    if (changed) out = `${base}?${params.toString()}${hash}`
  }
  return out
}

/** Render a plain-text status report for commands and tools. */
export function formatStatusReport(summaries: ProviderStatusSummary[], now = Date.now()): string {
  if (summaries.length === 0) return 'No LiteLLM providers are registered.'
  const lines = ['LiteLLM status:']
  for (const summary of summaries) {
    const details = [`models: ${summary.modelCount}`]
    if (summary.cacheSavedAt !== undefined) {
      details.push(`cache: saved ${formatAge(now - summary.cacheSavedAt)} ago`)
    }
    details.push(`source: ${summary.fallbackSource ? 'auto-detected' : 'configured'}`)
    lines.push(
      `- ${summary.id} (${summary.name}, ${redactURL(summary.baseURL)}): ${
        summary.health ? formatHealth(summary.health) : 'health check skipped'
      }`,
    )
    lines.push(`  ${details.join('; ')}`)
    const usage = formatUsage(summary)
    if (usage) lines.push(`  usage: ${usage}`)
    if (summary.stats && summary.stats.responses > 0) {
      const stats = summary.stats
      const observed = [
        `${stats.responses} response${stats.responses === 1 ? '' : 's'}`,
        `${stats.fallbacks} fallback${stats.fallbacks === 1 ? '' : 's'}`,
        `${formatUSD(stats.totalCost)} observed cost`,
      ]
      if (stats.lastCallID) observed.push(`last call ${stats.lastCallID}`)
      lines.push(`  observed: ${observed.join(', ')}`)
      const models = Object.entries(stats.models ?? {})
      if (models.length > 0) {
        const top = models
          .sort((a, b) => b[1].responses - a[1].responses || a[0].localeCompare(b[0]))
          .slice(0, 5)
        const details = top.map(([id, model]) => {
          const fallbacks = model.fallbacks > 0 ? `, ${model.fallbacks} fallback${model.fallbacks === 1 ? '' : 's'}` : ''
          return `${id}: ${model.responses} response${model.responses === 1 ? '' : 's'}${fallbacks}, ${formatUSD(model.totalCost)}`
        })
        if (models.length > top.length) details.push(`+${models.length - top.length} more`)
        lines.push(`  models: ${details.join('; ')}`)
      }
    }
  }
  return lines.join('\n')
}
