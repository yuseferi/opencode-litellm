import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Shape of an `api`-type entry in OpenCode's own credential store. OpenCode
 * also stores `oauth` (a LiteLLM sign-in, see `getOpenCodeStoredSso`) and
 * `wellknown` entries there.
 */
interface OpenCodeApiAuthEntry {
  type: 'api'
  key: string
  metadata?: Record<string, string>
}

type OpenCodeAuthEntry = OpenCodeApiAuthEntry | { type: string; [key: string]: unknown }
type OpenCodeAuthFile = Record<string, OpenCodeAuthEntry>

/**
 * OpenCode stores credentials added via the `/connect` command (or
 * `opencode auth login`) in this file, keyed by provider id. The location
 * is fixed and identical across macOS, Linux, and Windows — see
 * https://opencode.ai/docs/troubleshooting/#storage.
 */
function resolveAuthPath(): string {
  return join(homedir(), '.local', 'share', 'opencode', 'auth.json')
}

// Read once per process. The `config` hook can fire multiple times per
// run (see plugin/index.ts), and re-reading a credentials file from disk
// on every invocation is both wasteful and unnecessary — a `/connect` run
// mid-session wouldn't be picked up by the already-running plugin anyway
// (model discovery itself is cached per baseURL for the same reason).
let cachedAuthFile: Promise<OpenCodeAuthFile | null> | null = null
// Synchronous snapshot for the plugin's provider transform, which cannot await
// disk/connection reads while OpenCode rebuilds the registry.
let cachedSyncAuthFile: OpenCodeAuthFile | null | undefined

function parseAuthFile(raw: string): OpenCodeAuthFile | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as OpenCodeAuthFile
    }
  } catch {
    // Not valid JSON — treat as missing.
  }
  return null
}

function readOpenCodeAuthFileSync(): OpenCodeAuthFile | null {
  if (cachedSyncAuthFile !== undefined) return cachedSyncAuthFile
  try {
    cachedSyncAuthFile = parseAuthFile(readFileSync(resolveAuthPath(), 'utf-8'))
  } catch {
    // Missing/unreadable — treat as "no stored credentials".
    cachedSyncAuthFile = null
  }
  return cachedSyncAuthFile
}

async function readOpenCodeAuthFile(): Promise<OpenCodeAuthFile | null> {
  try {
    return parseAuthFile(await readFile(resolveAuthPath(), 'utf-8'))
  } catch {
    // File doesn't exist, isn't readable, or isn't valid JSON — treat
    // as "no stored credentials" rather than failing plugin startup.
  }
  return null
}

async function loadOpenCodeAuthFile(): Promise<OpenCodeAuthFile | null> {
  cachedAuthFile ??= readOpenCodeAuthFile()
  return cachedAuthFile
}

/**
 * Look up the API key OpenCode itself stored for a given provider id via
 * the `/connect` command. This is entirely separate from this plugin's
 * own `options.apiKey` / `LITELLM_API_KEY` / `LITELLM_MASTER_KEY`
 * configuration: for a custom provider like this one, OpenCode does not
 * inject stored credentials automatically, so the plugin reads the file
 * directly and applies the key to its own health-check / `/v1/models`
 * discovery fetches and to the completion-time provider `options` (see
 * plugin/index.ts) as a fallback credential source.
 *
 * Returns `undefined` if the file is missing/unreadable, or has no
 * `type: "api"` entry for `providerId`.
 */
export async function getOpenCodeStoredApiKey(providerId: string): Promise<string | undefined> {
  const auth = await loadOpenCodeAuthFile()
  return storedApiKeyFrom(auth, providerId)
}

/**
 * Synchronous counterpart used by OpenCode 2's provider transform, which runs
 * while the registry is being rebuilt and cannot await. Same lookup rules.
 */
export function getOpenCodeStoredApiKeySync(providerId: string): string | undefined {
  return storedApiKeyFrom(readOpenCodeAuthFileSync(), providerId)
}

function storedApiKeyFrom(
  auth: OpenCodeAuthFile | null,
  providerId: string,
): string | undefined {
  const entry = auth?.[providerId]
  if (entry && entry.type === 'api' && typeof (entry as OpenCodeApiAuthEntry).key === 'string') {
    const key = (entry as OpenCodeApiAuthEntry).key
    if (key.length > 0) return key
  }
  return undefined
}

/**
 * Force the next read to hit disk again (used by tests and connection
 * changes that happen within one process).
 */
export function resetOpenCodeAuthCache(): void {
  cachedAuthFile = null
  cachedSyncAuthFile = undefined
}
