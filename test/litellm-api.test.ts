import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_REQUEST_TIMEOUT_MS,
  buildAPIURL,
  buildModelInfoMap,
  checkLiteLLMHealth,
  discoverLiteLLMModels,
  fetchLiteLLMModelInfoEntries,
  getRequestTimeoutMs,
  modelsFromInfoEntries,
  normalizeBaseURL,
  readDiscoveryEndpoints,
  readRequestTimeoutMs,
  resolveModelsURL,
} from '../src/utils/litellm-api'

// The alias map is what these tests assert on; read it the same way discovery
// does, through the single exported info path.
async function modelInfo(
  ...args: Parameters<typeof fetchLiteLLMModelInfoEntries>
): Promise<ReturnType<typeof buildModelInfoMap>> {
  return buildModelInfoMap(await fetchLiteLLMModelInfoEntries(...args))
}

const TIMEOUT_ENV = 'LITELLM_REQUEST_TIMEOUT_MS'
const ENDPOINT_ENVS = [
  'LITELLM_MANAGEMENT_BASE_URL',
  'LITELLM_MODELS_ENDPOINT',
  'LITELLM_MODEL_INFO_ENDPOINT',
  'LITELLM_HEALTHY_ONLY',
]

afterEach(() => {
  delete process.env[TIMEOUT_ENV]
  for (const name of ENDPOINT_ENVS) delete process.env[name]
  vi.unstubAllGlobals()
})

describe('reasoning-effort discovery', () => {
  const astra = {
    key: 'bedrock_mantle/openai.gpt-6-astra',
    supports_reasoning: true,
    supports_max_reasoning_effort: true,
    supports_xhigh_reasoning_effort: true,
    supports_none_reasoning_effort: false,
    supports_minimal_reasoning_effort: false,
    supports_low_reasoning_effort: null,
    reasoning_effort_levels: null,
  }

  it.each([
    {
      name: 'restores baseline levels from sparse Astra metadata',
      info: astra,
      params: {},
      expected: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      name: 'reads sparse flags from litellm_params',
      info: { supports_reasoning: true },
      params: astra,
      expected: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      name: 'honours explicit lists without adding baseline levels or flagged extras',
      info: { ...astra, reasoning_effort_levels: ['low', 'high', 'max'] },
      params: {},
      expected: ['low', 'high', 'max'],
    },
    {
      name: 'honours an explicitly empty list',
      info: { ...astra, reasoning_effort_levels: [] },
      params: {},
      expected: [],
    },
    {
      name: 'preserves the existing explicit-list format',
      info: { ...astra, supports_reasoning_efforts: ['high'] },
      params: {},
      expected: ['high'],
    },
    {
      name: 'reads explicit lists from params when model_info is null',
      info: astra,
      params: { reasoning_effort_levels: ['high'] },
      expected: ['high'],
    },
    {
      name: 'model_info false overrides params true',
      info: { ...astra, supports_low_reasoning_effort: false, supports_xhigh_reasoning_effort: false },
      params: { supports_low_reasoning_effort: true, supports_xhigh_reasoning_effort: true },
      expected: ['medium', 'high', 'max'],
    },
    {
      name: 'null flags fall back to params',
      info: astra,
      params: { supports_low_reasoning_effort: false },
      expected: ['medium', 'high', 'xhigh', 'max'],
    },
    {
      name: 'does not invent levels for reasoning models without effort metadata',
      info: { supports_reasoning: true, supports_low_reasoning_effort: null },
      params: {},
      expected: undefined,
    },
    {
      name: 'does not invent levels for unknown models',
      info: {},
      params: {},
      expected: undefined,
    },
    {
      name: 'does not infer reasoning from negative-only search model flags',
      info: {
        key: 'gpt-5-search-api-2025-10-14',
        supports_reasoning: null,
        supports_none_reasoning_effort: false,
        supports_xhigh_reasoning_effort: false,
      },
      params: {},
      expected: undefined,
    },
    {
      name: 'does not infer reasoning from negative-only params flags',
      info: {},
      params: { supports_none_reasoning_effort: false, supports_xhigh_reasoning_effort: false },
      expected: undefined,
    },
    {
      name: 'keeps baseline levels for confirmed reasoning models with negative-only flags',
      info: { supports_reasoning: true, supports_minimal_reasoning_effort: false },
      params: {},
      expected: ['low', 'medium', 'high'],
    },
    {
      name: 'does not infer efforts when the request parameter is unsupported despite positive flags',
      info: {
        key: 'gpt-5-search-api',
        supports_minimal_reasoning_effort: true,
        supported_openai_params: ['max_tokens', 'stream', 'web_search_options'],
      },
      params: {},
      expected: [],
    },
    {
      name: 'honours empty supported params even for a reasoning model',
      info: { ...astra, supported_openai_params: [] },
      params: { supported_openai_params: ['reasoning_effort'] },
      expected: [],
    },
    {
      name: 'falls back to params when supported params metadata is null',
      info: { ...astra, supported_openai_params: null },
      params: { supported_openai_params: ['max_tokens'] },
      expected: [],
    },
    {
      name: 'allows the chat reasoning parameter and prefers model_info over params',
      info: { ...astra, supported_openai_params: ['reasoning_effort'] },
      params: { supported_openai_params: [] },
      expected: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      name: 'allows the Responses API reasoning parameter',
      info: { ...astra, mode: 'responses', supported_openai_params: ['reasoning'] },
      params: {},
      expected: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      name: 'keeps explicit effort lists authoritative over generic supported params',
      info: { reasoning_effort_levels: ['high'], supported_openai_params: [] },
      params: {},
      expected: ['high'],
    },
    {
      name: 'explicitly disabled reasoning overrides lists and flags',
      info: { ...astra, supports_reasoning: false, reasoning_effort_levels: ['high'] },
      params: { supports_reasoning: true },
      expected: [],
    },
    {
      name: 'keeps optional levels opt-in and retains custom positive flags',
      info: { supports_high_reasoning_effort: true, supports_ultra_reasoning_effort: true },
      params: {},
      expected: ['low', 'medium', 'high', 'ultra'],
    },
    {
      name: 'includes explicitly supported none and minimal in stable order',
      info: { supports_minimal_reasoning_effort: true, supports_none_reasoning_effort: true },
      params: {},
      expected: ['none', 'minimal', 'low', 'medium', 'high'],
    },
    {
      name: 'filters malformed list members and removes duplicates',
      info: { reasoning_effort_levels: ['high', null, 1, 'high', 'low'] },
      params: {},
      expected: ['high', 'low'],
    },
  ])('$name', async ({ info, params, expected }) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: [{ model_name: 'test-model', model_info: info, litellm_params: params }],
    })))

    const discovered = await modelInfo('https://proxy.example.com', 'test-key')
    expect(discovered.get('test-model')?.supports_reasoning_efforts).toEqual(expected)
  })
})

describe('display_name discovery', () => {
  it('indexes the display name under every alias /v1/models may use', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: [
        {
          model_name: 'company-alias',
          model_info: { key: 'deployment-key', display_name: 'Company Model' },
          litellm_params: { model: 'openai/gpt-4o' },
        },
      ],
    })))

    const discovered = await modelInfo('https://proxy.example.com', 'test-key')
    expect(discovered.get('company-alias')?.display_name).toBe('Company Model')
    expect(discovered.get('deployment-key')?.display_name).toBe('Company Model')
    expect(discovered.get('openai/gpt-4o')?.display_name).toBe('Company Model')
  })
})

describe('restricted reasoning models', () => {
  // LiteLLM's Pro entries omit supports_low_reasoning_effort, and older
  // entries even report minimal=true despite the provider's restricted set.
  const pro = {
    supports_reasoning: true,
    supports_none_reasoning_effort: false,
    supports_minimal_reasoning_effort: true,
    supports_xhigh_reasoning_effort: true,
    reasoning_effort_levels: null,
  }

  it.each([
    {
      name: 'limits GPT-5.4 Pro to its accepted effort levels',
      info: { ...pro, key: 'gpt-5.4-pro', supports_minimal_reasoning_effort: false },
      params: {},
      expected: ['medium', 'high', 'xhigh'],
    },
    {
      name: 'filters misleading positive minimal metadata for GPT-5.2 Pro',
      info: { ...pro, key: 'gpt-5.2-pro' },
      params: {},
      expected: ['medium', 'high', 'xhigh'],
    },
    {
      name: 'limits GPT-5 Pro to high',
      info: { ...pro, key: 'gpt-5-pro', supports_xhigh_reasoning_effort: false },
      params: {},
      expected: ['high'],
    },
    {
      name: 'recognizes provider-prefixed snapshot keys behind deployment aliases',
      info: { ...pro, key: 'azure/us/gpt-5.4-pro-2026-03-05' },
      params: { model: 'azure/company-deployment' },
      expected: ['medium', 'high', 'xhigh'],
    },
    {
      name: 'uses the upstream model when model_info has no key',
      info: pro,
      params: { model: 'openai/gpt-5.2-pro-2025-12-11' },
      expected: ['medium', 'high', 'xhigh'],
    },
    {
      name: 'uses the upstream model when model_info key is a deployment alias',
      info: { ...pro, key: 'company-reasoner' },
      params: { model: 'openai/gpt-5-pro-2025-10-06' },
      expected: ['high'],
    },
    {
      name: 'honours disabled levels within the restricted set',
      info: { ...pro, key: 'gpt-5.4-pro', supports_medium_reasoning_effort: false, supports_xhigh_reasoning_effort: false },
      params: {},
      expected: ['high'],
    },
    {
      name: 'does not invent optional xhigh support from a model name',
      info: { key: 'gpt-5.4-pro', supports_reasoning: true, supports_minimal_reasoning_effort: false },
      params: {},
      expected: ['medium', 'high'],
    },
    {
      name: 'keeps explicit effort lists authoritative over known restrictions',
      info: { ...pro, key: 'gpt-5.4-pro', reasoning_effort_levels: ['low', 'high'] },
      params: {},
      expected: ['low', 'high'],
    },
    {
      name: 'keeps legacy effort lists authoritative over known restrictions',
      info: { ...pro, key: 'gpt-5.2-pro', supports_reasoning_efforts: ['low'] },
      params: {},
      expected: ['low'],
    },
    {
      name: 'preserves an explicit empty effort list on restricted models',
      info: { ...pro, key: 'gpt-5.4-pro', reasoning_effort_levels: [] },
      params: {},
      expected: [],
    },
    {
      name: 'does not apply Pro restrictions to ordinary GPT-5.4',
      info: { ...pro, key: 'gpt-5.4' },
      params: {},
      expected: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    },
    {
      name: 'does not apply known restrictions to unrecognized Pro model suffixes',
      info: { ...pro, key: 'gpt-5.4-pro-custom' },
      params: {},
      expected: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    },
    {
      name: 'does not infer efforts from a known model name alone',
      info: { key: 'gpt-5.4-pro', supports_reasoning: true },
      params: {},
      expected: undefined,
    },
  ])('$name', async ({ info, params, expected }) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: [{ model_name: 'company-reasoner', model_info: info, litellm_params: params }],
    })))

    const discovered = await modelInfo('https://proxy.example.com', 'test-key')
    expect(discovered.get('company-reasoner')?.supports_reasoning_efforts).toEqual(expected)
  })
})

describe('getRequestTimeoutMs', () => {
  it('defaults to 15000ms when the env var is unset', () => {
    expect(getRequestTimeoutMs()).toBe(15000)
  })

  it('honours a valid override (issue #20)', () => {
    process.env[TIMEOUT_ENV] = '60000'
    expect(getRequestTimeoutMs()).toBe(60000)
  })

  it('accepts the largest timer-safe timeout', () => {
    process.env[TIMEOUT_ENV] = String(MAX_REQUEST_TIMEOUT_MS)
    expect(getRequestTimeoutMs()).toBe(MAX_REQUEST_TIMEOUT_MS)
  })

  it('falls back to the default for invalid values', () => {
    for (const invalid of [
      'abc',
      '0',
      '-5',
      '12.5',
      '',
      String(MAX_REQUEST_TIMEOUT_MS + 1),
      '4294967295',
    ]) {
      process.env[TIMEOUT_ENV] = invalid
      expect(getRequestTimeoutMs()).toBe(15000)
    }
  })
})

describe('readRequestTimeoutMs', () => {
  it('prefers the setting over the env var and the default', () => {
    process.env[TIMEOUT_ENV] = '30000'
    expect(readRequestTimeoutMs({ requestTimeoutMs: 60000 })).toBe(60000)
  })

  it('falls back to the env var, then the default', () => {
    expect(readRequestTimeoutMs({})).toBe(15000)
    process.env[TIMEOUT_ENV] = '30000'
    expect(readRequestTimeoutMs({})).toBe(30000)
  })

  it('ignores settings that are not positive integers', () => {
    process.env[TIMEOUT_ENV] = '30000'
    for (const invalid of [
      '60000',
      0,
      -5,
      12.5,
      null,
      undefined,
      MAX_REQUEST_TIMEOUT_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(readRequestTimeoutMs({ requestTimeoutMs: invalid })).toBe(30000)
    }
  })
})

describe('discovery timeout argument', () => {
  it('applies the explicit timeout to both discovery fetches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
    )
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await discoverLiteLLMModels('https://llm.example.com', 'key', undefined, {}, 45000)
    await fetchLiteLLMModelInfoEntries('https://llm.example.com', 'key', undefined, {}, false, 45000)
    expect(timeout).toHaveBeenCalledTimes(2)
    expect(timeout).toHaveBeenNthCalledWith(1, 45000)
    expect(timeout).toHaveBeenNthCalledWith(2, 45000)
    timeout.mockRestore()
  })
})

describe('normalizeBaseURL', () => {
  it('strips trailing slashes', () => {
    expect(normalizeBaseURL('http://localhost:4000/')).toBe('http://localhost:4000')
    expect(normalizeBaseURL('http://localhost:4000///')).toBe('http://localhost:4000')
  })

  it('strips a /v1 suffix so the plugin can re-append endpoint paths', () => {
    expect(normalizeBaseURL('http://localhost:4000/v1')).toBe('http://localhost:4000')
    expect(normalizeBaseURL('https://proxy.example.com/v1/')).toBe('https://proxy.example.com')
  })

  it('leaves other paths untouched', () => {
    expect(normalizeBaseURL('https://proxy.example.com/api')).toBe('https://proxy.example.com/api')
  })

  it('defaults to localhost:4000', () => {
    expect(normalizeBaseURL(undefined)).toBe('http://localhost:4000')
  })
})

describe('buildAPIURL', () => {
  it('appends /v1/models by default', () => {
    expect(buildAPIURL('http://localhost:4000/v1')).toBe('http://localhost:4000/v1/models')
  })

  it('appends a custom endpoint', () => {
    expect(buildAPIURL('http://localhost:4000/', '/v1/model/info')).toBe(
      'http://localhost:4000/v1/model/info',
    )
  })

  it('uses an absolute endpoint as given instead of prefixing the base URL', () => {
    expect(buildAPIURL('http://localhost:4000', 'https://catalog.example.com/v1/models')).toBe(
      'https://catalog.example.com/v1/models',
    )
  })
})

describe('readDiscoveryEndpoints', () => {
  it('returns nothing for defaults so cache identity is unchanged', () => {
    expect(readDiscoveryEndpoints({})).toEqual({})
    expect(
      readDiscoveryEndpoints({ modelsEndpoint: '/v1/models', modelInfoEndpoint: '/v1/model/info' }),
    ).toEqual({})
  })

  it('reads settings and normalizes the management URL and paths', () => {
    expect(
      readDiscoveryEndpoints({
        managementBaseURL: 'https://management.llm.example.com/v1/',
        modelsEndpoint: 'models',
        modelInfoEndpoint: '/model/info',
      }),
    ).toEqual({
      managementBaseURL: 'https://management.llm.example.com',
      modelsEndpoint: '/models',
      modelInfoEndpoint: '/model/info',
    })
  })

  it('falls back to environment variables, with settings winning', () => {
    process.env.LITELLM_MANAGEMENT_BASE_URL = 'https://env.llm.example.com'
    process.env.LITELLM_MODELS_ENDPOINT = '/env/models'
    process.env.LITELLM_MODEL_INFO_ENDPOINT = '/env/info'
    expect(readDiscoveryEndpoints({ modelsEndpoint: '/custom/models' })).toEqual({
      managementBaseURL: 'https://env.llm.example.com',
      modelsEndpoint: '/custom/models',
      modelInfoEndpoint: '/env/info',
    })
  })

  it('ignores non-string and blank values', () => {
    expect(readDiscoveryEndpoints({ managementBaseURL: 1, modelsEndpoint: '  ' })).toEqual({})
  })

  it('keeps an absolute endpoint URL whole instead of mangling it into a path', () => {
    // Prefixing `/` produced `/https://catalog.example.com/v1/models`, which
    // silently 404s.
    expect(readDiscoveryEndpoints({ modelsEndpoint: 'https://catalog.example.com/v1/models' }))
      .toEqual({ modelsEndpoint: 'https://catalog.example.com/v1/models' })
  })

  it('reads healthyOnly from settings or the environment', () => {
    expect(readDiscoveryEndpoints({ healthyOnly: true })).toEqual({ healthyOnly: true })
    expect(readDiscoveryEndpoints({ healthyOnly: false })).toEqual({})
    process.env.LITELLM_HEALTHY_ONLY = 'true'
    expect(readDiscoveryEndpoints({})).toEqual({ healthyOnly: true })
    expect(readDiscoveryEndpoints({ healthyOnly: false })).toEqual({ healthyOnly: true })
  })

  it('adds the healthy_only query parameter only when enabled', () => {
    expect(resolveModelsURL('https://llm.example.com/v1')).toBe(
      'https://llm.example.com/v1/models',
    )
    expect(resolveModelsURL('https://llm.example.com/v1', { healthyOnly: true })).toBe(
      'https://llm.example.com/v1/models?healthy_only=true',
    )
    expect(
      resolveModelsURL('https://llm.example.com/v1', {
        modelsEndpoint: '/custom/models?team=core',
        healthyOnly: true,
      }),
    ).toBe('https://llm.example.com/custom/models?team=core&healthy_only=true')
  })
})

describe('configurable discovery endpoints', () => {
  const info = {
    data: [{ model_name: 'gpt-5', model_info: { mode: 'chat', reasoning_effort_levels: ['low', 'high'] } }],
  }

  function stubFetch(routes: Record<string, unknown>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (input: unknown) => {
      const body = routes[String(input)]
      return body === undefined
        ? new Response('not found', { status: 404, statusText: 'Not Found' })
        : new Response(JSON.stringify(body), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('fetches model info from the management host', async () => {
    const fetchMock = stubFetch({ 'https://management.llm.example.com/v1/model/info': info })
    const map = await modelInfo('https://llm.example.com/v1', 'key', undefined, {
      managementBaseURL: 'https://management.llm.example.com',
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://management.llm.example.com/v1/model/info',
      expect.anything(),
    )
    expect(map.get('gpt-5')?.supports_reasoning_efforts).toEqual(['low', 'high'])
  })

  it('uses custom endpoint paths on the model host', async () => {
    const fetchMock = stubFetch({
      'https://llm.example.com/custom/models': { data: [{ id: 'gpt-5', object: 'model' }] },
      'https://llm.example.com/custom/info': info,
    })
    const endpoints = { modelsEndpoint: '/custom/models', modelInfoEndpoint: '/custom/info' }
    expect(await discoverLiteLLMModels('https://llm.example.com', 'key', undefined, endpoints)).toHaveLength(1)
    expect((await modelInfo('https://llm.example.com', 'key', undefined, endpoints)).has('gpt-5')).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps the default paths on the model host', async () => {
    const fetchMock = stubFetch({ 'https://llm.example.com/v1/model/info': info })
    await modelInfo('https://llm.example.com', 'key')
    expect(fetchMock).toHaveBeenCalledWith('https://llm.example.com/v1/model/info', expect.anything())
  })

  it('appends healthy_only to the models discovery request', async () => {
    const fetchMock = stubFetch({
      'https://llm.example.com/v1/models?healthy_only=true': {
        data: [{ id: 'gpt-5', object: 'model' }],
      },
    })
    const models = await discoverLiteLLMModels('https://llm.example.com', 'key', undefined, {
      healthyOnly: true,
    })
    expect(models.map((model) => model.id)).toEqual(['gpt-5'])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://llm.example.com/v1/models?healthy_only=true',
      expect.anything(),
    )
  })

  it('health falls back to the info endpoint on the management host', async () => {
    stubFetch({ 'https://management.llm.example.com/v1/model/info': info })
    const endpoints = { managementBaseURL: 'https://management.llm.example.com' }
    expect(await checkLiteLLMHealth('https://llm.example.com', 'key', undefined, endpoints)).toBe(true)
    expect(await checkLiteLLMHealth('https://llm.example.com', 'key')).toBe(false)
  })

  it('builds a model list from info entries', () => {
    expect(
      modelsFromInfoEntries([
        { model_name: 'a', model_info: { mode: 'chat', max_input_tokens: 10, max_output_tokens: 5 } },
        { model_name: 'a', model_info: { mode: 'embedding' } },
        { model_name: 'b' },
      ]),
    ).toEqual([
      { id: 'a', object: 'model', mode: 'chat', max_input_tokens: 10, max_output_tokens: 5 },
      { id: 'b', object: 'model' },
    ])
  })
})

describe('health probe budget', () => {
  it('makes one request after a network error, not two', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      calls.push(String(input))
      throw new Error('ECONNREFUSED')
    })
    expect(await checkLiteLLMHealth('http://127.0.0.1:44470', 'key')).toBe(false)
    // Startup and auto-detection walk several ports, so a second probe here
    // would double the 3 s budget on every unreachable host.
    expect(calls).toHaveLength(1)
  })

  it('stops after a rejected credential instead of retrying the info endpoint', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      calls.push(String(input))
      return new Response('{}', { status: 401 })
    })
    expect(await checkLiteLLMHealth('http://127.0.0.1:44471', 'key')).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it('falls back to the info endpoint when the models path is missing', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      calls.push(String(input))
      return String(input).endsWith('/v1/model/info')
        ? new Response('{"data":[]}', { status: 200 })
        : new Response('{}', { status: 404 })
    })
    expect(await checkLiteLLMHealth('http://127.0.0.1:44472', 'key')).toBe(true)
    expect(calls).toHaveLength(2)
  })
})

describe('sign-in credential scoping', () => {
  it('withholds a sign-in token from a management host on another origin', async () => {
    const headers: Array<Record<string, string>> = []
    vi.stubGlobal('fetch', async (_input: string, init?: RequestInit) => {
      headers.push((init?.headers ?? {}) as Record<string, string>)
      return new Response('{"data":[]}', { status: 200 })
    })

    await fetchLiteLLMModelInfoEntries(
      'http://litellm.internal:4000',
      'sso-access-token',
      { 'CF-Access-Client-Id': 'service-token' },
      { managementBaseURL: 'https://management.example.com' },
      true,
    )
    expect(headers[0]?.Authorization).toBeUndefined()

    // The proxy that issued the token still receives it.
    await fetchLiteLLMModelInfoEntries(
      'http://litellm.internal:4000',
      'sso-access-token',
      undefined,
      { managementBaseURL: 'http://litellm.internal:4000' },
      true,
    )
    expect(headers[1]?.Authorization).toBe('Bearer sso-access-token')

    // An operator API key is not origin-bound and still travels.
    await fetchLiteLLMModelInfoEntries(
      'http://litellm.internal:4000',
      'operator-key',
      undefined,
      { managementBaseURL: 'https://management.example.com' },
      false,
    )
    expect(headers[2]?.Authorization).toBe('Bearer operator-key')
  })
})
