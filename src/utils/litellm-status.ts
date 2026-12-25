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

export interface ModelHealthEntry {
  model?: string
  modelId?: string
  error?: string
  exceptionStatus?: number
}

export interface ModelHealthReport {
  healthy: ModelHealthEntry[]
  unhealthy: ModelHealthEntry[]
  healthyCount: number
  unhealthyCount: number
}

export interface ModelHealthResult {
  health?: ModelHealthReport
  status?: number
  error?: string
}

export interface SpendSummary {
  totalSpend: number
  entries: number
  days: number
}

export interface SpendResult {
  spend?: SpendSummary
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
  modelHealth?: ModelHealthReport
  modelHealthError?: string
  modelHealthStatus?: number
  spend?: SpendSummary
  spendError?: string
  spendStatus?: number
  budgetWarningPercent?: number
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

/**
 * Whether opt-in per-deployment health probing (`GET /health`) is enabled for
 * this provider/plugin options block. `/health` can send a real test request to
 * each deployment unless LiteLLM background health checks are on.
 */
export function readIncludeModelHealth(options: Record<string, unknown>): boolean {
  return options.includeModelHealth === true || process.env.LITELLM_INCLUDE_MODEL_HEALTH === 'true'
}

export const DEFAULT_BUDGET_WARNING_PERCENT = 20

/** Read the remaining-budget warning threshold (0 disables; 1-100 percent). */
export function readBudgetWarningPercent(options: Record<string, unknown>): number {
  const raw = options.budgetWarningPercent ?? process.env.LITELLM_BUDGET_WARNING_PERCENT
  if (raw === undefined || raw === null || raw === '') return DEFAULT_BUDGET_WARNING_PERCENT
  const parsed = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return DEFAULT_BUDGET_WARNING_PERCENT
  }
  return parsed
}

/** Format a low-budget warning when remaining budget is at or below the threshold. */
export function budgetWarning(
  usage: KeyUsageInfo | undefined,
  threshold: number | undefined,
): string | undefined {
  if (!usage || threshold === undefined || threshold <= 0) return undefined
  if (usage.maxBudget === undefined || usage.maxBudget <= 0) return undefined
  const spend = Math.max(0, usage.spend ?? 0)
  const remaining = Math.max(0, usage.maxBudget - spend)
  const percentRemaining = (remaining / usage.maxBudget) * 100
  if (percentRemaining > threshold) return undefined
  return `low budget: ${formatUSD(remaining)} remaining (${percentRemaining.toFixed(1)}% of budget, warning threshold ${threshold}%)`
}

function parseHealthEntries(value: unknown): ModelHealthEntry[] {
  if (!Array.isArray(value)) return []
  const entries: ModelHealthEntry[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const model = readString(item.model)
    const modelId = readString(item.model_id) ?? readString(item.modelId)
    const error = readString(item.error)
    const exceptionStatus = readNumber(item.exception_status) ?? readNumber(item.status)
    if (!model && !modelId && !error && exceptionStatus === undefined) continue
    entries.push({
      ...(model ? { model } : {}),
      ...(modelId ? { modelId } : {}),
      ...(error ? { error } : {}),
      ...(exceptionStatus !== undefined ? { exceptionStatus } : {}),
    })
  }
  return entries
}

/** Parse LiteLLM `GET /health` deployment health entries. */
export function parseModelHealth(payload: unknown): ModelHealthReport | undefined {
  if (!isRecord(payload)) return undefined
  const hasArrays =
    Array.isArray(payload.healthy_endpoints) || Array.isArray(payload.unhealthy_endpoints)
  const hasCounts =
    readNumber(payload.healthy_count) !== undefined ||
    readNumber(payload.unhealthy_count) !== undefined
  if (!hasArrays && !hasCounts) return undefined
  const healthy = parseHealthEntries(payload.healthy_endpoints)
  const unhealthy = parseHealthEntries(payload.unhealthy_endpoints)
  return {
    healthy,
    unhealthy,
    healthyCount: readNumber(payload.healthy_count) ?? healthy.length,
    unhealthyCount: readNumber(payload.unhealthy_count) ?? unhealthy.length,
  }
}

/** Probe per-deployment model health (`GET /health`). Opt-in and potentially slow. */
export async function fetchModelHealth(
  baseURL: string,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
): Promise<ModelHealthResult> {
  try {
    const response = await fetch(`${normalizeBaseURL(baseURL)}/health`, {
      method: 'GET',
      headers: requestHeaders(apiKey, customHeaders),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    const health = parseModelHealth(payload)
    if (!response.ok) {
      if (health) return { health, status: response.status }
      return { status: response.status, error: `HTTP ${response.status}` }
    }
    if (!health) return { status: response.status, error: 'invalid health response' }
    return { health, status: response.status }
  } catch (error) {
    return { error: errorName(error) }
  }
}

export const DEFAULT_SPEND_WINDOW_DAYS = 7

export function readIncludeSpend(options: Record<string, unknown>): boolean {
  return options.includeSpend === true || process.env.LITELLM_INCLUDE_SPEND === 'true'
}

function sumSpendValue(payload: unknown): { total: number; entries: number } | undefined {
  if (Array.isArray(payload)) {
    let total = 0
    let entries = 0
    for (const item of payload) {
      if (!isRecord(item)) continue
      const value =
        readNumber(item.spend) ??
        readNumber(item.total_spend) ??
        readNumber(item.spend_usd)
      if (value === undefined) continue
      total += value
      entries += 1
    }
    return { total, entries }
  }
  if (!isRecord(payload)) return undefined
  if (Array.isArray(payload.data)) {
    return sumSpendValue(payload.data)
  }
  let total = 0
  let entries = 0
  for (const value of Object.values(payload)) {
    if (!isRecord(value)) continue
    const amount =
      readNumber(value.spend) ??
      readNumber(value.total_spend) ??
      readNumber(value.spend_usd)
    if (amount === undefined) continue
    total += amount
    entries += 1
  }
  return entries > 0 ? { total, entries } : undefined
}

/** Parse the aggregated `GET /spend/logs` response into a simple total. */
export function parseSpendSummary(
  payload: unknown,
  days: number = DEFAULT_SPEND_WINDOW_DAYS,
): SpendSummary | undefined {
  const parsed = sumSpendValue(payload)
  if (!parsed) return undefined
  return { totalSpend: parsed.total, entries: parsed.entries, days }
}

function utcDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Read an opt-in spend overview from LiteLLM's `/spend/logs` endpoint. */
export async function fetchSpendSummary(
  baseURL: string,
  apiKey?: string,
  customHeaders?: Record<string, string>,
  timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
  days: number = DEFAULT_SPEND_WINDOW_DAYS,
): Promise<SpendResult> {
  if (!apiKey) return { error: 'no API key available' }
  const end = new Date()
  const start = new Date(end.getTime() - Math.max(0, days - 1) * 86_400_000)
  const url = `${normalizeBaseURL(baseURL)}/spend/logs?start_date=${utcDate(start)}&end_date=${utcDate(end)}&summarize=true`
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: requestHeaders(apiKey, customHeaders),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
    if (!response.ok) return { status: response.status, error: `HTTP ${response.status}` }
    const payload = await response.json()
    const spend = parseSpendSummary(payload, days)
    if (!spend) return { status: response.status, error: 'invalid spend response' }
    return { spend, status: response.status }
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

function formatModelHealthLines(summary: ProviderStatusSummary): string[] {
  const report = summary.modelHealth
  if (!report) {
    if (!summary.modelHealthError) return []
    const note =
      summary.modelHealthStatus === 401 ||
      summary.modelHealthStatus === 403 ||
      summary.modelHealthStatus === 404
        ? '; /health may require an admin key'
        : ''
    return [`  model health: unavailable (${summary.modelHealthError}${note})`]
  }
  const lines = [
    `  model health: ${report.healthyCount} healthy, ${report.unhealthyCount} unhealthy`,
  ]
  for (const entry of report.unhealthy.slice(0, 5)) {
    const label = entry.modelId ?? entry.model ?? 'unknown'
    const details = [
      entry.model && entry.model !== label ? entry.model : undefined,
      entry.exceptionStatus !== undefined ? `HTTP ${entry.exceptionStatus}` : undefined,
      entry.error ? redactURLsInText(entry.error).slice(0, 160) : undefined,
    ]
      .filter(Boolean)
      .join(', ')
    lines.push(`    - ${label}${details ? `: ${details}` : ''}`)
  }
  if (report.unhealthy.length > 5) {
    lines.push(`    - +${report.unhealthy.length - 5} more`)
  }
  return lines
}

function formatLatency(totalMs: number, samples: number): string | undefined {
  if (samples <= 0) return undefined
  const avg = totalMs / samples
  if (avg >= 1000) return `${(avg / 1000).toFixed(1)}s`
  return `${Math.round(avg)}ms`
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
    const warning = budgetWarning(summary.usage, summary.budgetWarningPercent)
    if (warning) lines.push(`  warning: ${warning}`)
    if (summary.spend) {
      lines.push(
        `  spend: ${formatUSD(summary.spend.totalSpend)} reported over the last ${summary.spend.days} day${summary.spend.days === 1 ? '' : 's'} (${summary.spend.entries} entr${summary.spend.entries === 1 ? 'y' : 'ies'})`,
      )
    } else if (summary.spendError) {
      const note =
        summary.spendStatus === 401 || summary.spendStatus === 403 || summary.spendStatus === 404
          ? '; /spend/logs may require an admin key'
          : ''
      lines.push(`  spend: unavailable (${summary.spendError}${note})`)
    }
    if (summary.stats && summary.stats.responses > 0) {
      const stats = summary.stats
      const observed = [
        `${stats.responses} response${stats.responses === 1 ? '' : 's'}`,
        `${stats.fallbacks} fallback${stats.fallbacks === 1 ? '' : 's'}`,
        `${formatUSD(stats.totalCost)} observed cost`,
      ]
      if ((stats.rateLimited ?? 0) > 0) {
        observed.push(`${stats.rateLimited} rate-limited`)
      }
      const avgLatency = formatLatency(stats.totalLatencyMs ?? 0, stats.latencySamples ?? 0)
      if (avgLatency) observed.push(`avg ${avgLatency}`)
      if (stats.lastCallID) observed.push(`last call ${stats.lastCallID}`)
      lines.push(`  observed: ${observed.join(', ')}`)
      const models = Object.entries(stats.models ?? {})
      if (models.length > 0) {
        const top = models
          .sort((a, b) => b[1].responses - a[1].responses || a[0].localeCompare(b[0]))
          .slice(0, 5)
        const details = top.map(([id, model]) => {
          const fallbacks = model.fallbacks > 0 ? `, ${model.fallbacks} fallback${model.fallbacks === 1 ? '' : 's'}` : ''
          const limited = (model.rateLimited ?? 0) > 0 ? `, ${model.rateLimited} rate-limited` : ''
          const latency = formatLatency(model.totalLatencyMs ?? 0, model.latencySamples ?? 0)
          const latencyText = latency ? `, avg ${latency}` : ''
          return `${id}: ${model.responses} response${model.responses === 1 ? '' : 's'}${fallbacks}${limited}, ${formatUSD(model.totalCost)}${latencyText}`
        })
        if (models.length > top.length) details.push(`+${models.length - top.length} more`)
        lines.push(`  models: ${details.join('; ')}`)
      }
    }
    lines.push(...formatModelHealthLines(summary))
  }
  return lines.join('\n')
}
