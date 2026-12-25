import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  budgetWarning,
  readBudgetWarningPercent,
  fetchKeyUsage,
  fetchSpendSummary,
  parseSpendSummary,
  readIncludeSpend,
  fetchModelHealth,
  formatAge,
  formatStatusReport,
  parseKeyUsage,
  parseModelHealth,
  probeLiteLLMHealth,
  readIncludeModelHealth,
  redactURL,
} from '../src/utils/litellm-status'

describe('LiteLLM status helpers', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('parses /key/info payloads from the nested info block or top level', () => {
    expect(
      parseKeyUsage({
        key: 'sk-hidden',
        info: {
          spend: 1.25,
          max_budget: 10,
          budget_duration: '30d',
          budget_reset_at: '2027-01-01T00:00:00Z',
          key_alias: 'ci',
          rpm_limit: 60,
          tpm_limit: 120000,
          models: ['gpt-5'],
        },
      }),
    ).toEqual({
      spend: 1.25,
      maxBudget: 10,
      budgetDuration: '30d',
      budgetResetAt: '2027-01-01T00:00:00Z',
      keyAlias: 'ci',
      rpmLimit: 60,
      tpmLimit: 120000,
      models: ['gpt-5'],
    })
    expect(
      parseKeyUsage({
        spend: '2.5',
        max_budget: '0',
        key_name: 'team-key',
        models: ['a', 4, 'b'],
      }),
    ).toEqual({
      spend: 2.5,
      maxBudget: 0,
      keyAlias: 'team-key',
      models: ['a', 'b'],
    })
    expect(parseKeyUsage(null)).toEqual({})
    expect(parseKeyUsage({ info: { spend: 'n/a' } })).toEqual({})
  })

  it('formats ages compactly', () => {
    expect(formatAge(-5)).toBe('0s')
    expect(formatAge(999)).toBe('0s')
    expect(formatAge(45_000)).toBe('45s')
    expect(formatAge(5 * 60_000)).toBe('5m')
    expect(formatAge(2 * 60 * 60_000)).toBe('2h')
    expect(formatAge(3 * 24 * 60 * 60_000)).toBe('3d')
  })

  it('probes readiness, parses db/version and attaches auth/headers', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      requests.push({ url: String(input), init })
      return new Response(JSON.stringify({ status: 'healthy', db: 'connected', version: '1.42.0' }), {
        status: 200,
      })
    }) as typeof fetch

    const result = await probeLiteLLMHealth(
      'http://proxy:4000/v1',
      'secret-key',
      { 'cf-access-token': 'cf-token' },
      {},
      2000,
    )
    expect(result).toMatchObject({
      healthy: true,
      status: 200,
      db: 'connected',
      version: '1.42.0',
    })
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('http://proxy:4000/health/readiness')
    const headers = new Headers(requests[0].init?.headers)
    expect(headers.get('authorization')).toBe('Bearer secret-key')
    expect(headers.get('cf-access-token')).toBe('cf-token')
  })

  it('reports unhealthy readiness responses with their status and db', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ status: 'unhealthy', db: 'disconnected' }), {
        status: 503,
      })
    }) as typeof fetch

    const result = await probeLiteLLMHealth('http://proxy:4000')
    expect(result).toMatchObject({
      healthy: false,
      status: 503,
      db: 'disconnected',
      error: 'HTTP 503',
    })
  })

  it('falls back to the models endpoint on older proxies without readiness', async () => {
    const urls: string[] = []
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/health/readiness')) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }) as typeof fetch

    const result = await probeLiteLLMHealth('http://proxy:4000', undefined, undefined, {
      modelsEndpoint: '/custom/models',
    })
    expect(result).toMatchObject({ healthy: true, status: 200 })
    expect(urls).toEqual([
      'http://proxy:4000/health/readiness',
      'http://proxy:4000/custom/models',
    ])
  })

  it('withholds a sign-in token from a cross-origin models fallback', async () => {
    const calls: Array<{ url: string; authorization: string | null }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, authorization: headers.get('authorization') })
      if (url.endsWith('/health/readiness')) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }) as typeof fetch

    const result = await probeLiteLLMHealth(
      'https://proxy.example/v1',
      'oauth-token',
      undefined,
      { modelsEndpoint: 'https://catalog.example/v1/models' },
      1000,
      true,
    )
    expect(result).toMatchObject({ healthy: true, status: 200 })
    expect(calls.map((call) => call.url)).toEqual([
      'https://proxy.example/health/readiness',
      'https://catalog.example/v1/models',
    ])
    expect(calls[0].authorization).toBe('Bearer oauth-token')
    expect(calls[1].authorization).toBeNull()

    // Operator-supplied keys are allowed to reach their configured endpoint.
    calls.length = 0
    await probeLiteLLMHealth(
      'https://proxy.example/v1',
      'operator-key',
      undefined,
      { modelsEndpoint: 'https://catalog.example/v1/models' },
      1000,
      false,
    )
    expect(calls[1].authorization).toBe('Bearer operator-key')
  })

  it('redacts credentials from probe error messages', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError(
        'Request cannot be constructed from a URL that includes credentials: https://user:pass@proxy.example/v1',
      )
    }) as typeof fetch

    const result = await probeLiteLLMHealth('https://proxy.example/v1')
    expect(result.healthy).toBe(false)
    expect(result.error).toContain('https://proxy.example/v1')
    expect(result.error).not.toContain('user:pass')
  })

  it('turns network errors into unhealthy results', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('connection refused')
    }) as typeof fetch

    const result = await probeLiteLLMHealth('http://proxy:4000')
    expect(result).toMatchObject({ healthy: false, error: 'connection refused' })
  })

  it('reads key usage through /key/info and skips when there is no key', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ key: 'do-not-print', info: { spend: 0.5, key_alias: 'dev' } }),
        { status: 200 },
      )
    })
    globalThis.fetch = fetchMock as typeof fetch

    const result = await fetchKeyUsage('http://proxy:4000/v1', 'secret-key', {
      'x-extra': '1',
    })
    expect(result).toEqual({ usage: { spend: 0.5, keyAlias: 'dev' }, status: 200 })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://proxy:4000/key/info')
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe('Bearer secret-key')
    expect(headers.get('x-extra')).toBe('1')

    fetchMock.mockClear()
    expect(await fetchKeyUsage('http://proxy:4000')).toEqual({ error: 'no API key available' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports HTTP and invalid-body failures from /key/info', async () => {
    globalThis.fetch = vi.fn(async () => new Response('denied', { status: 401 })) as typeof fetch
    expect(await fetchKeyUsage('http://proxy:4000', 'bad')).toEqual({
      status: 401,
      error: 'HTTP 401',
    })

    globalThis.fetch = vi.fn(async () => new Response('not-json', { status: 200 })) as typeof fetch
    const invalid = await fetchKeyUsage('http://proxy:4000', 'key')
    expect(invalid.error).toBeTruthy()
  })

  it('redacts URL credentials and sensitive query values for display', () => {
    expect(redactURL('http://proxy:4000')).toBe('http://proxy:4000')
    expect(redactURL('https://user:secret@proxy.example/v1')).toBe('https://proxy.example/v1')
    const redacted = redactURL('https://proxy.example/v1?api_key=abc&team=core&token=xyz#frag')
    expect(redacted).not.toContain('abc')
    expect(redacted).not.toContain('xyz')
    expect(redacted).toContain('team=core')
    expect(redacted.endsWith('#frag')).toBe(true)
  })

  it('formats a full status report', () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0)
    const report = formatStatusReport(
      [
        {
          id: 'litellm',
          name: 'LiteLLM',
          baseURL: 'http://proxy:4000',
          modelCount: 2,
          modelIds: ['gpt-5', 'claude'],
          fallbackSource: false,
          cacheSavedAt: now - 2 * 60_000,
          health: {
            healthy: true,
            status: 200,
            latencyMs: 12,
            db: 'connected',
            version: '1.42.0',
          },
          usage: {
            spend: 1.5,
            maxBudget: 10,
            keyAlias: 'ci',
            budgetResetAt: '2027-01-01T00:00:00Z',
          },
          stats: {
            responses: 2,
            fallbacks: 1,
            totalCost: 0.01,
            lastCallID: 'call-77',
            rateLimited: 0,
            totalLatencyMs: 0,
            latencySamples: 0,
            models: {
              'gpt-5': {
                responses: 2,
                fallbacks: 1,
                rateLimited: 0,
                totalCost: 0.01,
                totalLatencyMs: 0,
                latencySamples: 0,
              },
              claude: {
                responses: 1,
                fallbacks: 0,
                rateLimited: 0,
                totalCost: 0.002,
                totalLatencyMs: 0,
                latencySamples: 0,
              },
            },
          },
        },
        {
          id: 'litellm-team',
          name: 'Team',
          baseURL: 'http://proxy:4000',
          modelCount: 1,
          modelIds: ['gpt-5'],
          fallbackSource: true,
          health: { healthy: false, status: 503, latencyMs: 30, error: 'HTTP 503' },
          usageError: 'HTTP 401',
          usageStatus: 401,
        },
      ],
      now,
    )
    expect(report).toContain(
      '- litellm (LiteLLM, http://proxy:4000): healthy (HTTP 200, db=connected, version=1.42.0, 12ms)',
    )
    expect(report).toContain('models: 2; cache: saved 2m ago; source: configured')
    expect(report).toContain(
      'usage: spend $1.5 / budget $10 (15.0% used, $8.5 remaining); key=ci; resets 2027-01-01T00:00:00Z',
    )
    expect(report).toContain(
      'observed: 2 responses, 1 fallback, $0.01 observed cost, last call call-77',
    )
    expect(report).toContain(
      '- litellm-team (Team, http://proxy:4000): unhealthy: HTTP 503 (30ms)',
    )
    expect(report).toContain('models: 1; source: auto-detected')
    expect(report).toContain('usage: unavailable (HTTP 401; /key/info requires a virtual key)')
    expect(formatStatusReport([])).toBe('No LiteLLM providers are registered.')
    expect(
      formatStatusReport([
        {
          id: 'secretive',
          name: 'Secretive',
          baseURL: 'https://user:pass@proxy.example/v1?api_key=abc',
          modelCount: 0,
          modelIds: [],
          fallbackSource: false,
        },
      ]),
    ).toContain('- secretive (Secretive, https://proxy.example/v1?api_key=%5Bredacted%5D)')
  })

  it('parses /health deployment health and reads the opt-in flag', () => {
    expect(readIncludeModelHealth({})).toBe(false)
    expect(readIncludeModelHealth({ includeModelHealth: true })).toBe(true)
    process.env.LITELLM_INCLUDE_MODEL_HEALTH = 'true'
    expect(readIncludeModelHealth({})).toBe(true)
    delete process.env.LITELLM_INCLUDE_MODEL_HEALTH

    expect(
      parseModelHealth({
        healthy_endpoints: [{ model: 'openai/gpt-5', model_id: 'dep-1' }, { junk: true }],
        unhealthy_endpoints: [
          {
            model: 'anthropic/claude',
            model_id: 'dep-2',
            error: '401 invalid key',
            exception_status: 401,
          },
        ],
        healthy_count: 3,
        unhealthy_count: 1,
      }),
    ).toEqual({
      healthy: [{ model: 'openai/gpt-5', modelId: 'dep-1' }],
      unhealthy: [
        {
          model: 'anthropic/claude',
          modelId: 'dep-2',
          error: '401 invalid key',
          exceptionStatus: 401,
        },
      ],
      healthyCount: 3,
      unhealthyCount: 1,
    })
    expect(parseModelHealth({ error: { message: 'denied' } })).toBeUndefined()
    expect(parseModelHealth(null)).toBeUndefined()
  })

  it('fetches /health with auth and degrades on errors', async () => {
    const calls: Array<{ url: string; authorization: string | null }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      })
      return new Response(
        JSON.stringify({
          healthy_endpoints: [{ model: 'gpt-5', model_id: 'dep-1' }],
          unhealthy_endpoints: [],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const result = await fetchModelHealth('http://proxy:4000/v1', 'secret-key')
    expect(result.status).toBe(200)
    expect(result.health?.healthyCount).toBe(1)
    expect(calls[0]).toEqual({
      url: 'http://proxy:4000/health',
      authorization: 'Bearer secret-key',
    })

    globalThis.fetch = vi.fn(async () => new Response('no', { status: 403 })) as typeof fetch
    expect(await fetchModelHealth('http://proxy:4000')).toEqual({
      status: 403,
      error: 'HTTP 403',
    })

    globalThis.fetch = vi.fn(async () => new Response('not-json', { status: 200 })) as typeof fetch
    expect(await fetchModelHealth('http://proxy:4000')).toEqual({
      status: 200,
      error: 'invalid health response',
    })

    globalThis.fetch = vi.fn(async () => {
      throw new TypeError(
        'Request cannot be constructed from a URL that includes credentials: https://u:p@proxy/v1',
      )
    }) as typeof fetch
    const failed = await fetchModelHealth('http://proxy:4000')
    expect(failed.error).toContain('https://proxy/v1')
    expect(failed.error).not.toContain('u:p')
  })

  it('renders opt-in model health and redacts unhealthy error details', () => {
    const report = formatStatusReport([
      {
        id: 'litellm',
        name: 'LiteLLM',
        baseURL: 'http://proxy:4000',
        modelCount: 2,
        modelIds: ['gpt-5', 'claude'],
        fallbackSource: false,
        health: { healthy: true, status: 200, latencyMs: 5 },
        usageError: 'no API key available',
        modelHealth: {
          healthy: [{ model: 'gpt-5', modelId: 'dep-1' }],
          unhealthy: [
            {
              model: 'anthropic/claude',
              modelId: 'dep-2',
              error: 'auth failed https://user:pass@upstream/v1?api_key=abc',
              exceptionStatus: 401,
            },
          ],
          healthyCount: 1,
          unhealthyCount: 1,
        },
      },
      {
        id: 'litellm-b',
        name: 'LiteLLM B',
        baseURL: 'http://proxy:4001',
        modelCount: 1,
        modelIds: ['gpt-5'],
        fallbackSource: false,
        health: { healthy: true, status: 200, latencyMs: 5 },
        modelHealthError: 'HTTP 403',
        modelHealthStatus: 403,
      },
    ])
    expect(report).toContain('model health: 1 healthy, 1 unhealthy')
    expect(report).toContain('dep-2: anthropic/claude, HTTP 401, auth failed https://upstream/v1?api_key=%5Bredacted%5D')
    expect(report).not.toContain('user:pass')
    expect(report).not.toContain('api_key=abc')
    expect(report).toContain('model health: unavailable (HTTP 403; /health may require an admin key)')
  })

  it('computes configurable low-budget warnings', () => {
    expect(readBudgetWarningPercent({})).toBe(20)
    expect(readBudgetWarningPercent({ budgetWarningPercent: 0 })).toBe(0)
    expect(readBudgetWarningPercent({ budgetWarningPercent: '35' })).toBe(35)
    expect(readBudgetWarningPercent({ budgetWarningPercent: 150 })).toBe(20)
    process.env.LITELLM_BUDGET_WARNING_PERCENT = '40'
    expect(readBudgetWarningPercent({})).toBe(40)
    delete process.env.LITELLM_BUDGET_WARNING_PERCENT

    expect(budgetWarning({ spend: 1.25, maxBudget: 10 }, 20)).toBeUndefined()
    expect(budgetWarning({ spend: 9, maxBudget: 10 }, 20)).toBe(
      'low budget: $1 remaining (10.0% of budget, warning threshold 20%)',
    )
    expect(budgetWarning({ spend: 9, maxBudget: 10 }, 0)).toBeUndefined()
    expect(budgetWarning({ spend: 9 }, 20)).toBeUndefined()
  })

  it('renders low-budget warnings and rate-limit counts', () => {
    const report = formatStatusReport([
      {
        id: 'litellm',
        name: 'LiteLLM',
        baseURL: 'http://proxy:4000',
        modelCount: 1,
        modelIds: ['gpt-5'],
        fallbackSource: false,
        health: { healthy: true, status: 200, latencyMs: 5 },
        usage: { spend: 9, maxBudget: 10, keyAlias: 'ci' },
        budgetWarningPercent: 20,
        spend: { totalSpend: 3.5, entries: 2, days: 7 },
        stats: {
          responses: 4,
          fallbacks: 0,
          rateLimited: 2,
          totalCost: 0.01,
          totalLatencyMs: 400,
          latencySamples: 2,
          models: {
            'gpt-5': {
              responses: 4,
              fallbacks: 0,
              rateLimited: 2,
              totalCost: 0.01,
              totalLatencyMs: 400,
              latencySamples: 2,
            },
          },
        },
      },
    ])
    expect(report).toContain('warning: low budget: $1 remaining (10.0% of budget, warning threshold 20%)')
    expect(report).toContain('spend: $3.5 reported over the last 7 days (2 entries)')
    expect(report).toContain(
      'observed: 4 responses, 0 fallbacks, $0.01 observed cost, 2 rate-limited, avg 200ms',
    )
    expect(report).toContain('models: gpt-5: 4 responses, 2 rate-limited, $0.01, avg 200ms')
  })

  it('parses and fetches opt-in spend summaries from /spend/logs', async () => {
    expect(readIncludeSpend({})).toBe(false)
    expect(readIncludeSpend({ includeSpend: true })).toBe(true)
    process.env.LITELLM_INCLUDE_SPEND = 'true'
    expect(readIncludeSpend({})).toBe(true)
    delete process.env.LITELLM_INCLUDE_SPEND

    expect(parseSpendSummary([{ spend: 1.5 }, { spend: 2 }])).toEqual({
      totalSpend: 3.5,
      entries: 2,
      days: 7,
    })
    expect(parseSpendSummary({ data: [{ total_spend: 0.5 }] })).toEqual({
      totalSpend: 0.5,
      entries: 1,
      days: 7,
    })
    expect(parseSpendSummary({ '2026-01-01': { spend: 1 } })).toEqual({
      totalSpend: 1,
      entries: 1,
      days: 7,
    })
    expect(parseSpendSummary({ rows: [] })).toBeUndefined()

    const calls: Array<{ url: string; authorization: string | null }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      })
      return new Response(JSON.stringify([{ spend: 1 }, { spend: 2 }]), { status: 200 })
    }) as typeof fetch
    const result = await fetchSpendSummary('http://proxy:4000/v1', 'secret-key')
    expect(result).toEqual({
      spend: { totalSpend: 3, entries: 2, days: 7 },
      status: 200,
    })
    expect(calls[0].url).toContain('http://proxy:4000/spend/logs?start_date=')
    expect(calls[0].url).toContain('end_date=')
    expect(calls[0].url).toContain('summarize=true')
    expect(calls[0].authorization).toBe('Bearer secret-key')

    expect(await fetchSpendSummary('http://proxy:4000')).toEqual({
      error: 'no API key available',
    })
    globalThis.fetch = vi.fn(async () => new Response('no', { status: 401 })) as typeof fetch
    expect(await fetchSpendSummary('http://proxy:4000', 'key')).toEqual({
      status: 401,
      error: 'HTTP 401',
    })
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch
    expect(await fetchSpendSummary('http://proxy:4000', 'key')).toEqual({
      status: 200,
      error: 'invalid spend response',
    })
  })

  it('renders spend errors without breaking status output', () => {
    const report = formatStatusReport([
      {
        id: 'litellm',
        name: 'LiteLLM',
        baseURL: 'http://proxy:4000',
        modelCount: 1,
        modelIds: ['gpt-5'],
        fallbackSource: false,
        health: { healthy: true, status: 200, latencyMs: 5 },
        spendError: 'HTTP 403',
        spendStatus: 403,
      },
    ])
    expect(report).toContain('spend: unavailable (HTTP 403; /spend/logs may require an admin key)')
  })
})
