// OpenCode TUI part: adds a visible status dialog command and a refresh
// command that triggers the server-side /litellm-refresh. Kept dependency-free
// (no OpenTUI/Solid imports) so it loads without the GUI runtime.

import { normalizeBaseURL, readDiscoveryEndpoints, readRequestTimeoutMs } from './utils/litellm-api'
import {
  fetchKeyUsage,
  formatStatusReport,
  probeLiteLLMHealth,
  readBudgetWarningPercent,
  type ProviderStatusSummary,
} from './utils/litellm-status'
import { LiteLLMRpc, type LiteLLMRpcClient } from './rpc'

interface TuiProviderInfo {
  readonly id: string
  readonly name: string
  readonly settings?: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly integrationID?: string
}

interface TuiModelInfo {
  readonly id?: string
  readonly modelID?: string
  readonly providerID: string
}

interface TuiLocation {
  readonly directory?: string
}

interface TuiContext {
  readonly options?: Readonly<Record<string, unknown>>
  readonly location?: TuiLocation
  readonly client: {
    readonly session: {
      readonly command: (input: {
        readonly sessionID: string
        readonly name: string
        readonly text: string
      }) => Promise<void>
    }
    readonly rpc?: (definition: typeof LiteLLMRpc) => LiteLLMRpcClient
  }
  readonly data: {
    readonly location: {
      default(): TuiLocation
      readonly provider: {
        list(location?: TuiLocation): readonly TuiProviderInfo[] | undefined
        sync(location?: TuiLocation): Promise<void>
      }
      readonly model: {
        list(location?: TuiLocation): readonly TuiModelInfo[] | undefined
        sync(location?: TuiLocation): Promise<void>
      }
    }
  }
  readonly ui: {
    readonly toast: {
      show(options: {
        readonly title?: string
        readonly message: string
        readonly variant?: 'info' | 'success' | 'warning' | 'error'
      }): void
    }
    readonly dialog: {
      alert(options: { readonly title: string; readonly message: string }): Promise<void>
    }
    readonly router: {
      current(): { readonly type: string; readonly sessionID?: string }
    }
  }
  readonly keymap: {
    layer(factory: () => {
      readonly mode?: string
      readonly priority?: number
      readonly commands: ReadonlyArray<{
        readonly id: string
        readonly title?: string
        readonly description?: string
        readonly group?: string
        readonly palette?: boolean
        readonly slash?: { readonly name: string; readonly aliases?: readonly string[] }
        readonly enabled?: boolean | (() => boolean)
        readonly run: (input?: string) => void | false | Promise<void>
      }>
    }): void
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function isLiteLLMProviderInfo(provider: TuiProviderInfo): boolean {
  const id = provider.id
  if (id === 'litellm' || id.startsWith('litellm-') || id.startsWith('litellm_')) return true
  const settings = provider.settings ?? {}
  return (
    settings.litellm === true ||
    settings.litellmCompatible === true ||
    settings['litellm-compatible'] === true ||
    settings.litellm_compatible === true
  )
}

function readHeaders(...values: unknown[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    for (const [key, header] of Object.entries(value as Record<string, unknown>)) {
      if (typeof header === 'string') out[key] = header
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

async function collectStatus(context: TuiContext): Promise<string> {
  const location = context.location ?? context.data.location.default()
  await Promise.allSettled([
    context.data.location.provider.sync(location),
    context.data.location.model.sync(location),
  ])
  const options = context.options ?? {}
  const providers = context.data.location.provider.list(location) ?? []
  const models = context.data.location.model.list(location) ?? []
  const targets = providers.filter(isLiteLLMProviderInfo)
  if (targets.length === 0 && readString(options.baseURL)) {
    targets.push({
      id: readString(options.providerID) ?? 'litellm',
      name: 'LiteLLM (proxy)',
      settings: { ...options },
    })
  }

  const statuses: ProviderStatusSummary[] = await Promise.all(
    targets.map(async (provider): Promise<ProviderStatusSummary> => {
      const settings = provider.settings ?? {}
      const rawBaseURL = readString(settings.baseURL) ?? readString(options.baseURL)
      const configured = rawBaseURL ? normalizeBaseURL(rawBaseURL) : undefined
      const connectionManaged =
        typeof provider.integrationID === 'string' && provider.integrationID.length > 0
      const apiKey =
        readString(settings.apiKey) ??
        readString(options.apiKey) ??
        (connectionManaged
          ? undefined
          : (process.env.LITELLM_API_KEY ?? process.env.LITELLM_MASTER_KEY))
      const customHeaders = readHeaders(settings.customHeaders, provider.headers)
      const endpoints = readDiscoveryEndpoints(settings)
      const timeoutMs = Math.min(readRequestTimeoutMs(settings), 5000)
      const providerModels = models.filter((model) => model.providerID === provider.id)
      const [health, usageResult] = await Promise.all([
        configured
          ? probeLiteLLMHealth(configured, apiKey, customHeaders, endpoints, timeoutMs)
          : Promise.resolve(undefined),
        configured && apiKey
          ? fetchKeyUsage(configured, apiKey, customHeaders, timeoutMs)
          : Promise.resolve(undefined),
      ])
      return {
        id: provider.id,
        name: provider.name || provider.id,
        baseURL: configured ?? 'not configured',
        modelCount: providerModels.length,
        modelIds: providerModels
          .map((model) => model.id ?? model.modelID)
          .filter((id): id is string => typeof id === 'string'),
        fallbackSource: false,
        health,
        usage: usageResult?.usage,
        usageError: usageResult && !usageResult.usage ? usageResult.error : undefined,
        usageStatus: usageResult?.status,
        budgetWarningPercent: readBudgetWarningPercent(settings),
      }
    }),
  )
  return formatStatusReport(statuses)
}

async function showStatus(context: TuiContext): Promise<void> {
  try {
    // Prefer the server report: it resolves connection-managed credentials,
    // keeps the same cache identity, and includes in-process telemetry stats.
    if (typeof context.client.rpc === 'function') {
      try {
        const rpc = context.client.rpc(LiteLLMRpc)
        const { report } = await rpc.status({})
        await context.ui.dialog.alert({ title: 'LiteLLM status', message: report })
        return
      } catch {
        // Older host or server plugin without RPC: fall back to local probes.
      }
    }
    const report = await collectStatus(context)
    await context.ui.dialog.alert({ title: 'LiteLLM status', message: report })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    context.ui.toast.show({
      title: 'LiteLLM',
      message: `Status failed: ${message}`,
      variant: 'error',
    })
  }
}

async function refreshModels(context: TuiContext): Promise<void> {
  if (typeof context.client.rpc === 'function') {
    try {
      const rpc = context.client.rpc(LiteLLMRpc)
      const { text } = await rpc.refresh({})
      context.ui.toast.show({
        title: 'LiteLLM',
        message: text,
        variant: /failed|skipped/i.test(text) ? 'warning' : 'success',
      })
      return
    } catch {
      // Fall back to the server command path below.
    }
  }
  const route = context.ui.router.current()
  const sessionID = route.type === 'session' ? route.sessionID : undefined
  if (!sessionID) {
    context.ui.toast.show({
      title: 'LiteLLM',
      message: 'Open a session first to refresh LiteLLM models.',
      variant: 'warning',
    })
    return
  }
  try {
    await context.client.session.command({
      sessionID,
      name: 'litellm-refresh',
      text: '',
    })
    context.ui.toast.show({
      title: 'LiteLLM',
      message: 'Refresh requested; results appear in the session.',
      variant: 'info',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    context.ui.toast.show({
      title: 'LiteLLM',
      message: `Refresh failed: ${message}`,
      variant: 'error',
    })
  }
}

export const tuiPlugin = {
  id: 'opencode-litellm.tui',
  setup(context: TuiContext): void {
    context.keymap.layer(() => ({
      mode: 'global',
      priority: 20,
      commands: [
        {
          id: 'opencode-litellm.status-panel',
          title: 'LiteLLM: Show status',
          description: 'Show LiteLLM proxy health, model counts and spend/budget',
          group: 'LiteLLM',
          palette: true,
          slash: { name: 'litellm-panel', aliases: ['litellm-status-panel'] },
          enabled: () => true,
          run: () => showStatus(context),
        },
        {
          id: 'opencode-litellm.refresh',
          title: 'LiteLLM: Refresh models',
          description: 'Ask the LiteLLM server plugin to refresh models now',
          group: 'LiteLLM',
          palette: true,
          enabled: () => true,
          run: () => refreshModels(context),
        },
      ],
    }))
  },
}

export default tuiPlugin
