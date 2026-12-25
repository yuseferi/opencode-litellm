import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import tuiPlugin from '../src/tui'

type Command = {
  id: string
  title?: string
  slash?: { name: string }
  run: (input?: string) => unknown
}

function makeContext(overrides: Record<string, unknown> = {}) {
  const location = { directory: '/tmp/project' }
  const alert = vi.fn(async () => {})
  const toastShow = vi.fn()
  const sessionCommand = vi.fn(async () => {})
  let factory: (() => { commands: Command[] }) | undefined
  const context = {
    options: {},
    location,
    client: { session: { command: sessionCommand } },
    data: {
      location: {
        default: () => location,
        provider: {
          list: () => [
            {
              id: 'litellm',
              name: 'LiteLLM',
              headers: { 'x-gateway': 'provider' },
              settings: {
                baseURL: 'http://127.0.0.1:44555/v1',
                apiKey: 'example-key',
                customHeaders: { 'x-gateway': 'legacy' },
              },
            },
            { id: 'anthropic', name: 'Anthropic', settings: {} },
          ],
          sync: vi.fn(async () => {}),
        },
        model: {
          list: () => [
            { id: 'gpt-5', providerID: 'litellm' },
            { id: 'claude', providerID: 'litellm' },
            { id: 'other', providerID: 'anthropic' },
          ],
          sync: vi.fn(async () => {}),
        },
      },
    },
    ui: {
      dialog: { alert },
      toast: { show: toastShow },
      router: { current: () => ({ type: 'session', sessionID: 'ses_1' }) },
    },
    keymap: {
      layer: vi.fn((callback: () => { commands: Command[] }) => {
        factory = callback
      }),
    },
    ...overrides,
  }
  return {
    context: context as never,
    alert,
    toastShow,
    sessionCommand,
    commands: () => factory!().commands,
  }
}

describe('OpenCode TUI plugin', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    delete process.env.LITELLM_API_KEY
    delete process.env.LITELLM_MASTER_KEY
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('registers a visible status panel command and a refresh command', () => {
    const { context, commands } = makeContext()
    tuiPlugin.setup(context)

    const list = commands()
    expect(list.map((command) => command.id)).toEqual([
      'opencode-litellm.status-panel',
      'opencode-litellm.refresh',
    ])
    expect(list[0].slash?.name).toBe('litellm-panel')
  })

  it('shows provider health, model count and usage in a dialog', async () => {
    const requests: string[] = []
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      requests.push(url)
      if (url.endsWith('/health/readiness')) {
        expect(new Headers(init?.headers).get('x-gateway')).toBe('provider')
        return new Response(
          JSON.stringify({ status: 'healthy', db: 'connected', version: '1.42.0' }),
          { status: 200 },
        )
      }
      if (url.endsWith('/key/info')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer example-key')
        return new Response(
          JSON.stringify({ info: { spend: 1.25, max_budget: 10, key_alias: 'ci' } }),
          { status: 200 },
        )
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const { context, alert, commands } = makeContext()
    tuiPlugin.setup(context)
    const status = commands().find((command) => command.id === 'opencode-litellm.status-panel')!
    await status.run()

    expect(requests.some((url) => url.endsWith('/health/readiness'))).toBe(true)
    expect(requests.some((url) => url.endsWith('/key/info'))).toBe(true)
    expect(alert).toHaveBeenCalledOnce()
    const [options] = alert.mock.calls[0] as unknown as [{ title: string; message: string }]
    expect(options.title).toBe('LiteLLM status')
    expect(options.message).toContain('LiteLLM status:')
    expect(options.message).toContain('healthy (HTTP 200, db=connected, version=1.42.0')
    expect(options.message).toContain('models: 2;')
    expect(options.message).toContain(
      'usage: spend $1.25 / budget $10 (12.5% used, $8.75 remaining); key=ci',
    )
    expect(options.message).not.toContain('anthropic')
  })

  it('triggers the server refresh command for the current session', async () => {
    const { context, sessionCommand, toastShow, commands } = makeContext()
    tuiPlugin.setup(context)
    const refresh = commands().find((command) => command.id === 'opencode-litellm.refresh')!
    await refresh.run()

    expect(sessionCommand).toHaveBeenCalledWith({
      sessionID: 'ses_1',
      name: 'litellm-refresh',
      text: '',
    })
    expect(toastShow).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('Refresh requested') }),
    )
  })

  it('asks for an open session before refreshing', async () => {
    const { context, sessionCommand, toastShow, commands } = makeContext({
      ui: {
        dialog: { alert: vi.fn(async () => {}) },
        toast: { show: vi.fn() },
        router: { current: () => ({ type: 'home' }) },
      },
    })
    const localToast = (context as unknown as { ui: { toast: { show: unknown } } }).ui.toast
      .show as ReturnType<typeof vi.fn>
    tuiPlugin.setup(context)
    const refresh = commands().find((command) => command.id === 'opencode-litellm.refresh')!
    await refresh.run()

    expect(sessionCommand).not.toHaveBeenCalled()
    expect(localToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'warning' }))
    expect(toastShow).not.toHaveBeenCalled()
  })

  it('prefers the server RPC report and refresh outcome when available', async () => {
    const { context, alert, toastShow, commands } = makeContext()
    const rpcClient = {
      status: vi.fn(async () => ({ report: 'SERVER STATUS REPORT' })),
      refresh: vi.fn(async () => ({ text: 'Manual refresh: litellm=updated.' })),
    }
    ;(context as unknown as { client: { rpc?: unknown } }).client.rpc = vi.fn(() => rpcClient)
    tuiPlugin.setup(context)

    const status = commands().find((command) => command.id === 'opencode-litellm.status-panel')!
    await status.run()
    expect(rpcClient.status).toHaveBeenCalledWith({})
    expect(alert).toHaveBeenCalledWith({
      title: 'LiteLLM status',
      message: 'SERVER STATUS REPORT',
    })

    const refresh = commands().find((command) => command.id === 'opencode-litellm.refresh')!
    await refresh.run()
    expect(rpcClient.refresh).toHaveBeenCalledWith({})
    expect(toastShow).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Manual refresh: litellm=updated.', variant: 'success' }),
    )
  })
})
