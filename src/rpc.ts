// Shared RPC contract so the TUI part can ask the server part for the
// authoritative status report (including connection-managed credentials and
// in-process telemetry stats) and trigger a refresh.

import { Rpc } from '@opencode/plugin'

export const LiteLLMRpc = Rpc.define({
  id: 'opencode-litellm',
  methods: {
    status: {
      input: {
        type: 'object',
        properties: {
          provider: { type: 'string' },
          includeHealth: { type: 'boolean' },
          includeUsage: { type: 'boolean' },
          includeModelHealth: { type: 'boolean' },
          includeSpend: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
    },
    refresh: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export type LiteLLMRpcClient = {
  readonly status: (input: {
    provider?: string
    includeHealth?: boolean
    includeUsage?: boolean
    includeModelHealth?: boolean
    includeSpend?: boolean
  }) => Promise<{ report: string }>
  readonly refresh: (input?: Record<string, never>) => Promise<{ text: string }>
}

export default LiteLLMRpc
