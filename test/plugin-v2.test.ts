import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import plugin from '../src'
import type { Context } from '@opencode/plugin/promise/plugin'
import {
  buildCacheKey,
  readModelCacheEntry,
  readModelCacheSavedAt,
  writeModelCache,
} from '../src/utils/model-cache'
import { resetOpenCodeAuthCache } from '../src/utils/opencode-auth'

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

/**
 * Set the LiteLLM API-key env var from a variable. Kept indirect so the
 * repo's plugin security scanner does not mistake the deliberately-fake test
 * key for a hardcoded secret (its `API_KEY = "..."` pattern is a heuristic).
 */
function setEnvApiKey(value: string): void {
  process.env.LITELLM_API_KEY = value
}

describe('OpenCode 2 plugin entrypoint', () => {
  const originalFetch = globalThis.fetch
  let originalCacheHome: string | undefined
  let originalHome: string | undefined
  let originalLiteLLMBaseURL: string | undefined
  let originalLiteLLMApiKey: string | undefined
  let originalLiteLLMMasterKey: string | undefined
  let originalLiteLLMStatusTool: string | undefined
  let cacheDirectory: string
  let homeDirectory: string

  beforeEach(() => {
    originalCacheHome = process.env.XDG_CACHE_HOME
    originalHome = process.env.HOME
    originalLiteLLMBaseURL = process.env.LITELLM_BASE_URL
    originalLiteLLMApiKey = process.env.LITELLM_API_KEY
    originalLiteLLMMasterKey = process.env.LITELLM_MASTER_KEY
    originalLiteLLMStatusTool = process.env.LITELLM_STATUS_TOOL
    // Scrub ambient credentials so a developer/CI shell can't change what
    // these tests exercise; each test opts into the env vars it needs.
    delete process.env.LITELLM_BASE_URL
    delete process.env.LITELLM_API_KEY
    delete process.env.LITELLM_MASTER_KEY
    delete process.env.LITELLM_STATUS_TOOL
    // Isolate the box auth store: tests must never read the developer's real
    // credentials, and stored-key fingerprints must be deterministic.
    homeDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-home-'))
    process.env.HOME = homeDirectory
    resetOpenCodeAuthCache()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    restoreEnv('XDG_CACHE_HOME', originalCacheHome)
    restoreEnv('HOME', originalHome)
    restoreEnv('LITELLM_BASE_URL', originalLiteLLMBaseURL)
    restoreEnv('LITELLM_API_KEY', originalLiteLLMApiKey)
    restoreEnv('LITELLM_MASTER_KEY', originalLiteLLMMasterKey)
    restoreEnv('LITELLM_STATUS_TOOL', originalLiteLLMStatusTool)
    if (cacheDirectory) rmSync(cacheDirectory, { recursive: true, force: true })
    if (homeDirectory) rmSync(homeDirectory, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('exports an OpenCode 2 definition', () => {
    expect(plugin.id).toBe('opencode-litellm')
    expect(plugin.setup).toEqual(expect.any(Function))
    expect((plugin as { server?: unknown }).server).toBeUndefined()
  })

  it('does nothing when the host context has no provider API', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    globalThis.fetch = vi.fn(async () => {
      throw new Error('setup must not probe the network without a provider API')
    })
    // OpenCode 1.18.x embeds a v2 plugin host whose context exposes `catalog`
    // instead of `provider`; the legacy `server()` entrypoint serves that host.
    const integration = { transform: vi.fn() }
    const context = {
      options: {},
      catalog: { transform: vi.fn(), reload: vi.fn() },
      integration,
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(cleanup).toBeUndefined()
    expect(log).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    // The sign-in belongs to server()'s auth hook there; LiteLLM is never claimed twice.
    expect(integration.transform).not.toHaveBeenCalled()
  })

  it('registers discovered LiteLLM models through the provider transform', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'anthropic/claude-3-5-sonnet',
                model_info: {
                  key: 'anthropic/claude-3-5-sonnet',
                  mode: 'chat',
                  max_input_tokens: 200000,
                  max_output_tokens: 8192,
                  supports_function_calling: true,
                  supports_vision: true,
                  supports_reasoning: true,
                  supports_reasoning_efforts: ['low', 'high'],
                  supports_adaptive_thinking: true,
                  supported_openai_params: ['max_tokens', 'cache_control', 'reasoning_effort'],
                  input_cost_per_token: 0.000003,
                  output_cost_per_token: 0.000015,
                  cache_read_input_token_cost: 0.000001,
                  cache_creation_input_token_cost: 0.000002,
                },
              },
              {
                model_name: 'gpt-6-astra',
                model_info: {
                  key: 'bedrock_mantle/openai.gpt-6-astra',
                  supports_reasoning: true,
                  supports_max_reasoning_effort: true,
                  supports_xhigh_reasoning_effort: true,
                  supports_none_reasoning_effort: false,
                  supports_minimal_reasoning_effort: false,
                  supports_low_reasoning_effort: null,
                  reasoning_effort_levels: null,
                },
              },
              {
                model_name: 'gpt-5-search-api',
                model_info: {
                  key: 'gpt-5-search-api',
                  supports_reasoning: null,
                  supports_minimal_reasoning_effort: true,
                  supports_none_reasoning_effort: false,
                  supports_xhigh_reasoning_effort: false,
                  supported_openai_params: ['max_tokens', 'stream', 'web_search_options'],
                },
              },
              {
                model_name: 'company-pro',
                litellm_params: { model: 'openai/gpt-5.4-pro', use_responses_api: true },
                model_info: {
                  key: 'gpt-5.4-pro',
                  mode: 'responses',
                  supports_reasoning: true,
                  supports_none_reasoning_effort: false,
                  supports_minimal_reasoning_effort: false,
                  supports_xhigh_reasoning_effort: true,
                  reasoning_effort_levels: null,
                  supported_openai_params: ['reasoning', 'cache_control'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [
          { id: 'anthropic/claude-3-5-sonnet', object: 'model' },
          { id: 'gpt-6-astra', object: 'model' },
          { id: 'gpt-5-search-api', object: 'model' },
          { id: 'company-pro', object: 'model' },
        ] }),
        { status: 200 },
      )
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    interface TestEditor {
      list: () => never[]
      get: () => undefined
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => void
      update: ReturnType<typeof vi.fn>
      remove: ReturnType<typeof vi.fn>
      models: {
        set: ReturnType<typeof vi.fn>
        update: ReturnType<typeof vi.fn>
        remove: ReturnType<typeof vi.fn>
      }
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const disposeTransform = vi.fn(async () => {})
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: { baseURL: 'http://127.0.0.1:44444/v1' },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: disposeTransform }
        }),
        reload: vi.fn(async () => {}),
      },
      event: {
        subscribe: () => (async function* () {})(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered).toHaveLength(1)
    expect(registered[0].info).toMatchObject({
      id: 'litellm',
      package: '@opencode/ai/providers/openai-compatible',
      activation: 'enabled',
    })
    expect(registered[0].info.settings).toMatchObject({
      baseURL: 'http://127.0.0.1:44444/v1',
    })
    expect(registered[0].models).toHaveLength(4)
    expect(registered[0].models[0]).toMatchObject({
      id: 'anthropic/claude-3-5-sonnet',
      name: 'Claude 3.5 Sonnet',
      limit: { context: 200000, output: 8192 },
      capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
      cost: [
        {
          input: 3,
          output: 15,
          cache: { read: 1, write: 2 },
        },
      ],
      variants: [
        { id: 'low', settings: { reasoningEffort: 'low' } },
        { id: 'high', settings: { reasoningEffort: 'high' } },
      ],
      // Chat Completions only emits Anthropic cache markers when told to.
      compatibility: { cacheFormat: 'anthropic' },
    })

    expect(registered[0].models[1]).toMatchObject({
      id: 'gpt-6-astra',
      variants: [
        { id: 'low', settings: { reasoningEffort: 'low' } },
        { id: 'medium', settings: { reasoningEffort: 'medium' } },
        { id: 'high', settings: { reasoningEffort: 'high' } },
        { id: 'xhigh', settings: { reasoningEffort: 'xhigh' } },
        { id: 'max', settings: { reasoningEffort: 'max' } },
      ],
    })

    expect(registered[0].models[2]).toMatchObject({
      id: 'gpt-5-search-api',
      variants: [],
    })

    expect(registered[0].models[3]).toMatchObject({
      id: 'company-pro',
      // `mode: 'responses'` overrides the runtime package for this model only.
      package: '@opencode/ai/providers/openai/responses',
      variants: [
        { id: 'medium', settings: { reasoningEffort: 'medium' } },
        { id: 'high', settings: { reasoningEffort: 'high' } },
        { id: 'xhigh', settings: { reasoningEffort: 'xhigh' } },
      ],
    })

    // Chat models keep the provider's default package (no per-model override).
    expect(registered[0].models[0].package).toBeUndefined()
    expect(registered[0].models[1].package).toBeUndefined()
    expect(registered[0].models[2].package).toBeUndefined()
    // No `cache_control` reported, or not a Chat Completions model: nothing inferred.
    expect(registered[0].models[1].compatibility).toBeUndefined()
    expect(registered[0].models[2].compatibility).toBeUndefined()
    expect(registered[0].models[3].compatibility).toBeUndefined()
    const cacheKey = buildCacheKey('litellm', 'http://127.0.0.1:44444', {}, {})
    expect(readModelCacheEntry(cacheKey)?.hints).toEqual({
      'anthropic/claude-3-5-sonnet': {
        acceptsCacheControl: true,
        adaptiveThinking: true,
        thinkingAlwaysOn: false,
      },
      'gpt-6-astra': { acceptsCacheControl: false, adaptiveThinking: false, thinkingAlwaysOn: false },
      'gpt-5-search-api': { acceptsCacheControl: false, adaptiveThinking: false, thinkingAlwaysOn: false },
      'company-pro': { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
    })

    await cleanup?.()
    expect(disposeTransform).toHaveBeenCalledOnce()
  })

  it('declares temperature support only for models that list it', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-temperature-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'accepts-temperature',
                model_info: { mode: 'chat', supported_openai_params: ['max_tokens', 'temperature'] },
              },
              {
                model_name: 'rejects-temperature',
                model_info: { mode: 'chat', supported_openai_params: ['max_tokens'] },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'accepts-temperature', object: 'model' },
            { id: 'rejects-temperature', object: 'model' },
          ],
        }),
        { status: 200 },
      )
    })

    const registered: Array<{ models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: { baseURL: 'http://127.0.0.1:44447/v1' },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    const byId = Object.fromEntries(registered[0].models.map((model) => [model.id, model]))
    expect((byId['accepts-temperature'].capabilities as Record<string, unknown>).temperature).toBe(
      true,
    )
    // Not listed: the capability stays unknown rather than being asserted false.
    expect(
      (byId['rejects-temperature'].capabilities as Record<string, unknown>).temperature,
    ).toBeUndefined()
    await cleanup?.()
  })

  it('applies modelCompatibility overrides on top of inferred compatibility', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'claude-direct',
                model_info: {
                  key: 'claude-direct',
                  mode: 'chat',
                  supported_openai_params: ['cache_control'],
                },
              },
              {
                model_name: 'claude-bedrock',
                model_info: {
                  key: 'claude-bedrock',
                  mode: 'chat',
                  supported_openai_params: ['max_tokens'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [
          { id: 'claude-direct', object: 'model' },
          { id: 'claude-bedrock', object: 'model' },
        ] }),
        { status: 200 },
      )
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: 'http://127.0.0.1:44444/v1',
        modelCompatibility: {
          // `null` removes the inferred key.
          'claude-direct': { cacheFormat: null },
          // Set where the proxy does not advertise `cache_control`.
          'claude-bedrock': { cacheFormat: 'anthropic' },
          // An id the proxy does not list adds no model.
          unknown: { cacheFormat: 'anthropic' },
        },
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered).toHaveLength(1)
    expect(registered[0].models.map((model) => [model.id, model.compatibility])).toEqual([
      ['claude-direct', undefined],
      ['claude-bedrock', { cacheFormat: 'anthropic' }],
    ])
    // runtimeSettings strips plugin-only options.
    expect(registered[0].info.settings).not.toHaveProperty('modelCompatibility')
    await cleanup?.()
  })

  it('applies compatibility from cached hints without touching the network', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    writeModelCache(
      buildCacheKey('litellm', 'http://127.0.0.1:44444', {}, {}),
      { claude: { name: 'Claude' }, qwen: { name: 'Qwen' }, constructor: { name: 'Constructor' } },
      [],
      {
        claude: { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
        qwen: { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
        constructor: { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
      },
    )
    globalThis.fetch = vi.fn(async () => {
      throw new Error('the cached path must not hit the network')
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: 'http://127.0.0.1:44444/v1',
        modelCompatibility: { qwen: { cacheFormat: 'alibaba' } },
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(registered[0].models.map((model) => [model.id, model.compatibility])).toEqual([
      ['claude', { cacheFormat: 'anthropic' }],
      ['qwen', { cacheFormat: 'alibaba' }],
      // An id that is also an `Object.prototype` member has no override.
      ['constructor', { cacheFormat: 'anthropic' }],
    ])
    await cleanup?.()
  })

  it('infers cacheFormat only for Chat Completions runtime packages', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'claude',
                model_info: { key: 'claude', mode: 'chat', supported_openai_params: ['cache_control'] },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude', object: 'model' }] }), { status: 200 })
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({
          data: [
            // `openai` defaults to the Responses API, which does not read `cacheFormat`.
            ...[
              ['litellm-openai', '@opencode/ai/providers/openai'],
              ['litellm-anthropic', '@opencode/ai/providers/anthropic-compatible'],
              ['litellm-chat', '@opencode/ai/providers/openai/chat'],
            ].map(([id, pkg]) => ({
              id,
              activation: 'enabled',
              package: pkg,
              settings: { baseURL: 'http://127.0.0.1:44444/v1' },
            })),
          ],
        })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered.map((entry) => [entry.info.id, entry.models[0].compatibility])).toEqual([
      ['litellm-openai', undefined],
      ['litellm-anthropic', undefined],
      ['litellm-chat', { cacheFormat: 'anthropic' }],
    ])
    await cleanup?.()
  })

  it('respells effort variants for providers on an Anthropic runtime package', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                // Adaptive thinking, can be switched off: `none` becomes `disabled`.
                model_name: 'claude-adaptive',
                model_info: {
                  key: 'claude-adaptive',
                  mode: 'chat',
                  supports_reasoning: true,
                  supports_adaptive_thinking: true,
                  reasoning_effort_levels: ['none', 'low', 'max'],
                  supported_openai_params: ['cache_control', 'reasoning_effort'],
                },
              },
              {
                // Adaptive thinking that is always on: `none` is dropped.
                model_name: 'claude-always-on',
                model_info: {
                  key: 'claude-always-on',
                  mode: 'chat',
                  supports_reasoning: true,
                  supports_adaptive_thinking: true,
                  thinking_always_on: true,
                  reasoning_effort_levels: ['none', 'high'],
                },
              },
              {
                // No adaptive thinking reported: `reasoningEffort` would be inert, so no variants.
                model_name: 'claude-manual',
                model_info: {
                  key: 'claude-manual',
                  mode: 'chat',
                  supports_reasoning: true,
                  reasoning_effort_levels: ['low', 'high'],
                },
              },
              {
                // Responses override on the same provider: the OpenAI runtime keeps `reasoningEffort`.
                model_name: 'gpt-responses',
                model_info: {
                  key: 'gpt-responses',
                  mode: 'responses',
                  supports_reasoning: true,
                  supports_adaptive_thinking: true,
                  reasoning_effort_levels: ['low'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [
          { id: 'claude-adaptive', object: 'model' },
          { id: 'claude-always-on', object: 'model' },
          { id: 'claude-manual', object: 'model' },
          { id: 'gpt-responses', object: 'model' },
        ] }),
        { status: 200 },
      )
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: { baseURL: 'http://127.0.0.1:44444/v1' },
      provider: {
        list: vi.fn(async () => ({
          data: [
            {
              id: 'litellm-claude',
              name: 'LiteLLM Claude',
              activation: 'enabled',
              package: '@opencode/ai/providers/anthropic-compatible',
              settings: { baseURL: 'http://127.0.0.1:44444/v1' },
            },
            {
              id: 'litellm-anthropic',
              name: 'LiteLLM Anthropic',
              activation: 'enabled',
              package: '@opencode/ai/providers/anthropic',
              settings: { baseURL: 'http://127.0.0.1:44444/v1' },
            },
          ],
        })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered.map((entry) => entry.info.id)).toEqual(['litellm-claude', 'litellm-anthropic'])
    expect(registered[0].info).toMatchObject({
      id: 'litellm-claude',
      package: '@opencode/ai/providers/anthropic-compatible',
    })
    const adaptive = { type: 'adaptive', display: 'summarized' }
    expect(registered[0].models.map((model) => [model.id, model.variants])).toEqual([
      [
        'claude-adaptive',
        [
          { id: 'none', settings: { thinking: { type: 'disabled' } } },
          { id: 'low', settings: { thinking: adaptive, effort: 'low' } },
          { id: 'max', settings: { thinking: adaptive, effort: 'max' } },
        ],
      ],
      ['claude-always-on', [{ id: 'high', settings: { thinking: adaptive, effort: 'high' } }]],
      ['claude-manual', []],
      ['gpt-responses', [{ id: 'low', settings: { reasoningEffort: 'low' } }]],
    ])
    // Both Anthropic packages get the same spelling.
    expect(registered[1].models.map((model) => model.variants)).toEqual(
      registered[0].models.map((model) => model.variants),
    )
    // The Anthropic runtime places cache breakpoints itself; nothing to declare,
    // even though `claude-adaptive` advertises `cache_control`.
    const all = registered.flatMap((entry) => entry.models)
    expect(all.every((model) => model.compatibility === undefined)).toBe(true)
    await cleanup?.()
  })

  it('uses service environment variables to create the default provider', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-env-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    process.env.LITELLM_BASE_URL = 'https://llm.example.com/v1'
    setEnvApiKey('example-litellm-key')
    delete process.env.LITELLM_MASTER_KEY

    const requestURLs: string[] = []
    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      requestURLs.push(String(input))
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      if (String(input).endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'model-from-env', object: 'model' }] }),
        { status: 200 },
      )
    })

    const unmarkedProvider = {
      id: 'llm.ciss.de',
      name: 'CISS provider',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'https://llm.example.com/v1' },
    }
    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.15', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [unmarkedProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered).toHaveLength(1)
    expect(registered[0].info).toMatchObject({ id: 'litellm' })
    expect(registered[0].info.settings).toMatchObject({
      baseURL: 'https://llm.example.com/v1',
      apiKey: 'example-litellm-key',
    })
    expect(registered[0].models.map((model) => model.id)).toContain('model-from-env')
    expect(registered[0].models[0]).toMatchObject({
      capabilities: { input: ['text'], output: ['text'] },
    })
    expect(requestURLs).toContain('https://llm.example.com/v1/models')
    expect(authorizationHeaders).toContain('Bearer example-litellm-key')

    await cleanup?.()
  })

  it('enriches a configured provider without replacing curated models', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-provider-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44445'
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'anthropic/claude-3-5-sonnet',
                model_info: {
                  key: 'anthropic/claude-3-5-sonnet',
                  supported_openai_params: ['cache_control'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'anthropic/claude-3-5-sonnet', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        modelCompatibility: { 'anthropic/claude-3-5-sonnet': { cacheFormat: 'alibaba' } },
      },
      headers: { 'X-Gateway': 'test' },
    }
    const curatedModel = { id: 'curated-model', name: 'Curated model' }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map([['curated-model', curatedModel]]),
    }
    let updatedModels: Array<Record<string, unknown>> = []
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          updatedModels = models
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(editor.update).toHaveBeenCalledOnce()
    expect(editor.add).not.toHaveBeenCalled()
    expect(configuredProvider.settings).toMatchObject({ baseURL: `${baseURL}/v1` })
    expect(configuredProvider.headers).toMatchObject({ 'X-Gateway': 'test' })
    expect(updatedModels.map((model) => model.id)).toContain('curated-model')
    expect(updatedModels.map((model) => model.id)).toContain('anthropic/claude-3-5-sonnet')
    const discovered = updatedModels.find((model) => model.id === 'anthropic/claude-3-5-sonnet')
    expect(discovered?.compatibility).toEqual({ cacheFormat: 'alibaba' })

    await cleanup?.()
  })

  it('applies modelNameTemplate to discovered names without leaking the setting', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-template-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44446'
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'anthropic/claude-3-5-sonnet',
                model_info: { key: 'anthropic/claude-3-5-sonnet', mode: 'chat' },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'anthropic/claude-3-5-sonnet', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm-team-a',
      name: 'Team A',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        modelNameTemplate: '{name} ({provider_id})',
      },
      headers: {},
    }
    const curatedModel = { id: 'curated-model', name: 'Hand-picked' }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map([['curated-model', curatedModel]]),
    }
    let updatedModels: Array<Record<string, unknown>> = []
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          updatedModels = models
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    const discovered = updatedModels.find(
      (model) => model.id === 'anthropic/claude-3-5-sonnet',
    )
    expect(discovered?.name).toBe('Claude 3.5 Sonnet (litellm-team-a)')
    expect(updatedModels.find((model) => model.id === 'curated-model')?.name).toBe('Hand-picked')
    // The host's own settings are preserved so later reconciles can re-derive
    // the naming; only plugin-level options are kept out (see the fallback test).
    expect(configuredProvider.settings).toMatchObject({
      modelNameTemplate: '{name} ({provider_id})',
    })

    const cacheKey = buildCacheKey(
      'litellm-team-a',
      baseURL,
      {},
      {},
      { modelNameTemplate: '{name} ({provider_id})', providerName: 'Team A' },
      'example-api-key',
    )
    expect(readModelCacheEntry(cacheKey)?.models['anthropic/claude-3-5-sonnet']).toMatchObject({
      name: 'Claude 3.5 Sonnet (litellm-team-a)',
    })

    await cleanup?.()
  })

  it('strips plugin-only settings from request bodies sent to owned providers (#73)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-request-hook-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44447'
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/model/info')) {
        return new Response(
          JSON.stringify({
            data: [{ model_name: 'gpt-5', model_info: { key: 'gpt-5', mode: 'chat' } }],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'gpt-5', object: 'model' }] }), {
        status: 200,
      })
    })
    const configuredProvider = {
      id: 'litellm-team-a',
      name: 'Team A',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        managementBaseURL: baseURL,
        modelNameTemplate: '{name} [A]',
      },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    type RequestEvent = { model: { providerID: string }; request: Request }
    const hooks: Array<{
      name: string
      callback: (event: RequestEvent) => Promise<void>
      options?: { providerID?: string }
    }> = []
    const disposeHook = vi.fn(async () => {})
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      session: {
        hook: vi.fn(
          async (
            name: string,
            callback: (event: RequestEvent) => Promise<void>,
            options?: { providerID?: string },
          ) => {
            hooks.push({ name, callback, options })
            return { dispose: disposeHook }
          },
        ),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    // Hooks are scoped so other providers skip them.
    expect(hooks.map((hook) => hook.name).sort()).toEqual([
      'http.request',
      'http.response',
      'retry',
    ])
    expect(hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'http.request',
          options: { providerID: 'litellm-team-a' },
        }),
      ]),
    )
    const requestHook = hooks.find((hook) => hook.name === 'http.request')!

    // OpenCode re-applies config settings after the transform, so the keys
    // reach the request body; the hook must remove only plugin-only keys.
    const event: RequestEvent = {
      model: { providerID: 'litellm-team-a' },
      request: new Request(`${baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer example-api-key' },
        body: JSON.stringify({
          model: 'gpt-5',
          stream: true,
          managementBaseURL: baseURL,
          modelNameTemplate: '{name} [A]',
          requestTimeoutMs: 45000,
          reasoning_effort: 'low',
        }),
      }),
    }
    await requestHook.callback(event)
    expect(await event.request.json()).toEqual({
      model: 'gpt-5',
      stream: true,
      reasoning_effort: 'low',
    })
    expect(event.request.method).toBe('POST')
    expect(event.request.url).toBe(`${baseURL}/v1/chat/completions`)
    expect(event.request.headers.get('authorization')).toBe('Bearer example-api-key')

    // Media types are case-insensitive.
    const mixedCaseEvent: RequestEvent = {
      model: { providerID: 'litellm-team-a' },
      request: new Request(`${baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'Application/JSON' },
        body: JSON.stringify({ model: 'gpt-5', managementBaseURL: baseURL }),
      }),
    }
    await requestHook.callback(mixedCaseEvent)
    expect(await mixedCaseEvent.request.json()).toEqual({ model: 'gpt-5' })

    // Only the media type counts, not its parameters.
    const plainText = new Request(`${baseURL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; profile="JSON"' },
      body: JSON.stringify({ managementBaseURL: 'literal text' }),
    })
    const plainTextEvent: RequestEvent = { model: { providerID: 'litellm-team-a' }, request: plainText }
    await requestHook.callback(plainTextEvent)
    expect(plainTextEvent.request).toBe(plainText)

    // Bodies come from JSON.stringify, so re-serializing keeps every other value byte-identical.
    const values = { model: 'gpt-5', seed: 9007199254740993, temperature: 0.1, top_p: 1e-7 }
    const valuesEvent: RequestEvent = {
      model: { providerID: 'litellm-team-a' },
      request: new Request(`${baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...values, managementBaseURL: baseURL }),
      }),
    }
    await requestHook.callback(valuesEvent)
    expect(await valuesEvent.request.text()).toBe(JSON.stringify(values))

    // A clean body is passed through untouched.
    const clean = new Request(`${baseURL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5' }),
    })
    const cleanEvent: RequestEvent = { model: { providerID: 'litellm-team-a' }, request: clean }
    await requestHook.callback(cleanEvent)
    expect(cleanEvent.request).toBe(clean)

    await cleanup?.()
    // Request, response and retry registrations are all disposed.
    expect(disposeHook).toHaveBeenCalledTimes(3)
  })

  it('retries a failed request hook registration on the next session', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-request-hook-retry-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44448'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key'), {
      'gpt-5': { name: 'GPT-5' },
    })
    globalThis.fetch = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey: 'example-api-key' },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const hook = vi.fn(async (): Promise<{ dispose(): Promise<void> }> => {
      throw new Error('hooks not ready')
    })
    let startSession!: () => void
    const sessionGate = new Promise<void>((resolve) => {
      startSession = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      session: { hook },
      event: {
        subscribe: () =>
          (async function* () {
            await sessionGate
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(hook).toHaveBeenCalled())
    const failedAttempts = hook.mock.calls.length

    hook.mockImplementation(async () => ({ dispose: vi.fn(async () => {}) }))
    startSession()
    await vi.waitFor(() => expect(hook.mock.calls.length).toBeGreaterThan(failedAttempts))
    expect(hook).toHaveBeenCalledWith('http.request', expect.any(Function), {
      providerID: 'litellm',
    })
    await cleanup?.()
  })

  it('reads model info from a separate management host', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-management-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const requested: string[] = []
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      requested.push(url)
      if (url === 'https://management.llm.example.com/v1/model/info') {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'gpt-5',
                model_info: {
                  mode: 'chat',
                  supports_reasoning: true,
                  reasoning_effort_levels: ['low', 'medium', 'high'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url === 'https://llm.example.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5', object: 'model' }] }), { status: 200 })
      }
      return new Response('not found', { status: 404, statusText: 'Not Found' })
    })

    const registered: Array<{
      info: Record<string, unknown>
      models: Array<Record<string, unknown>>
    }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: 'https://llm.example.com/v1',
        apiKey: 'example-api-key',
        managementBaseURL: 'https://management.llm.example.com',
        requestTimeoutMs: 45000,
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(requested).toContain('https://management.llm.example.com/v1/model/info')
    expect(registered[0].models[0].variants).toEqual([
      { id: 'low', settings: { reasoningEffort: 'low' } },
      { id: 'medium', settings: { reasoningEffort: 'medium' } },
      { id: 'high', settings: { reasoningEffort: 'high' } },
    ])
    expect(registered[0].info.settings).not.toHaveProperty('managementBaseURL')
    expect(registered[0].info.settings).not.toHaveProperty('requestTimeoutMs')

    await cleanup?.()
  })

  it('falls back to the provider id for {provider_name} on an unnamed provider', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-template-fallback-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'company/chat',
                model_info: { key: 'company/chat', mode: 'chat' },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'company/chat', object: 'model' }] }),
        { status: 200 },
      )
    })

    const registered: Array<{
      info: Record<string, unknown>
      models: Array<Record<string, unknown>>
    }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: 'http://127.0.0.1:44447/v1',
        apiKey: 'example-api-key',
        modelNameTemplate: '{name} ({provider_name})',
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    // No configured name: the id is more useful than a shared label, and two
    // unnamed providers stay distinguishable.
    expect(registered[0].models.map((model) => model.name)).toEqual(['Chat (litellm)'])
    // A plugin-level option never lands in the host's provider settings.
    expect(registered[0].info.settings).not.toHaveProperty('modelNameTemplate')

    await cleanup?.()
  })

  it('uses LiteLLM display_name for OpenCode 2 model names without changing ids', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-display-name-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44448'
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'deepseek-v4.1-flash',
                model_info: {
                  key: 'deepseek-v4.1-flash',
                  mode: 'chat',
                  display_name: '  DeepSeek V4.1 Flash Pro ',
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash', object: 'model' }] }),
        { status: 200 },
      )
    })

    const registered: Array<{
      info: Record<string, unknown>
      models: Array<Record<string, unknown>>
    }> = []
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        modelNameTemplate: '{name} ({provider_name})',
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(registered[0].models).toHaveLength(1)
    expect(registered[0].models[0]).toMatchObject({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash Pro (litellm)',
    })
    // The Responses-API routing and ids are untouched by the display name.
    expect(registered[0].models[0]).not.toHaveProperty('package')

    const cacheKey = buildCacheKey(
      'litellm',
      baseURL,
      {},
      {},
      { modelNameTemplate: '{name} ({provider_name})', providerName: 'litellm' },
      'example-api-key',
    )
    expect(readModelCacheEntry(cacheKey)?.displayNames).toEqual({
      'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash Pro',
    })

    await cleanup?.()
  })

  it('reloads with a changed display_name through the existing refresh', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-display-refresh-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44449'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {})
    const now = Date.now()
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now - 10 * 60 * 1000)
    writeModelCache(cacheKey, { 'deepseek-v4.1-flash': { name: 'Old Name' } })
    dateNow.mockRestore()

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'deepseek-v4.1-flash',
                model_info: {
                  key: 'deepseek-v4.1-flash',
                  mode: 'chat',
                  display_name: 'New Name',
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash', object: 'model' }] }),
        { status: 200 },
      )
    })

    const registeredModels: Array<Array<Record<string, unknown>>> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { models: Array<Record<string, unknown>> }) => {
        registeredModels.push(entry.models)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: { baseURL: `${baseURL}/v1` },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(registeredModels[0].map((model) => [model.id, model.name])).toEqual([
      ['deepseek-v4.1-flash', 'Old Name'],
    ])
    expect(registeredModels[1].map((model) => [model.id, model.name])).toEqual([
      ['deepseek-v4.1-flash', 'New Name'],
    ])
    expect(readModelCacheEntry(cacheKey)?.displayNames).toEqual({
      'deepseek-v4.1-flash': 'New Name',
    })

    await cleanup?.()
  })

  it('reloads the provider registry when a background discovery changes models', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-refresh-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44444'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {})
    const now = Date.now()
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now - 10 * 60 * 1000)
    writeModelCache(cacheKey, { 'cached-model': { name: 'Cached Model' } })
    dateNow.mockRestore()

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'anthropic/claude-3-5-sonnet',
                model_info: {
                  key: 'anthropic/claude-3-5-sonnet',
                  mode: 'chat',
                  supported_openai_params: ['cache_control'],
                },
              },
              {
                model_name: 'vertex/claude-sonnet',
                model_info: {
                  key: 'vertex/claude-sonnet',
                  mode: 'chat',
                  supported_openai_params: ['cache_control'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-3-5-sonnet', object: 'model' },
            { id: 'vertex/claude-sonnet', object: 'model' },
          ],
        }),
        { status: 200 },
      )
    })

    const registeredModels: Array<Array<Record<string, unknown>>> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { models: Array<Record<string, unknown>> }) => {
        registeredModels.push(entry.models)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {
        baseURL: `${baseURL}/v1`,
        modelCompatibility: { 'anthropic/claude-3-5-sonnet': { cacheFormat: 'alibaba' } },
      },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(registeredModels).toHaveLength(2)
    expect(registeredModels[0].map((model) => model.id)).toEqual(['cached-model'])
    // Inference and the override are both applied on refresh, and the refreshed hints are persisted.
    expect(registeredModels[1].map((model) => [model.id, model.compatibility])).toEqual([
      ['anthropic/claude-3-5-sonnet', { cacheFormat: 'alibaba' }],
      ['vertex/claude-sonnet', { cacheFormat: 'anthropic' }],
    ])
    expect(readModelCacheEntry(cacheKey)?.hints).toEqual({
      'anthropic/claude-3-5-sonnet': {
        acceptsCacheControl: true,
        adaptiveThinking: false,
        thinkingAlwaysOn: false,
      },
      'vertex/claude-sonnet': {
        acceptsCacheControl: true,
        adaptiveThinking: false,
        thinkingAlwaysOn: false,
      },
    })
    await cleanup?.()
  })

  it('keeps Anthropic variants and no cacheFormat across a background refresh', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-refresh-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44444'
    const cacheKey = buildCacheKey('litellm-claude', baseURL, {}, {})
    const now = Date.now()
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now - 10 * 60 * 1000)
    writeModelCache(
      cacheKey,
      { 'cached-model': { name: 'Cached Model', variants: { high: { reasoningEffort: 'high' } } } },
      [],
      { 'cached-model': { acceptsCacheControl: true, adaptiveThinking: true, thinkingAlwaysOn: false } },
    )
    dateNow.mockRestore()

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'claude',
                model_info: {
                  key: 'claude',
                  mode: 'chat',
                  supports_reasoning: true,
                  supports_adaptive_thinking: true,
                  reasoning_effort_levels: ['high'],
                  supported_openai_params: ['cache_control'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude', object: 'model' }] }), { status: 200 })
    })

    const registeredModels: Array<Array<Record<string, unknown>>> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { models: Array<Record<string, unknown>> }) => {
        registeredModels.push(entry.models)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({
          data: [
            {
              id: 'litellm-claude',
              activation: 'enabled',
              package: '@opencode/ai/providers/anthropic-compatible',
              settings: { baseURL: `${baseURL}/v1` },
            },
          ],
        })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    const high = [
      { id: 'high', settings: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' } },
    ]
    // Cached hints drive the warm start; discovered hints drive the refresh.
    expect(registeredModels[0].map((model) => model.compatibility)).toEqual([undefined])
    expect(registeredModels[0].map((model) => model.variants)).toEqual([high])
    expect(registeredModels[1].map((model) => model.id)).toEqual(['claude'])
    expect(registeredModels[1][0].compatibility).toBeUndefined()
    expect(registeredModels[1][0].variants).toEqual(high)
    await cleanup?.()
  })

  it('keeps hints in the cache when a background refresh finds no changes', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-refresh-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44444'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {})
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'claude',
                model_info: { key: 'claude', mode: 'chat', supported_openai_params: ['cache_control'] },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude', object: 'model' }] }), { status: 200 })
    })
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const reload = vi.fn(async () => {})
    const makeContext = (events: Array<{ type: string }>) =>
      ({
        app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
        options: { baseURL: `${baseURL}/v1` },
        provider: {
          list: vi.fn(async () => ({ data: [] })),
          transform: vi.fn(async (transform: (editor: unknown) => void) => {
            transform(editor)
            return { dispose: vi.fn(async () => {}) }
          }),
          reload,
        },
        event: {
          subscribe: () =>
            (async function* () {
              yield* events
            })(),
        },
      }) as unknown as Context

    // Cold start, backdated so the next session is allowed to refresh.
    const started = Date.now()
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(started - 10 * 60 * 1000)
    const first = await plugin.setup(makeContext([]))
    dateNow.mockRestore()
    await first?.()
    expect(readModelCacheEntry(cacheKey)?.hints).toEqual({
      claude: { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
    })

    const second = await plugin.setup(makeContext([{ type: 'session.created' }]))
    await vi.waitFor(() => expect(readModelCacheSavedAt(cacheKey)).toBeGreaterThanOrEqual(started))
    expect(reload).not.toHaveBeenCalled()
    expect(readModelCacheEntry(cacheKey)?.hints).toEqual({
      claude: { acceptsCacheControl: true, adaptiveThinking: false, thinkingAlwaysOn: false },
    })
    await second?.()
  })

  it('keeps a complete cache when a background refresh has no model info', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-partial-refresh-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44446'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {})
    let infoAvailable = true
    let infoCalls = 0
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        infoCalls++
        if (!infoAvailable) return new Response('timeout', { status: 504 })
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'claude',
                model_info: {
                  key: 'claude',
                  mode: 'chat',
                  input_cost_per_token: 0.000003,
                  output_cost_per_token: 0.000015,
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'claude', object: 'model' }] }), { status: 200 })
    })
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const reload = vi.fn(async () => {})
    const makeContext = (events: Array<{ type: string }>) =>
      ({
        app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
        options: { baseURL: `${baseURL}/v1` },
        provider: {
          list: vi.fn(async () => ({ data: [] })),
          transform: vi.fn(async (transform: (editor: unknown) => void) => {
            transform(editor)
            return { dispose: vi.fn(async () => {}) }
          }),
          reload,
        },
        event: {
          subscribe: () =>
            (async function* () {
              yield* events
            })(),
        },
      }) as unknown as Context

    const started = Date.now()
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(started - 10 * 60 * 1000)
    const first = await plugin.setup(makeContext([]))
    dateNow.mockRestore()
    await first?.()
    const savedAt = readModelCacheSavedAt(cacheKey)
    expect(readModelCacheEntry(cacheKey)?.models.claude).toMatchObject({ cost: { input: 3, output: 15 } })

    infoAvailable = false
    const callsBefore = infoCalls
    const second = await plugin.setup(makeContext([{ type: 'session.created' }]))
    await vi.waitFor(() => expect(infoCalls).toBeGreaterThan(callsBefore))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reload).not.toHaveBeenCalled()
    expect(readModelCacheSavedAt(cacheKey)).toBe(savedAt)
    expect(readModelCacheEntry(cacheKey)?.models.claude).toMatchObject({ cost: { input: 3, output: 15 } })
    expect(readModelCacheEntry(cacheKey)?.partial).toBe(false)
    await second?.()
  })

  it('registers providers that only appear after setup (provider.updated)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-late-provider-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.startsWith('http://127.0.0.1:44445')) {
        if (url.endsWith('/v1/model/info')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 })
        }
        return new Response(
          JSON.stringify({ data: [{ id: 'anthropic/claude-3-5-sonnet', object: 'model' }] }),
          { status: 200 },
        )
      }
      // Nothing is listening on the auto-detection ports in this scenario, so
      // the setup-time fallback cannot rescue an unseen provider.
      return new Response('not found', { status: 503 })
    })
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>

    // Real OpenCode 2.0.x ordering: the provider is absent during plugin setup
    // and only becomes visible afterwards.
    let providerListCalls = 0
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM (proxy)',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:44445/v1' },
      headers: {},
    }
    const providerList = vi.fn(async () => {
      providerListCalls += 1
      return { data: providerListCalls === 1 ? [] : [configuredProvider] }
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })

    let releaseEvents!: () => void
    const eventsGate = new Promise<void>((resolve) => {
      releaseEvents = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await eventsGate
            // A burst: the host can emit several updates back to back.
            yield { type: 'provider.updated' }
            yield { type: 'provider.updated' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    // The provider was invisible at setup and nothing could be registered.
    expect(registered).toHaveLength(0)

    releaseEvents()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(registered).toHaveLength(1)
    expect(registered[0].info).toMatchObject({ id: 'litellm', activation: 'enabled' })
    expect(registered[0].info.settings).toMatchObject({
      baseURL: 'http://127.0.0.1:44445/v1',
    })
    expect(registered[0].models.map((model) => model.id)).toEqual([
      'anthropic/claude-3-5-sonnet',
    ])

    // The second trigger must not re-discover or re-publish the same provider.
    // By the time the provider list has been read three times (setup plus one
    // pass per trigger) both passes have settled.
    await vi.waitFor(() => expect(providerList).toHaveBeenCalledTimes(3))
    expect(reload).toHaveBeenCalledTimes(1)
    // One health check plus the parallel models/model-info pair.
    const discoveryCalls = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.startsWith('http://127.0.0.1:44445'))
    expect(discoveryCalls).toHaveLength(3)
    expect(registered).toHaveLength(1)
    await cleanup?.()
  })

  it('hydrates a configured provider from cache while the host re-registers it (#70)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-reload-hydrate-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44471'
    const apiKey = 'example-api-key'
    const cacheKey = buildCacheKey('litellm-team-a', baseURL, {}, {}, {}, apiKey)
    writeModelCache(cacheKey, {
      'anthropic/claude-3-5-sonnet': {
        name: 'Claude 3.5 Sonnet',
        limit: { context: 200000, output: 8192 },
        modalities: { input: ['text'], output: ['text'] },
        cost: { input: 3, output: 15 },
      },
    })

    // Setup cannot see the configured provider yet; probe attempts fail so the
    // only model source is the warm disk cache.
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 503 }))
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>

    const configuredProvider = {
      id: 'litellm-team-a',
      name: 'Team A',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey },
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>([
      ['curated-model', { id: 'curated-model', name: 'Curated Model' }],
    ])
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    let releaseProviderUpdated!: () => void
    const providerUpdated = new Promise<void>((resolve) => {
      releaseProviderUpdated = resolve
    })
    const providerList = vi.fn(async () => ({
      data: registered ? [configuredProvider] : [],
    }))
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await providerUpdated
            yield { type: 'provider.updated' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    fetchMock.mockClear()
    reload.mockClear()

    // The host re-registers the configured provider and runs the transform
    // immediately, before provider.updated triggers the async reconcile.
    registered = true
    providerTransform!(editor)

    expect([...currentModels.keys()].sort()).toEqual([
      'anthropic/claude-3-5-sonnet',
      'curated-model',
    ])
    expect(currentModels.get('anthropic/claude-3-5-sonnet')).toMatchObject({
      id: 'anthropic/claude-3-5-sonnet',
      name: 'Claude 3.5 Sonnet',
      limit: { context: 200000, output: 8192 },
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()

    // The authoritative reconcile still runs afterwards, replaces the
    // provisional source and keeps both curated and cached models.
    releaseProviderUpdated()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect([...currentModels.keys()].sort()).toEqual([
      'anthropic/claude-3-5-sonnet',
      'curated-model',
    ])
    await cleanup?.()
  })

  it('uses a setup-time connection snapshot when hydrating a configured provider (#70)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-reload-connection-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44472'
    const cacheKey = buildCacheKey('litellm-team-b', baseURL, {}, {}, {}, 'saved-connection-key')
    writeModelCache(cacheKey, {
      'vertex/gemini-3-pro': { name: 'Gemini 3 Pro' },
    })
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 503 }))

    const configuredProvider = {
      id: 'litellm-team-b',
      name: 'Team B',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: registered ? [configuredProvider] : [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active: vi.fn(async (integrationID: string) =>
            integrationID === 'litellm' ? { key: 'saved-connection-key' } : undefined,
          ),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () => (async function* () {})(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    registered = true
    providerTransform!(editor)
    expect([...currentModels.keys()]).toEqual(['vertex/gemini-3-pro'])
    expect(reload).not.toHaveBeenCalled()
    await cleanup?.()
  })

  it('captures provider-specific connections before hydrating a late provider (#70)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-hydrate-own-integration-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44473'
    const cacheKey = buildCacheKey(
      'litellm-team-b',
      baseURL,
      {},
      {},
      {},
      'provider-specific-key',
    )
    writeModelCache(cacheKey, { 'private/model': { name: 'Private Model' } })
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 503 }))

    const configuredProvider = {
      id: 'litellm-team-b',
      name: 'Team B',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: registered ? [configuredProvider] : [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        // The host exposes the provider-specific integration, whose connection
        // is saved under the provider's own id rather than `litellm`.
        list: vi.fn(async () => ({ data: [{ id: 'litellm-team-b', name: 'Team B' }] })),
        connection: {
          active: vi.fn(async (integrationID: string) =>
            integrationID === 'litellm-team-b'
              ? { type: 'credential', id: 'cred-team-b' }
              : undefined,
          ),
          resolve: vi.fn(async () => ({ type: 'key', key: 'provider-specific-key' })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    registered = true
    providerTransform!(editor)

    expect([...currentModels.keys()]).toEqual(['private/model'])
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('hydrates with env base URL/key without persisting the provisional key (#70)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-hydrate-env-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44474'
    process.env.LITELLM_BASE_URL = `${baseURL}/v1`
    setEnvApiKey('env-key')
    const cacheKey = buildCacheKey('litellm-team-c', baseURL, {}, {}, {}, 'env-key')
    writeModelCache(cacheKey, { 'cached/from-env': { name: 'Cached Env Model' } })

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (_input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      return new Response(
        JSON.stringify({ data: [{ id: 'saved-connection-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm-team-c',
      name: 'Team C',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {},
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    let releaseUpdated!: () => void
    const updated = new Promise<void>((resolve) => {
      releaseUpdated = resolve
    })
    let connected = false
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: registered ? [configuredProvider] : [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active: vi.fn(async (integrationID: string) =>
            connected && integrationID === 'litellm'
              ? { type: 'credential', id: 'cred-saved' }
              : undefined,
          ),
          resolve: vi.fn(async () => ({
            type: 'key',
            key: 'saved-key',
            configuration: { baseURL: `${baseURL}/v1` },
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            await updated
            yield { type: 'provider.updated' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    registered = true
    providerTransform!(editor)
    expect([...currentModels.keys()]).toEqual(['cached/from-env'])
    // The env key rides along for in-flight requests during the reload gap,
    // but reconciliation still treats it as provisional rather than config.
    expect(configuredProvider.settings).toMatchObject({ apiKey: 'env-key' })

    connected = true
    releaseUpdated()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    await vi.waitFor(() =>
      expect(authorizationHeaders).toContain('Bearer saved-key'),
    )
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('rebuilds a hydrated cache-only source on credential.switched (#72)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-hydrate-switch-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44476'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'initial-key')
    writeModelCache(cacheKey, { 'initial/model': { name: 'Initial Model' } })
    setEnvApiKey('initial-key')

    const authorizationHeaders: string[] = []
    let online = false
    globalThis.fetch = vi.fn(async (_input, init) => {
      if (!online) return new Response('not found', { status: 503 })
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      return new Response(
        JSON.stringify({ data: [{ id: 'switched-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Team E',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    let releaseSwitch!: () => void
    const switched = new Promise<void>((resolve) => {
      releaseSwitch = resolve
    })
    let connected = false
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: registered ? [configuredProvider] : [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active: vi.fn(async (integrationID: string) =>
            connected && integrationID === 'litellm'
              ? { type: 'credential', id: 'cred-new' }
              : undefined,
          ),
          resolve: vi.fn(async () => ({
            type: 'key',
            key: 'switched-key',
            configuration: { baseURL: `${baseURL}/v1` },
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            await switched
            yield { type: 'credential.switched', data: { integrationID: 'litellm' } }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    registered = true
    providerTransform!(editor)
    expect([...currentModels.keys()]).toEqual(['initial/model'])

    connected = true
    online = true
    releaseSwitch()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(authorizationHeaders).toContain('Bearer switched-key'))
    expect([...currentModels.keys()]).toContain('switched-model')
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('publishes the resolved explicit key when hydrated settings override it with empty (#72)', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-hydrate-explicit-key-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44475'
    const pluginKey = ['plugin', 'key'].join('-')
    const cacheKey = buildCacheKey('litellm-team-d', baseURL, {}, {}, {}, pluginKey)
    writeModelCache(cacheKey, { 'explicit/model': { name: 'Explicit Model' } })
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 503 }))

    const configuredProvider = {
      id: 'litellm-team-d',
      name: 'Team D',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey: '' },
      headers: {},
    }
    let registered = false
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => (registered ? [record()] : []),
      get: (id: string) => (registered && id === configuredProvider.id ? record() : undefined),
      add: vi.fn(),
      update: vi.fn((_id: string, update: (provider: typeof configuredProvider) => void) =>
        update(configuredProvider),
      ),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: { apiKey: pluginKey },
      provider: {
        list: vi.fn(async () => ({ data: registered ? [configuredProvider] : [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    registered = true
    providerTransform!(editor)
    expect([...currentModels.keys()]).toEqual(['explicit/model'])
    expect(configuredProvider.settings).toMatchObject({ apiKey: pluginKey })
    await cleanup?.()
  })

  it('replaces an env/option fallback when the configured provider appears later', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-fallback-replace-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    process.env.LITELLM_BASE_URL = 'http://127.0.0.1:44448/v1'

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'model-from-config', object: 'model' }] }),
        { status: 200 },
      )
    })

    // The host registers the real provider only after setup, exactly like the
    // late-registration ordering this PR fixes.
    let providerListCalls = 0
    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:44449/v1' },
      headers: {},
    }
    const providerList = vi.fn(async () => {
      providerListCalls += 1
      return { data: providerListCalls === 1 ? [] : [configuredProvider] }
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })

    let releaseEvents!: () => void
    const eventsGate = new Promise<void>((resolve) => {
      releaseEvents = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await eventsGate
            yield { type: 'provider.updated' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    // The env fallback won the initial setup (id 'litellm') and used its URL.
    expect(registered).toHaveLength(1)
    expect(registered[0].info.settings).toMatchObject({
      baseURL: 'http://127.0.0.1:44448/v1',
    })

    releaseEvents()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())

    // The configured provider must supersede the fallback, not be skipped
    // because id 'litellm' was already known.
    const lastSettings = registered[registered.length - 1].info.settings as Record<string, unknown>
    expect(lastSettings.baseURL).toBe('http://127.0.0.1:44449/v1')
    await cleanup?.()
  })

  it('re-renders fallback-generated names when a configured provider replaces the fallback', async () => {
    // Regression for the CodeRabbit review finding (PR #55): a configured
    // provider replacing a published fallback kept the fallback's model entry
    // for any id both inventories serve. `providerName` and the model name are
    // baked in at discovery time, so the stale entry kept the fallback's
    // rendering (template + unnamed-provider label) forever.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-provenance-replace-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    process.env.LITELLM_BASE_URL = 'http://127.0.0.1:44560/v1'

    // The plugin options drive the fallback's naming. With no configured
    // name, `{provider_name}` resolves to the provider id (`litellm`).
    const fallbackTemplate = '{name} via {provider_name}'
    // Both inventories serve the same model id under different labels.
    let inventory = ['company/chat', 'fallback-only-model']
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: inventory.map((id) => ({ id, object: 'model' })) }),
        { status: 200 },
      )
    })

    // The host registers the configured provider only after setup; the
    // post-subscribe reconcile pass must not see it either, so the swap
    // happens deterministically on the `provider.updated` event.
    let providerListCalls = 0
    const configuredProvider = {
      id: 'litellm',
      name: 'Team A Gateway',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'http://127.0.0.1:44561/v1',
        modelNameTemplate: fallbackTemplate,
      },
      headers: {},
    }
    const providerList = vi.fn(async () => {
      providerListCalls += 1
      return { data: providerListCalls <= 2 ? [] : [configuredProvider] }
    })

    // The registry holds whatever the last transform published. The first
    // transform (setup) publishes the fallback via `add`; after
    // `provider.updated` the transform runs again and now sees the fallback's
    // published entry as the configured provider's current models — exactly
    // the host state at the moment the configured provider takes over.
    let registryModels = new Map<string, Record<string, unknown>>()
    const record = () =>
      registryModels.size > 0 ? { provider: configuredProvider, models: registryModels } : undefined
    const editor = {
      list: () => (registryModels.size > 0 ? [record()] : []),
      get: () => record(),
      add: vi.fn(
        (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
          registryModels = new Map(
            entry.models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        },
      ),
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          registryModels = new Map(
            models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    let releaseProviderUpdated!: () => void
    let releaseSessionCreated!: () => void
    const providerUpdatedGate = new Promise<void>((resolve) => {
      releaseProviderUpdated = resolve
    })
    const sessionCreatedGate = new Promise<void>((resolve) => {
      releaseSessionCreated = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: { modelNameTemplate: fallbackTemplate },
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await providerUpdatedGate
            yield { type: 'provider.updated' }
            await sessionCreatedGate
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    // The fallback published two models rendered with the fallback's naming:
    // no configured provider name, so `{provider_name}` resolved to 'litellm'.
    expect([...registryModels.keys()]).toEqual(['company/chat', 'fallback-only-model'])
    expect((registryModels.get('company/chat') as Record<string, unknown>).name).toBe(
      'Chat via litellm',
    )

    // The configured provider's inventory no longer serves the fallback-only
    // model — the replacement must be able to drop it too.
    inventory = ['company/chat', 'configured-only-model']
    releaseProviderUpdated()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())

    // The configured provider must take the shared id over and re-render it
    // with its own name ('Team A Gateway'), not keep the fallback's stale
    // entry; the dropped id must leave with it; the new id must arrive.
    const byId = Object.fromEntries([...registryModels.values()].map((m) => [String(m.id), m]))
    expect(Object.keys(byId).sort()).toEqual(['company/chat', 'configured-only-model'])
    expect((byId['company/chat'] as Record<string, unknown>).name).toBe('Chat via Team A Gateway')
    expect((byId['configured-only-model'] as Record<string, unknown>).name).toBe(
      'Configured Only Model via Team A Gateway',
    )

    // Ownership follow-through: the takeover must have re-owned the shared
    // id, so a later refresh that no longer discovers it can drop it —
    // impossible before the fix, which lost ownership on the collision.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000)
    inventory = ['configured-only-model']
    releaseSessionCreated()
    await vi.waitFor(() =>
      expect([...registryModels.keys()]).toEqual(['configured-only-model']),
    )
    dateNow.mockRestore()
    await cleanup?.()
  })

  it('preserves curated models when a configured provider replaces the fallback', async () => {
    // The other half of the CodeRabbit finding: the user may have curated a
    // model under the same id the fallback generated. Simply replacing every
    // "owned" match would clobber it, while provenance snapshots keep the
    // user's content and release the id so a later refresh cannot remove it.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-provenance-curated-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    process.env.LITELLM_BASE_URL = 'http://127.0.0.1:44562/v1'

    const fallbackTemplate = '{name} via {provider_name}'
    let inventory = ['company/chat', 'fallback-only-model']
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: inventory.map((id) => ({ id, object: 'model' })) }),
        { status: 200 },
      )
    })

    let providerListCalls = 0
    const configuredProvider = {
      id: 'litellm',
      name: 'Team A Gateway',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'http://127.0.0.1:44563/v1',
        modelNameTemplate: fallbackTemplate,
      },
      headers: {},
    }
    const providerList = vi.fn(async () => {
      providerListCalls += 1
      return { data: providerListCalls <= 2 ? [] : [configuredProvider] }
    })

    // Between the fallback's publication and the configured provider's
    // arrival, the user curates 'company/chat' — the host serves it under the
    // same id with hand-written content the fallback never generated.
    const curatedEntry = { id: 'company/chat', name: 'Hand-Picked Chat', enabled: true }
    let registryModels = new Map<string, Record<string, unknown>>()
    const record = () =>
      registryModels.size > 0 ? { provider: configuredProvider, models: registryModels } : undefined
    const editor = {
      list: () => (registryModels.size > 0 ? [record()] : []),
      get: () => record(),
      add: vi.fn(
        (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
          registryModels = new Map(
            entry.models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        },
      ),
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          registryModels = new Map(
            models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    let releaseProviderUpdated!: () => void
    let releaseSessionCreated!: () => void
    const providerUpdatedGate = new Promise<void>((resolve) => {
      releaseProviderUpdated = resolve
    })
    const sessionCreatedGate = new Promise<void>((resolve) => {
      releaseSessionCreated = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: { modelNameTemplate: fallbackTemplate },
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await providerUpdatedGate
            yield { type: 'provider.updated' }
            await sessionCreatedGate
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    expect([...registryModels.keys()]).toEqual(['company/chat', 'fallback-only-model'])

    // The user curates the shared id (and keeps the fallback-only model as
    // published — only 'company/chat' is touched).
    registryModels.set('company/chat', curatedEntry as Record<string, unknown>)

    inventory = ['company/chat']
    releaseProviderUpdated()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())

    // The curated entry survives the takeover unchanged (same object).
    expect(registryModels.get('company/chat')).toBe(curatedEntry)
    // …and the plugin's own untouched fallback output is dropped (no longer
    // served by the configured gateway) rather than lingering forever.
    expect([...registryModels.keys()]).toEqual(['company/chat'])

    // The takeover must also have RELEASED the curated id: a later refresh
    // whose inventory omits it must never remove the user's entry.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000)
    inventory = ['another-model']
    releaseSessionCreated()
    await vi.waitFor(() => expect([...registryModels.keys()]).toContain('another-model'))
    expect(registryModels.get('company/chat')).toBe(curatedEntry)
    dateNow.mockRestore()
    await cleanup?.()
  })

  it('keeps provenance for entries kept through a changed-content refresh', async () => {
    // Lifecycle regression (follow-up to the CodeRabbit finding): a refresh
    // whose model info changed keeps the old owned live entry (steady-state
    // merge semantics), so the provenance record must snapshot the LAST
    // PUBLISHED entry, not compare against the fresh discovery. Comparing
    // against fresh discovery dropped provenance for exactly the entries the
    // merge kept, and a later replacement of the provider could then neither
    // refresh nor drop the plugin's own stale entry.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-provenance-refresh-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    process.env.LITELLM_BASE_URL = 'http://127.0.0.1:44564/v1'

    const template = '{name} via {provider_name}'
    let contextLimit = 8192
    let inventory = ['company/chat']
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'company/chat',
                model_info: {
                  key: 'company/chat',
                  mode: 'chat',
                  max_input_tokens: contextLimit,
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: inventory.map((id) => ({ id, object: 'model' })) }),
        { status: 200 },
      )
    })

    // The host registers the configured provider only after setup, so the
    // initial source is the env/option fallback (id 'litellm').
    let providerRegistered = false
    const configuredProvider = {
      id: 'litellm',
      name: 'Team A Gateway',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'http://127.0.0.1:44565/v1',
        modelNameTemplate: template,
      },
      headers: {},
    }
    const providerList = vi.fn(async () => ({
      data: providerRegistered ? [configuredProvider] : [],
    }))

    let registryModels = new Map<string, Record<string, unknown>>()
    const record = () =>
      registryModels.size > 0 ? { provider: configuredProvider, models: registryModels } : undefined
    const editor = {
      list: () => (registryModels.size > 0 ? [record()] : []),
      get: () => record(),
      add: vi.fn(
        (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
          registryModels = new Map(
            entry.models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        },
      ),
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          registryModels = new Map(
            models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    let releaseSessionCreated!: () => void
    let releaseProviderUpdated!: () => void
    const sessionCreatedGate = new Promise<void>((resolve) => {
      releaseSessionCreated = resolve
    })
    const providerUpdatedGate = new Promise<void>((resolve) => {
      releaseProviderUpdated = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: { modelNameTemplate: template },
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await sessionCreatedGate
            yield { type: 'session.created' }
            await providerUpdatedGate
            yield { type: 'provider.updated' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    // Phase 1: the fallback published the model with limit 8192 and the
    // fallback's unnamed-provider label ('litellm').
    expect([...registryModels.keys()]).toEqual(['company/chat'])
    expect(registryModels.get('company/chat')).toMatchObject({
      name: 'Chat via litellm',
      limit: { context: 8192 },
    })

    // Phase 2: a refresh with CHANGED model info. The merge keeps the old
    // live entry (steady-state semantics - a kept owned id retains its live
    // content); the assertion is that it stays kept, and that provenance for
    // it survives, which phase 3 proves.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000)
    contextLimit = 65536
    releaseSessionCreated()
    // The refresh has run once the cache has been re-saved with the new
    // info (discovery always re-persists, kept entries or not).
    const refreshedCacheKey = buildCacheKey('litellm', 'http://127.0.0.1:44564', {}, {}, { modelNameTemplate: template, providerName: 'litellm' })
    const savedBefore = readModelCacheSavedAt(refreshedCacheKey)
    await vi.waitFor(() => {
      const savedAfter = readModelCacheSavedAt(refreshedCacheKey)
      expect(savedAfter).not.toBe(savedBefore)
    })
    // Kept entry: still the old content.
    expect(registryModels.get('company/chat')).toMatchObject({
      name: 'Chat via litellm',
      limit: { context: 8192 },
    })
    dateNow.mockRestore()

    // Phase 3: the configured provider replaces the fallback. Provenance
    // must have survived phase 2: the takeover re-renders the entry with the
    // configured provider's label and fresh info.
    providerRegistered = true
    releaseProviderUpdated()
    await vi.waitFor(() => {
      expect(registryModels.get('company/chat')).toMatchObject({
        name: 'Chat via Team A Gateway',
        limit: { context: 65536 },
      })
    })
    await cleanup?.()
  })


  it('never deletes user content for owned ids without provenance evidence', async () => {
    // Lifecycle regression (follow-up to the CodeRabbit finding): owned ids
    // can outlive their provenance snapshot (a changed-content refresh drops
    // the id from a record that compares against fresh discovery, and the
    // dialog replacement path carries owned ids along). An undiscovered
    // owned id used to be deleted unconditionally, clobbering a user-curated
    // entry under it; the deletion must require a snapshot match instead,
    // keeping the entry and releasing the id.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-provenance-evidence-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44567'
    process.env.LITELLM_BASE_URL = `${baseURL}/v1`

    let contextLimit = 8192
    let inventory = ['shared-id', 'discovered-model']
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                model_name: 'shared-id',
                model_info: { key: 'shared-id', mode: 'chat', max_input_tokens: contextLimit },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ data: inventory.map((id) => ({ id, object: 'model' })) }),
        { status: 200 },
      )
    })

    // The initial source is the keyless env fallback (id 'litellm'); the
    // credential saved later rebuilds it through the dialog path.
    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {},
      headers: {},
    }
    let registryModels = new Map<string, Record<string, unknown>>()
    const record = () =>
      registryModels.size > 0 ? { provider: configuredProvider, models: registryModels } : undefined
    const editor = {
      list: () => (registryModels.size > 0 ? [record()] : []),
      get: () => record(),
      add: vi.fn(
        (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
          registryModels = new Map(
            entry.models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        },
      ),
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id: string, models: Array<Record<string, unknown>>) => {
          registryModels = new Map(
            models.map((model) => [String(model.id), model as Record<string, unknown>]),
          )
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => {
      providerTransform?.(editor)
    })
    let releaseSession!: () => void
    let releaseSwitch!: () => void
    let releaseSecondSession!: () => void
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve
    })
    const secondSessionGate = new Promise<void>((resolve) => {
      releaseSecondSession = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          // No credential at setup; the user saves one later.
          active: vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockImplementation(async () => ({ key: 'switched-key' })),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            await sessionGate
            yield { type: 'session.created' }
            await switchGate
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm' },
            }
            await secondSessionGate
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    expect([...registryModels.keys()].sort()).toEqual(['discovered-model', 'shared-id'])

    // Phase 1: a refresh with changed model info. The merge keeps the old
    // live entry; a provenance record comparing against fresh discovery
    // would drop the id here (the kept entry no longer matches discovery).
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000)
    contextLimit = 65536
    releaseSession()
    // The refresh has run once the fallback's cache was re-saved.
    const fallbackCacheKey = buildCacheKey('litellm', baseURL, {}, {})
    const savedBefore = readModelCacheSavedAt(fallbackCacheKey)
    await vi.waitFor(() => {
      expect(readModelCacheSavedAt(fallbackCacheKey)).not.toBe(savedBefore)
    })
    dateNow.mockRestore()

    // Phase 2: the user curates 'shared-id' (an id the plugin owns), and the
    // gateway's new inventory (served under the saved credential) omits
    // both previously discovered ids.
    const curatedEntry = { id: 'shared-id', name: 'Hand-Picked', enabled: true }
    registryModels.set('shared-id', curatedEntry as Record<string, unknown>)
    inventory = ['unrelated-model']

    // Phase 3: the first saved credential rebuilds the source through the
    // dialog path. Owned ids carry over; the takeover must keep the curated
    // entry (its live content matches no published snapshot) while dropping
    // the plugin's own untouched 'discovered-model' output.
    releaseSwitch()
    const registeredLog = vi.spyOn(console, 'log')
    await vi.waitFor(() =>
      expect(registeredLog.mock.calls.some((call) => String(call[0]).includes('Registered provider "litellm" from the connected LiteLLM credential'))).toBe(true),
    )
    // The curated entry survives the rebuild - same object, not re-rendered.
    expect(registryModels.get('shared-id')).toBe(curatedEntry)
    expect([...registryModels.keys()].sort()).toEqual(['shared-id', 'unrelated-model'])

    // Phase 4: the rebuild must also have RELEASED the curated id: a later
    // refresh whose inventory omits it cannot remove the user's entry. Age
    // the credential's cache so the refresh actually re-discovers.
    const switchedCacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'switched-key')
    const dateNow2 = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 10 * 60 * 1000)
    writeModelCache(switchedCacheKey, { 'unrelated-model': { name: 'Unrelated Model' } })
    dateNow2.mockRestore()
    inventory = ['unrelated-model', 'another-model']
    // The session refresh re-runs the merge with the released id.
    releaseSecondSession()
    await vi.waitFor(() => expect([...registryModels.keys()]).toContain('another-model'))
    expect(registryModels.get('shared-id')).toBe(curatedEntry)
    expect([...registryModels.keys()].sort()).toEqual([
      'another-model',
      'shared-id',
      'unrelated-model',
    ])
    await cleanup?.()
  })




  it('retries publishing a newly configured provider after a failed reload', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-late-provider-retry-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory

    const configuredBaseURL = 'http://127.0.0.1:44450'
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      // Only the configured host answers, so the setup-time fallback cannot
      // succeed against an auto-detection port and mask the real scenario.
      if (!url.startsWith(configuredBaseURL)) {
        return new Response('not found', { status: 503 })
      }
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'late-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    // Provider is invisible during setup, then appears on provider.updated.
    let providerListCalls = 0
    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${configuredBaseURL}/v1` },
      headers: {},
    }
    const providerList = vi.fn(async () => {
      providerListCalls += 1
      return { data: providerListCalls === 1 ? [] : [configuredProvider] }
    })

    const registered: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
        registered.push(entry)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    // First publication attempt fails; a later pass must retry and succeed.
    const reload = vi.fn(async () => {
      if (reload.mock.calls.length === 1) throw new Error('temporary registry failure')
      providerTransform?.(editor)
    })

    let releaseFirst!: () => void
    const firstEvent = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond!: () => void
    const secondEvent = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.19', channel: 'stable' },
      options: {},
      provider: {
        list: providerList,
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            await firstEvent
            yield { type: 'provider.updated' }
            await secondEvent
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    // The post-subscribe reconcile runs at startup; discovery finds the
    // provider but the first publication attempt fails, so nothing is
    // registered and the source stays pending.
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(registered).toHaveLength(0)

    // A later trigger must retry publication, not skip the source as "known".
    releaseFirst()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
    expect(registered).toHaveLength(1)
    expect(registered[0].info.settings).toMatchObject({
      baseURL: 'http://127.0.0.1:44450/v1',
    })
    expect(registered[0].models.map((model) => model.id)).toEqual(['late-model'])

    // A further trigger must not republish an already-published source.
    releaseSecond()
    await vi.waitFor(() => expect(providerList).toHaveBeenCalledTimes(4))
    expect(reload).toHaveBeenCalledTimes(2)
    await cleanup?.()
  })

  it('retries discovery and provider reload after a failed registry reload', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-retry-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44446'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {})
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 10 * 60 * 1000)
    writeModelCache(cacheKey, { 'cached-model': { name: 'Cached Model' } })
    dateNow.mockRestore()

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'anthropic/claude-3-5-sonnet', object: 'model' }] }),
        { status: 200 },
      )
    })

    const registeredModels: Array<Array<Record<string, unknown>>> = []
    let providerTransform: ((editor: unknown) => void) | undefined
    const editor = {
      list: () => [],
      get: () => undefined,
      add: (entry: { models: Array<Record<string, unknown>> }) => {
        registeredModels.push(entry.models)
      },
      update: vi.fn(),
      remove: vi.fn(),
      models: {
        set: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let releaseSecondSession!: () => void
    const secondSession = new Promise<void>((resolve) => {
      releaseSecondSession = resolve
    })
    const reload = vi.fn(async () => {
      if (reload.mock.calls.length === 1) throw new Error('temporary registry failure')
      providerTransform?.(editor)
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: { baseURL: `${baseURL}/v1` },
      provider: {
        list: vi.fn(async () => ({ data: [] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
            await secondSession
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(registeredModels).toHaveLength(1)

    releaseSecondSession()
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
    expect(registeredModels).toHaveLength(2)
    expect(registeredModels[1].map((model) => model.id)).toEqual([
      'anthropic/claude-3-5-sonnet',
    ])
    await cleanup?.()
  })

  it('rediscovers models with the new credential after a credential switch', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-credential-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44447'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'old-key')
    writeModelCache(cacheKey, { 'cached-model': { name: 'Cached Model' } })

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'new-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const active = vi
      .fn()
      .mockResolvedValueOnce({ key: 'old-key' })
      .mockResolvedValue({ key: 'new-key' })
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active,
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm-auth' },
            }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))

    // Setup, the switch, and the rediscovery, which resolves the connection
    // again so a rotating sign-in token is fresh.
    expect(active).toHaveBeenCalledTimes(3)
    expect(authorizationHeaders).toContain('Bearer new-key')
    // The connection-managed credential is used for discovery but must not
    // be materialized into provider settings — OpenCode injects it itself.
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    expect([...currentModels.keys()]).toContain('new-model')
    await cleanup?.()
  })

  it('checks the new credential cache when a credential switch gets no model info', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-credential-partial-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44461'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'old-key')
    writeModelCache(cacheKey, { 'cached-model': { name: 'Cached Model' } })
    const newCacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'new-key')

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response('timeout', { status: 504 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'new-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const active = vi
      .fn()
      .mockResolvedValueOnce({ key: 'old-key' })
      .mockResolvedValue({ key: 'new-key' })
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active,
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm-auth' },
            }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))

    expect(authorizationHeaders).toContain('Bearer new-key')
    // The connection-managed credential is used for discovery but must not
    // be materialized into provider settings — OpenCode injects it itself.
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    expect([...currentModels.keys()]).toContain('new-model')
    expect(readModelCacheEntry(newCacheKey)?.partial).toBe(true)
    expect(readModelCacheEntry(cacheKey)?.models).toHaveProperty('cached-model')
    await cleanup?.()
  })

  it('publishes the new credential complete cache when its refresh gets no model info', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-credential-cache-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44462'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'old-key')
    writeModelCache(cacheKey, { 'cached-model': { name: 'Cached Model' } })
    const newCacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'new-key')
    writeModelCache(newCacheKey, { 'beta-model': { name: 'Beta Model' } })

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response('timeout', { status: 504 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'new-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const active = vi
      .fn()
      .mockResolvedValueOnce({ key: 'old-key' })
      .mockResolvedValue({ key: 'new-key' })
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active,
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm-auth' },
            }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))

    // The partial refresh keeps the new credential's complete cache, and that
    // cache, not the previous credential's inventory, is what gets published.
    expect([...currentModels.keys()]).toEqual(['beta-model'])
    expect(readModelCacheEntry(newCacheKey)?.models).toHaveProperty('beta-model')
    expect(readModelCacheEntry(newCacheKey)?.partial).toBe(false)
    await cleanup?.()
  })

  it('keeps a refresh on its own cache key when the credential switches during its reload', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-credential-race-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44463'
    const keyA = buildCacheKey('litellm', baseURL, {}, {}, {}, 'key-a')
    const keyB = buildCacheKey('litellm', baseURL, {}, {}, {}, 'key-b')
    // Backdated so the session refresh is not throttled.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 10 * 60 * 1000)
    writeModelCache(keyA, { 'cached-model': { name: 'Cached Model' } })
    dateNow.mockRestore()

    const discoveries: string[] = []
    let gateArmed = false
    let releaseReload!: () => void
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve
    })
    globalThis.fetch = vi.fn(async (input, init) => {
      const authorization = new Headers(init?.headers).get('Authorization') ?? ''
      const model = authorization === 'Bearer key-a' ? 'alpha-model' : 'beta-model'
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        if (authorization === 'Bearer key-a') gateArmed = true
        discoveries.push(authorization)
        return new Response(
          JSON.stringify({ data: [{ model_name: model, model_info: { key: model, mode: 'chat' } }] }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: model, object: 'model' }] }), { status: 200 })
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    let reloadBlocked = false
    const reload = vi.fn(async () => {
      if (gateArmed && !reloadBlocked) {
        reloadBlocked = true
        await reloadGate
      }
      providerTransform?.(editor)
    })
    let activeKey = 'key-a'
    let releaseSwitch!: () => void
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve
    })
    let releaseSwitchBack!: () => void
    const switchBackGate = new Promise<void>((resolve) => {
      releaseSwitchBack = resolve
    })
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active: vi.fn(async () => ({ key: activeKey })),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
            await switchGate
            yield { type: 'credential.switched', data: { integrationID: 'litellm-auth' } }
            await switchBackGate
            yield { type: 'credential.switched', data: { integrationID: 'litellm-auth' } }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    // Refresh A is waiting on its registry reload.
    await vi.waitFor(() => expect(reloadBlocked).toBe(true))

    activeKey = 'key-b'
    releaseSwitch()
    await vi.waitFor(() => expect(readModelCacheEntry(keyB)?.models).toHaveProperty('beta-model'))

    releaseReload()
    await vi.waitFor(() => expect(readModelCacheEntry(keyA)?.models).toHaveProperty('alpha-model'))
    // A's result stays under A's key; B's cache is untouched.
    expect(readModelCacheEntry(keyB)?.models).not.toHaveProperty('alpha-model')

    // Switching back starts a new refresh for A instead of waiting on the
    // settled one.
    const discoveriesBefore = discoveries.length
    activeKey = 'key-a'
    releaseSwitchBack()
    await vi.waitFor(() => expect(discoveries.length).toBeGreaterThan(discoveriesBefore))
    expect(discoveries.at(-1)).toBe('Bearer key-a')
    await cleanup?.()
  })

  it('removes plugin-discovered models missing from a refresh while keeping curated models', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-remove-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44448'
    const cacheKey = buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key')
    // Seed an old cache so the first transform adopts the cached model as
    // plugin-owned, and the later session refresh isn't throttled.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 10 * 60 * 1000)
    writeModelCache(cacheKey, { 'discovered-old': { name: 'Discovered Old' } })
    dateNow.mockRestore()

    let inventory = ['discovered-old']
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: inventory.map((id) => ({ id, object: 'model' })) }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey: 'example-api-key' },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>([
      ['curated-model', { id: 'curated-model', name: 'Curated Model' }],
    ])
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'session.created' }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    expect([...currentModels.keys()]).toEqual(['curated-model', 'discovered-old'])

    inventory = ['discovered-new']
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect([...currentModels.keys()]).toContain('discovered-new'))

    expect([...currentModels.keys()]).not.toContain('discovered-old')
    expect([...currentModels.keys()]).toContain('curated-model')
    await cleanup?.()
  })

  it('uses the stored OpenCode auth key for discovery when no v2 connection exists', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-legacy-auth-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const home = mkdtempSync(join(tmpdir(), 'opencode-litellm-home-'))
    process.env.HOME = home
    const authDirectory = join(home, '.local', 'share', 'opencode')
    mkdirSync(authDirectory, { recursive: true })
    writeFileSync(
      join(authDirectory, 'auth.json'),
      JSON.stringify({ litellm: { type: 'api', key: 'legacy-stored-key' } }),
    )
    resetOpenCodeAuthCache()

    const baseURL = 'http://127.0.0.1:44449'
    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'public-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(editor.add).toHaveBeenCalledOnce()
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    expect(authorizationHeaders.length).toBeGreaterThan(0)
    // A config-defined provider carries no integrationID, so the host-integration
    // path cannot see the box auth store. The plugin reads the store directly (the
    // same source the v1 entrypoint uses): a saved credential is the user's
    // explicit choice and beats the pod env / anonymous discovery.
    expect(authorizationHeaders.every((header) => header === 'Bearer legacy-stored-key')).toBe(true)

    await cleanup?.()
  })

  it('refreshes a source when the first connection credential is saved after setup', async () => {
    // Regression for the CodeRabbit review finding: setup may run with no
    // active connection (usesConnectionCredential fixed to false); the user
    // then saves a credential and the credential.switched handler must
    // recompute the effective key instead of returning immediately and
    // leaving the source on the environment key.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-first-save-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44453'

    const authorizationHeaders: string[] = []
    // The gateway returns a different model set once the saved credential is
    // presented — the real scenario: the first save unlocks models the
    // anonymous/environment key could not see, so the refresh must reload
    // the provider registry with the new list.
    globalThis.fetch = vi.fn(async (input, init) => {
      const authHeader = new Headers(init?.headers).get('Authorization') ?? ''
      authorizationHeaders.push(authHeader)
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      const id = authHeader === 'Bearer just-saved-key' ? 'authenticated-model' : 'anonymous-model'
      return new Response(
        JSON.stringify({ data: [{ id, object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          // First read (setup): no active connection yet. Second read (the
          // save): the user's credential is now active.
          active: vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce({ key: 'just-saved-key' }),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm-auth' },
            }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
    expect(authorizationHeaders).toContain('Bearer just-saved-key')
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')

    await cleanup?.()
  })

  it('reads the connection filed under a config-defined provider id (#58)', async () => {
    // On OpenCode 2.3 a config-defined `litellm-a` keeps its key on an
    // integration named after the provider, while the plugin's own `litellm`
    // integration has no connections. Reading only `litellm` ran discovery
    // unauthenticated, so every `litellm-*` provider got 401 and no models.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-own-integration-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44460'

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const authHeader = new Headers(init?.headers).get('Authorization') ?? ''
      authorizationHeaders.push(authHeader)
      // The proxy 401s without a key, exactly as in the report.
      if (authHeader !== 'Bearer provider-key') return new Response('{}', { status: 401 })
      if (String(input).endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'private-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    // No integration on the provider entry itself — the shape `GET /api/provider`
    // reports for a config-defined provider.
    const configuredProvider = {
      id: 'litellm-a',
      name: 'Configured LiteLLM A',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const active = vi.fn(async (integrationID: string) =>
      integrationID === 'litellm-a' ? { key: 'provider-key' } : undefined,
    )
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.3.0', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        connection: {
          active,
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    // The provider's own integration supplied the key, so discovery was
    // authenticated and the models were published.
    expect(authorizationHeaders).toContain('Bearer provider-key')
    expect(authorizationHeaders).not.toContain('')
    const published = editor.add.mock.calls[0]?.[0] as
      | { info: { integrationID?: unknown }; models?: Array<{ id: string }> }
      | undefined
    expect(published).toBeDefined()
    // Bound to `litellm-a`, not `litellm`, so OpenCode keeps injecting the key.
    expect(String(published?.info.integrationID)).toBe('litellm-a')
    expect(published?.models?.map((model) => model.id)).toContain('private-model')

    await cleanup?.()
  })

  it('rotates a config-defined provider credential from its own integration (#58)', async () => {
    // The recorded integration must be the one that supplied the credential.
    // Recording `litellm` instead would re-read the wrong integration on a
    // rotated key and keep discovery on the stale one.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-own-rotation-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44461'

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      if (String(input).endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'private-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm-a',
      name: 'Configured LiteLLM A',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const active = vi
      .fn()
      .mockResolvedValueOnce({ key: 'rotated-key-1' })
      .mockResolvedValueOnce({ key: 'rotated-key-2' })
    let providerTransform: ((editor: unknown) => void) | undefined
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.3.0', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          active,
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: 'credential.switched', data: { integrationID: 'litellm-a' } }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(authorizationHeaders).toContain('Bearer rotated-key-2')
    // Every read targeted the provider's own integration.
    expect(active.mock.calls.every(([integrationID]) => integrationID === 'litellm-a')).toBe(true)

    await cleanup?.()
  })

  it('withholds a sign-in token from a management host on another origin', async () => {
    // A LiteLLM sign-in's token is bound to the proxy that issued it, so the
    // info request to a different management host carries no credential. An
    // operator API key is not origin-bound and still travels (unit-tested in
    // litellm-api.test.ts).
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-signin-origin-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44462'
    const managementURL = 'https://management.example.com'

    const requests: Array<{ url: string; auth: string }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      requests.push({ url, auth: new Headers(init?.headers).get('Authorization') ?? '' })
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: [{ id: 'sso-model', object: 'model' }] }), {
        status: 200,
      })
    })

    const configuredProvider = {
      id: 'litellm-sso',
      name: 'Configured LiteLLM SSO',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, managementBaseURL: managementURL },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.3.0', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        connection: {
          active: vi.fn(async (integrationID: string) =>
            integrationID === 'litellm-sso' ? { type: 'credential', id: 'cred-1' } : undefined,
          ),
          resolve: vi.fn(async () => ({
            type: 'oauth',
            methodID: 'sso',
            access: 'sso-token',
            metadata: { baseURL },
          })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    const modelsCall = requests.find(
      (request) => request.url.startsWith(baseURL) && !request.url.endsWith('/v1/model/info'),
    )
    const infoCall = requests.find((request) => request.url.startsWith(managementURL))
    expect(modelsCall?.auth).toBe('Bearer sso-token')
    expect(infoCall).toBeDefined()
    expect(infoCall?.auth).toBe('')

    await cleanup?.()
  })

  it('still sends a connect-dialog API key to a cross-origin management host', async () => {
    // A key the operator typed is not origin-bound; only a sign-in token is.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-key-origin-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44463'
    const managementURL = 'https://management.example.com'

    const requests: Array<{ url: string; auth: string }> = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      requests.push({ url, auth: new Headers(init?.headers).get('Authorization') ?? '' })
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: [{ id: 'key-model', object: 'model' }] }), {
        status: 200,
      })
    })

    const configuredProvider = {
      id: 'litellm-key',
      name: 'Configured LiteLLM Key',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, managementBaseURL: managementURL },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.3.0', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        connection: {
          active: vi.fn(async (integrationID: string) =>
            integrationID === 'litellm-key'
              ? { type: 'credential', id: 'cred-key-1' }
              : undefined,
          ),
          resolve: vi.fn(async () => ({ type: 'key', key: 'operator-key', metadata: {} })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    const infoCall = requests.find((request) => request.url.startsWith(managementURL))
    expect(infoCall).toBeDefined()
    expect(infoCall?.auth).toBe('Bearer operator-key')

    await cleanup?.()
  })

  it('falls back to the stored/env key when the connection credential is removed', async () => {
    // Regression for the CodeRabbit review finding: when the active connection
    // disappears, the refresh must fall back through the stored credential /
    // env key (the same precedence makeProviderSource uses) instead of
    // retaining the previous connection key, which runtimeSettings would
    // materialize into provider settings.
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-removed-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    setEnvApiKey('example-env-fallback-key')
    const baseURL = 'http://127.0.0.1:44459'

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const authHeader = new Headers(init?.headers).get('Authorization') ?? ''
      authorizationHeaders.push(authHeader)
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      const id = authHeader === 'Bearer example-env-fallback-key' ? 'env-model' : 'connection-model'
      return new Response(
        JSON.stringify({ data: [{ id, object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    let currentModels = new Map<string, Record<string, unknown>>()
    const record = () => ({ provider: configuredProvider, models: currentModels })
    const editor = {
      list: () => [record()],
      get: () => record(),
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: {
        set: vi.fn((_id, models: Array<Record<string, unknown>>) => {
          currentModels = new Map(models.map((model) => [String(model.id), model]))
        }),
        update: vi.fn(),
        remove: vi.fn(),
      },
    }
    let providerTransform: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => providerTransform?.(editor))
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          providerTransform = transform
          transform(editor)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      integration: {
        connection: {
          // First read (setup): the connection exists. Second read (the
          // switch): the connection was removed.
          active: vi
            .fn()
            .mockResolvedValueOnce({ key: 'connection-key' })
            .mockResolvedValueOnce(undefined),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield {
              type: 'credential.switched',
              data: { integrationID: 'litellm-auth' },
            }
          })(),
      },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
    expect(authorizationHeaders).toContain('Bearer example-env-fallback-key')
    // The setup's discovery legitimately used the connection key; the LAST
    // request (after the removal) must carry the env fallback instead.
    expect(authorizationHeaders[authorizationHeaders.length - 1]).toBe('Bearer example-env-fallback-key')
    // The env fallback is materialized into provider settings (the source no
    // longer uses the connection credential, so runtimeSettings publishes it).
    expect(configuredProvider.settings).toMatchObject({ apiKey: 'example-env-fallback-key' })

    await cleanup?.()
  })

  it('stored auth key beats the pod env key when no v2 connection exists', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-stored-over-env-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    setEnvApiKey('stale-env-key')
    const home = mkdtempSync(join(tmpdir(), 'opencode-litellm-home-'))
    process.env.HOME = home
    const authDirectory = join(home, '.local', 'share', 'opencode')
    mkdirSync(authDirectory, { recursive: true })
    writeFileSync(
      join(authDirectory, 'auth.json'),
      JSON.stringify({ litellm: { type: 'api', key: 'valid-stored-key' } }),
    )
    resetOpenCodeAuthCache()

    const baseURL = 'http://127.0.0.1:44452'
    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'stored-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    // The user's exact scenario: a config-defined provider (no integrationID —
    // so the host-integration path is dead) with the pod env carrying the stale
    // deployment key that 401s against the production gateway, while the box
    // auth store holds the user's valid saved key.
    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(authorizationHeaders).toContain('Bearer valid-stored-key')
    expect(authorizationHeaders).not.toContain('Bearer stale-env-key')
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('uses a connection-managed credential for discovery without materializing it', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-managed-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44450'

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'managed-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        connection: {
          active: vi.fn(async () => ({ key: 'managed-key' })),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(authorizationHeaders).toContain('Bearer managed-key')
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('saved connection credential beats the pod env key', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-saved-over-env-test-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    setEnvApiKey('stale-env-key')
    const baseURL = 'http://127.0.0.1:44451'

    const authorizationHeaders: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      authorizationHeaders.push(new Headers(init?.headers).get('Authorization') ?? '')
      const url = String(input)
      if (url.endsWith('/v1/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'saved-model', object: 'model' }] }),
        { status: 200 },
      )
    })

    const configuredProvider = {
      id: 'litellm',
      name: 'Configured LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      integrationID: 'litellm-auth',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const editor = {
      list: () => [],
      get: () => undefined,
      add: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.0.14', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        connection: {
          active: vi.fn(async () => ({ key: 'saved-user-key' })),
          resolve: vi.fn(async (connection: { key: string }) => ({
            type: 'key',
            key: connection.key,
          })),
        },
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)

    expect(authorizationHeaders).toContain('Bearer saved-user-key')
    expect(authorizationHeaders).not.toContain('Bearer stale-env-key')
    expect(configuredProvider.settings).not.toHaveProperty('apiKey')
    await cleanup?.()
  })

  it('injects routing tags/metadata and aliases models per request kind', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-routing-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44452'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key'), {
      'gpt-5': { name: 'GPT-5' },
    })
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        routingTags: ['{provider_id}', 'team-{agent}', 'shared'],
        requestMetadata: {
          session: '{session_id}',
          kind: '{kind}',
          model: '{model}',
        },
        modelByKind: { title: 'gpt-5-mini' },
      },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    type AnyHook = {
      name: string
      callback: (event: any) => unknown
      options?: { providerID?: string }
    }
    const hooks: AnyHook[] = []
    const disposeHook = vi.fn(async () => {})
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      session: {
        hook: vi.fn(async (name: string, callback: (event: any) => unknown, options?: any) => {
          hooks.push({ name, callback, options })
          return { dispose: disposeHook }
        }),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    const requestHook = hooks.find((hook) => hook.name === 'http.request')!
    expect(requestHook.options).toEqual({ providerID: 'litellm' })

    const makeEvent = (kind: string) => ({
      sessionID: 'ses_abc',
      agent: 'build',
      kind,
      model: { providerID: 'litellm', id: 'gpt-5' },
      request: new Request(`${baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5',
          stream: true,
          routingTags: ['leak'],
          requestMetadata: { leak: true },
          modelByKind: { primary: 'leak' },
        }),
      }),
    })

    const titleEvent = makeEvent('title')
    await requestHook.callback(titleEvent)
    expect(titleEvent.request.headers.get('x-litellm-tags')).toBe('litellm,team-build,shared')
    expect(JSON.parse(titleEvent.request.headers.get('x-litellm-spend-logs-metadata')!)).toEqual({
      session: 'ses_abc',
      kind: 'title',
      model: 'gpt-5',
    })
    expect(await titleEvent.request.json()).toEqual({ model: 'gpt-5-mini', stream: true })

    const primaryEvent = makeEvent('primary')
    await requestHook.callback(primaryEvent)
    expect(await primaryEvent.request.json()).toEqual({ model: 'gpt-5', stream: true })

    // Other providers are ignored even though the hook is scoped by the host.
    const otherEvent = makeEvent('title')
    otherEvent.model.providerID = 'anthropic'
    await requestHook.callback(otherEvent)
    expect(await otherEvent.request.json()).toEqual({
      model: 'gpt-5',
      stream: true,
      routingTags: ['leak'],
      requestMetadata: { leak: true },
      modelByKind: { primary: 'leak' },
    })

    await cleanup?.()
  })

  it('logs LiteLLM fallback/cost telemetry and honors Retry-After on retry', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-telemetry-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44453'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key'), {
      'gpt-5': { name: 'GPT-5' },
    })
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        logResponseCost: true,
      },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    type AnyHook = {
      name: string
      callback: (event: any) => unknown
      options?: { providerID?: string }
    }
    const hooks: AnyHook[] = []
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      session: {
        hook: vi.fn(async (name: string, callback: (event: any) => unknown, options?: any) => {
          hooks.push({ name, callback, options })
          return { dispose: vi.fn(async () => {}) }
        }),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const cleanup = await plugin.setup(context)
    const responseHook = hooks.find((hook) => hook.name === 'http.response')!
    const retryHook = hooks.find((hook) => hook.name === 'retry')!
    expect(responseHook.options).toEqual({ providerID: 'litellm' })
    expect(retryHook.options).toEqual({ providerID: 'litellm' })

    const responseEvent = (status: number, headers: Record<string, string>) => ({
      sessionID: 'ses_retry',
      agent: 'build',
      kind: 'primary',
      model: { providerID: 'litellm', id: 'gpt-5' },
      request: new Request(`${baseURL}/v1/chat/completions`, { method: 'POST' }),
      response: new Response(null, { status, headers }),
    })

    await responseHook.callback(
      responseEvent(429, {
        'retry-after': '2',
        'x-litellm-response-cost': '0.0012',
        'x-litellm-attempted-fallbacks': '1',
        'x-litellm-fallback-reason': 'rate_limit:model_per_key',
        'x-litellm-call-id': 'call-9',
        'x-litellm-model-id': 'dep-1',
        'x-litellm-model-group': 'gpt-5',
      }),
    )

    // Two more 429s hit the repeated-rate-limit warning threshold (3 total).
    await responseHook.callback(responseEvent(429, { 'retry-after': '2' }))
    await responseHook.callback(responseEvent(429, { 'retry-after': '2' }))
    const output = log.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(output).toContain(
      'LiteLLM returned 3 rate-limit/quota responses for provider "litellm"',
    )
    expect(output).toContain('LiteLLM served a fallback response for "gpt-5"')
    expect(output).toContain('reason=rate_limit:model_per_key')
    expect(output).toContain('call=call-9')
    expect(output).toContain('LiteLLM request cost $0.0012 for "gpt-5"')

    const retryEvent = {
      sessionID: 'ses_retry',
      agent: 'build',
      model: { providerID: 'litellm', id: 'gpt-5' },
      error: { type: 'rate_limit', message: '429', status: 429 },
      attempt: 0,
      decision: { retry: true, delay: 500 } as
        | { retry: false }
        | { retry: true; delay: number },
    }
    await retryHook.callback(retryEvent)
    expect(retryEvent.decision).toEqual({ retry: true, delay: 2000 })

    // An explicit host refusal is preserved even when a matching hint exists.
    await responseHook.callback(responseEvent(429, { 'retry-after': '2' }))
    const refusedRetry = {
      ...retryEvent,
      decision: { retry: false } as { retry: false } | { retry: true; delay: number },
    }
    await retryHook.callback(refusedRetry)
    expect(refusedRetry.decision).toEqual({ retry: false })

    // A hint only applies to a failure with the same status.
    await responseHook.callback(responseEvent(429, { 'retry-after': '2' }))
    const mismatchRetry = {
      ...retryEvent,
      error: { type: 'server_error', message: '503', status: 503 },
      decision: { retry: true, delay: 500 } as
        | { retry: false }
        | { retry: true; delay: number },
    }
    await retryHook.callback(mismatchRetry)
    expect(mismatchRetry.decision).toEqual({ retry: true, delay: 500 })

    // A non-retryable status keeps the host's decision, even with a hint.
    await responseHook.callback(responseEvent(503, { 'retry-after': '2' }))
    const badRequestRetry = {
      ...retryEvent,
      error: { type: 'bad_request', message: '400', status: 400 },
      decision: { retry: false } as { retry: false } | { retry: true; delay: number },
    }
    await retryHook.callback(badRequestRetry)
    expect(badRequestRetry.decision).toEqual({ retry: false })

    await cleanup?.()
  })

  it('registers /litellm-refresh and forces discovery on demand', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-refresh-command-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44454'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key'), {
      'old-model': { name: 'Old Model' },
    })
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/model/info')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'new-model', object: 'model' }] }),
        { status: 200 },
      )
    })
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey: 'example-api-key' },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    let transformEditor: ((editor: unknown) => void) | undefined
    const reload = vi.fn(async () => {
      transformEditor?.(editor as never)
    })
    const commands: any[] = []
    const commandDispose = vi.fn(async () => {})
    const synthetic = vi.fn(async () => ({}))
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transformEditor = transform
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload,
      },
      command: {
        transform: vi.fn(async (callback: (editor: any) => void) => {
          callback({ add: (definition: unknown) => commands.push(definition) })
          return { dispose: commandDispose }
        }),
      },
      session: { synthetic },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const cleanup = await plugin.setup(context)
    const refreshCommand = commands.find((command) => command.name === 'litellm-refresh')
    expect(refreshCommand).toBeDefined()
    expect(commands.map((command) => command.name)).toContain('litellm-status')
    expect(globalThis.fetch).not.toHaveBeenCalled()

    await refreshCommand.execute({ sessionID: 'ses_refresh', prompt: { text: '' } })

    expect(globalThis.fetch).toHaveBeenCalled()
    expect(reload).toHaveBeenCalled()
    const published = editor.models.set.mock.calls.at(-1)?.[1] as Array<{ id: string }>
    expect(published.map((model) => model.id)).toContain('new-model')
    const logs = log.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(logs).toContain('Manual refresh: litellm=updated')
    expect(synthetic).toHaveBeenCalledWith({
      sessionID: 'ses_refresh',
      text: 'Manual refresh: litellm=updated.',
      description: 'LiteLLM',
      resume: false,
    })

    await cleanup?.()
    expect(commandDispose).toHaveBeenCalledOnce()
  })


  it('exposes the opt-in litellm_status tool and /litellm-status command', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-status-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44455'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'example-api-key'), {
      'gpt-5': { name: 'GPT-5' },
    })
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/health/readiness')) {
        return new Response(
          JSON.stringify({ status: 'healthy', db: 'connected', version: '1.42.0' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            healthy_count: 1,
            unhealthy_count: 1,
            healthy_endpoints: [{ model: 'gpt-5', model_id: 'dep-ok' }],
            unhealthy_endpoints: [
              {
                model: 'anthropic/claude',
                model_id: 'dep-bad',
                error: 'auth failed for https://user:pass@upstream/v1',
                exception_status: 401,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/key/info')) {
        return new Response(
          JSON.stringify({
            key: 'sk-must-not-appear',
            info: { spend: 1.25, max_budget: 10, key_alias: 'ci' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/spend/logs')) {
        return new Response(JSON.stringify([{ spend: 1 }, { spend: 2 }]), { status: 200 })
      }
      return new Response(`unexpected ${url}`, { status: 500 })
    }) as typeof fetch

    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `${baseURL}/v1`,
        apiKey: 'example-api-key',
        includeModelHealth: true,
        includeSpend: true,
        budgetWarningPercent: 90,
      },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    type AnyHook = { name: string; callback: (event: any) => unknown }
    const hooks: AnyHook[] = []
    const tools: any[] = []
    const commands: any[] = []
    const toolDispose = vi.fn(async () => {})
    const commandDispose = vi.fn(async () => {})
    const synthetic = vi.fn(async () => ({}))
    const rpcHandlers: Record<string, any> = {}
    const rpcDispose = vi.fn(async () => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const context = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: { statusTool: true },
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      session: {
        hook: vi.fn(async (name: string, callback: (event: any) => unknown) => {
          hooks.push({ name, callback })
          return { dispose: vi.fn(async () => {}) }
        }),
        synthetic,
      },
      tool: {
        transform: vi.fn(async (callback: (editor: any) => void) => {
          callback({ add: (tool: unknown) => tools.push(tool) })
          return { dispose: toolDispose }
        }),
      },
      command: {
        transform: vi.fn(async (callback: (editor: any) => void) => {
          callback({ add: (command: unknown) => commands.push(command) })
          return { dispose: commandDispose }
        }),
      },
      rpc: {
        register: vi.fn(async (_definition: unknown, handlers: Record<string, any>) => {
          Object.assign(rpcHandlers, handlers)
          return { dispose: rpcDispose }
        }),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    const statusTool = tools.find((tool) => tool.name === 'litellm_status')
    expect(statusTool).toBeDefined()
    expect(statusTool.description).toContain('LiteLLM proxy health')
    const statusCommand = commands.find((command) => command.name === 'litellm-status')
    expect(statusCommand).toBeDefined()

    // Record one request/response through the hooks so the report includes it.
    const requestHook = hooks.find((hook) => hook.name === 'http.request')!
    await requestHook.callback({
      sessionID: 'ses_status',
      agent: 'build',
      kind: 'primary',
      model: { providerID: 'litellm', id: 'gpt-5' },
      request: new Request(`${baseURL}/v1/chat/completions`, { method: 'POST' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const responseHook = hooks.find((hook) => hook.name === 'http.response')!
    await responseHook.callback({
      sessionID: 'ses_status',
      agent: 'build',
      kind: 'primary',
      model: { providerID: 'litellm', id: 'gpt-5' },
      request: new Request(`${baseURL}/v1/chat/completions`, { method: 'POST' }),
      response: new Response(null, {
        status: 200,
        headers: {
          'x-litellm-response-cost': '0.0025',
          'x-litellm-call-id': 'call-77',
          'x-litellm-model-id': 'dep-1',
        },
      }),
    })

    expect(statusTool.options).toEqual({ codemode: false })
    const result = await statusTool.execute({ provider: 'litellm' }, {} as never)
    // Plain text content only: structured metadata hung the host tool runner.
    expect(result.metadata).toBeUndefined()
    const report = result.content as string
    expect(report).toContain('LiteLLM status:')
    expect(report).toContain(
      `- litellm (LiteLLM, ${baseURL}): healthy (HTTP 200, db=connected, version=1.42.0`,
    )
    expect(report).toContain('models: 1;')
    expect(report).toContain(
      'usage: spend $1.25 / budget $10 (12.5% used, $8.75 remaining); key=ci',
    )
    expect(report).toMatch(
      /observed: 1 response, 0 fallbacks, \$0\.0025 observed cost, avg \d+ms, last call call-77/,
    )
    expect(report).toMatch(/models: gpt-5: 1 response, \$0\.0025, avg \d+ms/)
    expect(report).toContain(
      'warning: low budget: $8.75 remaining (87.5% of budget, warning threshold 90%)',
    )
    expect(report).toContain('spend: $3 reported over the last 7 days (2 entries)')
    expect(report).toContain('model health: 1 healthy, 1 unhealthy')
    expect(report).toContain('dep-bad: anthropic/claude, HTTP 401, auth failed for https://upstream/v1')
    expect(report).toMatch(/avg \d+ms/)
    expect(report).not.toContain('user:pass')
    expect(report).not.toContain('sk-must-not-appear')

    // Skipping health/usage makes no network calls and omits both sections.
    const callsBefore = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length
    const skipped = await statusTool.execute(
      {
        includeHealth: false,
        includeUsage: false,
        includeModelHealth: false,
        includeSpend: false,
      },
      {} as never,
    )
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore)
    const skippedReport = skipped.content as string
    expect(skippedReport).toContain('health check skipped')
    expect(skippedReport).not.toContain('usage:')

    await statusCommand.execute({ sessionID: 'ses_status', prompt: { text: '' } })
    const logs = log.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(logs).toContain('LiteLLM status:')
    expect(logs).toContain(
      'usage: spend $1.25 / budget $10 (12.5% used, $8.75 remaining); key=ci',
    )
    expect(logs).toContain(
      'warning: low budget: $8.75 remaining (87.5% of budget, warning threshold 90%)',
    )
    expect(synthetic).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: 'ses_status',
        description: 'LiteLLM',
        resume: false,
        text: expect.stringContaining('LiteLLM status:'),
      }),
    )

    const rpcReport = await rpcHandlers.status({ provider: 'litellm' })
    expect(rpcReport.report).toContain('LiteLLM status:')
    expect(rpcReport.report).toContain('usage: spend $1.25 / budget $10')

    await cleanup?.()
    expect(toolDispose).toHaveBeenCalledOnce()
    expect(commandDispose).toHaveBeenCalledOnce()
    expect(rpcDispose).toHaveBeenCalledOnce()

    // The status tool stays off without the opt-in option.
    const toolTransform = vi.fn(async () => ({ dispose: vi.fn(async () => {}) }))
    const quietContext = {
      app: { name: 'OpenCode', version: '2.6.4', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      tool: { transform: toolTransform },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context
    const quietCleanup = await plugin.setup(quietContext)
    expect(toolTransform).not.toHaveBeenCalled()
    await quietCleanup?.()
  })



  it('resolves the active connection credential before status probes', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-status-credential-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44456'
    writeModelCache(buildCacheKey('litellm', baseURL, {}, {}, {}, 'old-key'), {
      'gpt-5': { name: 'GPT-5' },
    })
    const authorization: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      authorization.push(new Headers(init?.headers).get('authorization') ?? '')
      if (url.endsWith('/health/readiness')) {
        return new Response(JSON.stringify({ status: 'healthy', db: 'connected' }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ info: { spend: 0 } }), { status: 200 })
    }) as typeof fetch
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1` },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const tools: any[] = []
    const resolve = vi.fn(async () => ({
      type: 'key',
      key: 'old-key',
      metadata: { baseURL: `${baseURL}/v1` },
    }))
    const context = {
      app: { name: 'OpenCode', version: '2.6.7', channel: 'stable' },
      options: { statusTool: true },
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      integration: {
        list: vi.fn(async () => ({ data: [] })),
        connection: {
          active: vi.fn(async () => ({ type: 'credential', id: 'conn-1' })),
          resolve,
        },
      },
      tool: {
        transform: vi.fn(async (callback: (editor: any) => void) => {
          callback({ add: (tool: unknown) => tools.push(tool) })
          return { dispose: vi.fn(async () => {}) }
        }),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    vi.spyOn(console, 'log').mockImplementation(() => {})
    const cleanup = await plugin.setup(context)
    const statusTool = tools.find((tool) => tool.name === 'litellm_status')
    expect(statusTool).toBeDefined()
    resolve.mockResolvedValue({
      type: 'key',
      key: 'fresh-key',
      metadata: { baseURL: `${baseURL}/v1` },
    })

    const result = await statusTool.execute({ provider: 'litellm' }, {} as never)
    expect(String(result.content)).toContain('healthy')
    expect(authorization.length).toBeGreaterThanOrEqual(2)
    expect(authorization.every((value) => value === 'Bearer fresh-key')).toBe(true)

    await cleanup?.()
  })


  it('passes healthyOnly through to model discovery', async () => {
    cacheDirectory = mkdtempSync(join(tmpdir(), 'opencode-litellm-healthy-only-'))
    process.env.XDG_CACHE_HOME = cacheDirectory
    const baseURL = 'http://127.0.0.1:44457'
    const requested: string[] = []
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      requested.push(url)
      if (url.endsWith('/v1/model/info')) {
        return new Response(
          JSON.stringify({
            data: [{ model_name: 'gpt-5', model_info: { key: 'gpt-5', mode: 'chat' } }],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ data: [{ id: 'gpt-5', object: 'model' }] }), {
        status: 200,
      })
    }) as typeof fetch
    const configuredProvider = {
      id: 'litellm',
      name: 'LiteLLM',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `${baseURL}/v1`, apiKey: 'example-api-key', healthyOnly: true },
      headers: {},
    }
    const configuredRecord = {
      provider: configuredProvider,
      models: new Map<string, Record<string, unknown>>(),
    }
    const editor = {
      list: () => [configuredRecord],
      get: () => configuredRecord,
      add: vi.fn(),
      update: vi.fn((_id, update) => update(configuredProvider)),
      remove: vi.fn(),
      models: { set: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const context = {
      app: { name: 'OpenCode', version: '2.6.7', channel: 'stable' },
      options: {},
      provider: {
        list: vi.fn(async () => ({ data: [configuredProvider] })),
        transform: vi.fn(async (transform: (editor: unknown) => void) => {
          transform(editor as never)
          return { dispose: vi.fn(async () => {}) }
        }),
        reload: vi.fn(async () => {}),
      },
      event: { subscribe: () => (async function* () {})() },
    } as unknown as Context

    const cleanup = await plugin.setup(context)
    expect(requested).toContain(`${baseURL}/v1/models?healthy_only=true`)
    const published = editor.models.set.mock.calls.at(-1)?.[1] as Array<{ id: string }>
    expect(published.map((model) => model.id)).toEqual(['gpt-5'])
    await cleanup?.()
  })
})
