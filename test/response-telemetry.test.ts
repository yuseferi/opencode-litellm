import { describe, expect, it } from 'vitest'
import {
  MAX_RETRY_AFTER_MS,
  clampRetryAfterMs,
  isRetryableStatus,
  readResponseTelemetry,
  readRetryAfterMs,
  recordResponseTelemetry,
  type ProviderTelemetryStats,
} from '../src/utils/response-telemetry'

describe('LiteLLM response telemetry', () => {
  it('parses LiteLLM response headers', () => {
    const headers = new Headers({
      'x-litellm-response-cost': '0.000214',
      'x-litellm-call-id': 'call-123',
      'x-litellm-model-id': 'deployment-abc',
      'x-litellm-model-group': 'gpt-5',
      'x-litellm-attempted-fallbacks': '2',
      'x-litellm-fallback-reason': 'rate_limit:model_per_key',
      'x-litellm-max-retries': '1',
    })
    expect(readResponseTelemetry(headers)).toEqual({
      cost: 0.000214,
      callID: 'call-123',
      modelID: 'deployment-abc',
      modelGroup: 'gpt-5',
      attemptedFallbacks: 2,
      fallbackReason: 'rate_limit:model_per_key',
      maxRetries: 1,
    })
  })

  it('omits missing and malformed headers', () => {
    const headers = new Headers({
      'x-litellm-response-cost': 'free',
      'x-litellm-attempted-fallbacks': 'NaN',
      'x-litellm-call-id': '   ',
    })
    expect(readResponseTelemetry(headers)).toEqual({})
    expect(readResponseTelemetry(new Headers())).toEqual({})
  })

  it('parses Retry-After as delta seconds', () => {
    expect(readRetryAfterMs(new Headers({ 'retry-after': '2' }))).toBe(2000)
    expect(readRetryAfterMs(new Headers({ 'retry-after': '0.5' }))).toBe(500)
    expect(readRetryAfterMs(new Headers({ 'retry-after': ' 3 ' }))).toBe(3000)
  })

  it('parses Retry-After as an HTTP date', () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0)
    const date = new Date(now + 4000).toUTCString()
    expect(readRetryAfterMs(new Headers({ 'retry-after': date }), now)).toBe(4000)
    expect(
      readRetryAfterMs(new Headers({ 'retry-after': new Date(now - 5000).toUTCString() }), now),
    ).toBe(0)
  })

  it('returns undefined for missing or invalid Retry-After', () => {
    expect(readRetryAfterMs(new Headers())).toBeUndefined()
    expect(readRetryAfterMs(new Headers({ 'retry-after': 'soon' }))).toBeUndefined()
    expect(readRetryAfterMs(new Headers({ 'retry-after': '-1' }))).toBeUndefined()
  })

  it('identifies retryable statuses', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isRetryableStatus(status)).toBe(true)
    }
    for (const status of [undefined, 400, 401, 404, 422]) {
      expect(isRetryableStatus(status)).toBe(false)
    }
  })

  it('clamps Retry-After delays', () => {
    expect(clampRetryAfterMs(1500.4)).toBe(1500)
    expect(clampRetryAfterMs(-1)).toBe(0)
    expect(clampRetryAfterMs(MAX_RETRY_AFTER_MS * 10)).toBe(MAX_RETRY_AFTER_MS)
    expect(clampRetryAfterMs(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('folds response telemetry into provider stats', () => {
    const stats = new Map<string, ProviderTelemetryStats>()
    recordResponseTelemetry(
      stats,
      'litellm',
      { cost: 0.001, callID: 'call-1', modelID: 'dep-1', modelGroup: 'gpt-5' },
      1000,
      'gpt-5',
    )
    recordResponseTelemetry(
      stats,
      'litellm',
      { cost: 0.002, attemptedFallbacks: 1, fallbackReason: 'rate_limit:model_per_key' },
      2000,
      'gpt-5',
    )
    recordResponseTelemetry(stats, 'litellm', {}, 3000, 'claude')
    expect(stats.get('litellm')).toEqual({
      responses: 3,
      fallbacks: 1,
      rateLimited: 0,
      totalCost: 0.003,
      totalLatencyMs: 0,
      latencySamples: 0,
      lastCost: 0.002,
      lastCallID: 'call-1',
      lastModelID: 'dep-1',
      lastModelGroup: 'gpt-5',
      lastFallbackReason: 'rate_limit:model_per_key',
      lastResponseAt: 3000,
      models: {
        'gpt-5': {
          responses: 2,
          fallbacks: 1,
          rateLimited: 0,
          totalCost: 0.003,
          totalLatencyMs: 0,
          latencySamples: 0,
          lastCallID: 'call-1',
          lastModelID: 'dep-1',
          lastResponseAt: 2000,
        },
        claude: {
          responses: 1,
          fallbacks: 0,
          rateLimited: 0,
          totalCost: 0,
          totalLatencyMs: 0,
          latencySamples: 0,
          lastResponseAt: 3000,
        },
      },
    })
  })

  it('counts HTTP 429 rate-limit responses per provider and model', () => {
    const stats = new Map<string, ProviderTelemetryStats>()
    recordResponseTelemetry(stats, 'litellm', {}, 1000, 'gpt-5', 429, 100)
    recordResponseTelemetry(stats, 'litellm', {}, 2000, 'gpt-5', 200, 300)
    recordResponseTelemetry(stats, 'litellm', {}, 3000, 'gpt-5', 429, 200)
    const entry = stats.get('litellm')!
    expect(entry.responses).toBe(3)
    expect(entry.rateLimited).toBe(2)
    expect(entry.models['gpt-5'].rateLimited).toBe(2)
    expect(entry.totalLatencyMs).toBe(600)
    expect(entry.latencySamples).toBe(3)
    expect(entry.models['gpt-5'].totalLatencyMs).toBe(600)
    expect(entry.models['gpt-5'].latencySamples).toBe(3)
  })
})
