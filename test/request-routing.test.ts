import { describe, expect, it } from 'vitest'
import {
  applyRequestRouting,
  parseRequestRouting,
  readModelByKind,
  readRequestMetadata,
  readRoutingTags,
  renderRoutingTemplate,
} from '../src/utils/request-routing'

describe('request routing helpers', () => {
  it('renders routing template placeholders', () => {
    const context = {
      providerId: 'litellm-team-a',
      providerName: 'Team A',
      modelId: 'gpt-5',
      agent: 'build',
      sessionId: 'ses_123',
      kind: 'title',
    }
    expect(
      renderRoutingTemplate(
        '{provider_id}|{provider}|{provider_name}|{model}|{agent}|{session_id}|{kind}|{unknown}',
        context,
      ),
    ).toBe('litellm-team-a|litellm-team-a|Team A|gpt-5|build|ses_123|title|{unknown}')
  })

  it('falls back to the provider id when no name is set and keeps missing values empty', () => {
    expect(renderRoutingTemplate('{provider_name}/{model}/{agent}', { providerId: 'litellm' })).toBe(
      'litellm//',
    )
  })

  it('reads routing tags from strings and arrays with trimming and dedupe', () => {
    expect(readRoutingTags(' a, b ,a ,, c ')).toEqual(['a', 'b', 'c'])
    expect(readRoutingTags(['x', ' y ', 'x', 3, null])).toEqual(['x', 'y'])
    expect(readRoutingTags(undefined)).toEqual([])
    expect(readRoutingTags({ tag: 'x' })).toEqual([])
  })

  it('reads request metadata scalars and ignores unsupported values', () => {
    expect(
      readRequestMetadata({
        ' team ': 'platform',
        count: 3,
        flag: true,
        bad: { nested: true },
        nil: null,
        '  ': 'ignored',
      }),
    ).toEqual({ team: 'platform', count: '3', flag: 'true' })
    expect(readRequestMetadata(['team'])).toEqual({})
  })

  it('reads per-kind model aliases only for known kinds', () => {
    expect(
      readModelByKind({
        primary: 'gpt-5',
        compaction: ' gpt-5-mini ',
        title: '',
        generate: 4,
        unknown: 'x',
      }),
    ).toEqual({ primary: 'gpt-5', compaction: 'gpt-5-mini' })
    expect(readModelByKind(null)).toEqual({})
  })

  it('parses routing settings from provider options', () => {
    const routing = parseRequestRouting({
      routingTags: ['{provider_id}', 'team'],
      requestMetadata: { agent: '{agent}' },
      modelByKind: { title: 'cheap' },
      logResponseCost: true,
    })
    expect(routing).toEqual({
      tags: ['{provider_id}', 'team'],
      metadata: { agent: '{agent}' },
      modelByKind: { title: 'cheap' },
      logResponseCost: true,
    })
    expect(parseRequestRouting({ logResponseCost: 'yes' })).toEqual({
      tags: [],
      metadata: {},
      modelByKind: {},
      logResponseCost: false,
    })
  })

  it('adds tags and metadata headers without touching the body', async () => {
    const request = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer key',
        'x-litellm-tags': 'existing,shared',
        'x-litellm-spend-logs-metadata': JSON.stringify({ env: 'prod', keep: true }),
      },
      body: JSON.stringify({ model: 'gpt-5', stream: true }),
    })
    const routing = {
      tags: ['{provider_id}', 'shared'],
      metadata: { team: '{provider_name}', agent: '{agent}', env: 'staging' },
      modelByKind: {},
      logResponseCost: false,
    }
    const result = await applyRequestRouting(request, routing, {
      providerId: 'litellm',
      providerName: 'Gateway',
      agent: 'build',
    })
    expect(result).not.toBe(request)
    expect(result.headers.get('authorization')).toBe('Bearer key')
    expect(result.headers.get('x-litellm-tags')).toBe('existing,shared,litellm')
    expect(JSON.parse(result.headers.get('x-litellm-spend-logs-metadata')!)).toEqual({
      env: 'staging',
      keep: true,
      team: 'Gateway',
      agent: 'build',
    })
    expect(await result.json()).toEqual({ model: 'gpt-5', stream: true })
  })

  it('replaces invalid existing metadata rather than dropping the new values', async () => {
    const request = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-litellm-spend-logs-metadata': 'not-json',
      },
      body: JSON.stringify({ model: 'gpt-5' }),
    })
    const result = await applyRequestRouting(
      request,
      { tags: [], metadata: { team: 'core' }, modelByKind: {}, logResponseCost: false },
      {},
    )
    expect(JSON.parse(result.headers.get('x-litellm-spend-logs-metadata')!)).toEqual({
      team: 'core',
    })
  })

  it('strips plugin-only settings and rewrites the model by request kind', async () => {
    const request = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5',
        stream: true,
        routingTags: ['x'],
        modelByKind: { title: 'cheap' },
        requestMetadata: { team: 'a' },
        logResponseCost: true,
      }),
    })
    const result = await applyRequestRouting(
      request,
      {
        tags: [],
        metadata: {},
        modelByKind: { title: 'cheap-model' },
        logResponseCost: false,
      },
      { kind: 'title' },
      ['routingTags', 'modelByKind', 'requestMetadata', 'logResponseCost'],
    )
    expect(await result.json()).toEqual({ model: 'cheap-model', stream: true })
    expect(result.headers.get('content-length')).toBeNull()
  })

  it('leaves the model alone when the request kind has no alias', async () => {
    const request = new Request('http://proxy/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5', input: [] }),
    })
    const result = await applyRequestRouting(
      request,
      { tags: [], metadata: {}, modelByKind: { title: 'cheap' }, logResponseCost: false },
      { kind: 'primary' },
      [],
    )
    expect(result).toBe(request)
    expect(await result.json()).toEqual({ model: 'gpt-5', input: [] })
  })

  it('returns the original request when nothing needs changing', async () => {
    const request = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5' }),
    })
    const result = await applyRequestRouting(
      request,
      { tags: [], metadata: {}, modelByKind: {}, logResponseCost: false },
      {},
    )
    expect(result).toBe(request)
  })

  it('skips body rewriting for non-JSON media types and malformed bodies', async () => {
    const textRequest = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'literal',
    })
    const textResult = await applyRequestRouting(
      textRequest,
      { tags: ['litellm'], metadata: {}, modelByKind: { primary: 'cheap' }, logResponseCost: false },
      { kind: 'primary' },
      ['routingTags'],
    )
    expect(textResult.headers.get('x-litellm-tags')).toBe('litellm')
    expect(await textResult.text()).toBe('literal')

    const malformed = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    const malformedResult = await applyRequestRouting(
      malformed,
      { tags: ['litellm'], metadata: {}, modelByKind: {}, logResponseCost: false },
      {},
      ['routingTags'],
    )
    expect(malformedResult.headers.get('x-litellm-tags')).toBe('litellm')
    expect(await malformedResult.text()).toBe('{not-json')
  })

  it('keeps unicode routing values header-safe and losslessly decodable', async () => {
    const request = new Request('http://proxy/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5' }),
    })
    const result = await applyRequestRouting(
      request,
      {
        tags: ['team-{provider_name}', 'emoji-😀'],
        metadata: { team: '{provider_name}', label: 'café ☕' },
        modelByKind: {},
        logResponseCost: false,
      },
      { providerName: '团队' },
    )
    const tags = result.headers.get('x-litellm-tags')!
    expect(tags).toMatch(/^[\x20-\x7e]+$/)
    expect(tags.split(',').map(decodeURIComponent)).toEqual(['team-团队', 'emoji-😀'])
    const metadata = result.headers.get('x-litellm-spend-logs-metadata')!
    expect(metadata).toMatch(/^[\x20-\x7e]+$/)
    expect(JSON.parse(metadata)).toEqual({ team: '团队', label: 'café ☕' })
  })
})
