// Outbound LiteLLM routing: request tags, spend-log metadata, and per-kind
// model aliasing. All helpers are pure so the request hook can stay thin.

export const REQUEST_KINDS = ['primary', 'compaction', 'title', 'generate'] as const

export type SessionRequestKind = (typeof REQUEST_KINDS)[number]

export interface RoutingContext {
  providerId?: string
  providerName?: string
  modelId?: string
  agent?: string
  sessionId?: string
  kind?: string
}

export interface RequestRoutingConfig {
  /** Tag templates sent through `x-litellm-tags`. */
  tags: string[]
  /** Metadata templates sent as JSON through `x-litellm-spend-logs-metadata`. */
  metadata: Record<string, string>
  /** LiteLLM model alias to request for auxiliary/primary request kinds. */
  modelByKind: Partial<Record<SessionRequestKind, string>>
  /** Log LiteLLM's per-response cost header. */
  logResponseCost: boolean
}

const EMPTY_ROUTING: RequestRoutingConfig = {
  tags: [],
  metadata: {},
  modelByKind: {},
  logResponseCost: false,
}

const PLACEHOLDER = /\{(provider_id|provider_name|provider|model|agent|session_id|kind)\}/g

/** Substitute routing placeholders in a tag or metadata value. */
export function renderRoutingTemplate(template: string, context: RoutingContext): string {
  return template.replace(PLACEHOLDER, (_match, key: string) => {
    switch (key) {
      case 'provider_id':
      case 'provider':
        return context.providerId ?? ''
      case 'provider_name':
        return context.providerName ?? context.providerId ?? ''
      case 'model':
        return context.modelId ?? ''
      case 'agent':
        return context.agent ?? ''
      case 'session_id':
        return context.sessionId ?? ''
      case 'kind':
        return context.kind ?? ''
      default:
        return ''
    }
  })
}

/**
 * Read routing tags. Accepts an array of strings or a comma-separated string,
 * matching the `x-litellm-tags` header grammar.
 */
export function readRoutingTags(raw: unknown): string[] {
  const values: string[] = []
  if (typeof raw === 'string') {
    values.push(...raw.split(','))
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') values.push(item)
    }
  }
  const out: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

/** Read custom spend-log metadata; scalar values are stringified. */
export function readRequestMetadata(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim()
    if (!trimmedKey) continue
    if (typeof value === 'string') out[trimmedKey] = value
    else if (typeof value === 'number' || typeof value === 'boolean') {
      out[trimmedKey] = String(value)
    }
  }
  return out
}

/** Read per-kind model aliases (`primary`, `compaction`, `title`, `generate`). */
export function readModelByKind(raw: unknown): Partial<Record<SessionRequestKind, string>> {
  const out: Partial<Record<SessionRequestKind, string>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const record = raw as Record<string, unknown>
  for (const kind of REQUEST_KINDS) {
    const value = record[kind]
    if (typeof value === 'string' && value.trim()) out[kind] = value.trim()
  }
  return out
}

/** Parse the plugin-only routing settings from merged provider/plugin options. */
export function parseRequestRouting(options: Record<string, unknown>): RequestRoutingConfig {
  const tags = readRoutingTags(options.routingTags)
  const metadata = readRequestMetadata(options.requestMetadata)
  const modelByKind = readModelByKind(options.modelByKind)
  const logResponseCost = options.logResponseCost === true
  if (
    tags.length === 0 &&
    Object.keys(metadata).length === 0 &&
    Object.keys(modelByKind).length === 0 &&
    !logResponseCost
  ) {
    return EMPTY_ROUTING
  }
  return { tags, metadata, modelByKind, logResponseCost }
}

function parseExistingMetadata(value: string | null): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * HTTP header values are ByteStrings; JSON.stringify leaves non-ASCII
 * characters intact, so escape them while keeping the JSON decodable back to
 * the original values.
 */
function escapeNonAsciiJson(value: string): string {
  return value.replace(/[\u007f-\uffff]/g, (char) => {
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

/** Tags are comma-delimited ASCII header tokens; percent-encode each value. */
function encodeHeaderTag(tag: string): string {
  return encodeURIComponent(tag)
}

/**
 * Apply routing tags, metadata and per-kind model aliasing to a request, and
 * remove any plugin-only settings that leaked into its JSON body.
 */
export async function applyRequestRouting(
  request: Request,
  routing: RequestRoutingConfig,
  context: RoutingContext,
  stripKeys: readonly string[] = [],
): Promise<Request> {
  const headers = new Headers(request.headers)
  let headersChanged = false

  if (routing.tags.length > 0) {
    const existing =
      headers
        .get('x-litellm-tags')
        ?.split(',')
        .map((tag) => tag.trim())
        .filter(Boolean) ?? []
    const merged = [...existing]
    for (const template of routing.tags) {
      const tag = renderRoutingTemplate(template, context).trim()
      if (!tag) continue
      const encoded = encodeHeaderTag(tag)
      if (encoded && !merged.includes(encoded)) merged.push(encoded)
    }
    if (merged.length > 0) {
      const value = merged.join(',')
      if (headers.get('x-litellm-tags') !== value) {
        headers.set('x-litellm-tags', value)
        headersChanged = true
      }
    }
  }

  if (Object.keys(routing.metadata).length > 0) {
    const metadata = parseExistingMetadata(headers.get('x-litellm-spend-logs-metadata'))
    for (const [key, template] of Object.entries(routing.metadata)) {
      metadata[key] = renderRoutingTemplate(template, context)
    }
    const value = escapeNonAsciiJson(JSON.stringify(metadata))
    if (headers.get('x-litellm-spend-logs-metadata') !== value) {
      headers.set('x-litellm-spend-logs-metadata', value)
      headersChanged = true
    }
  }

  const targetModel =
    context.kind && Object.hasOwn(routing.modelByKind, context.kind)
      ? routing.modelByKind[context.kind as SessionRequestKind]
      : undefined

  const mediaType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const isJson = Boolean(
    request.body && mediaType && (mediaType === 'application/json' || mediaType.endsWith('+json')),
  )

  let bodyChanged = false
  if (isJson && (stripKeys.length > 0 || targetModel !== undefined)) {
    let body: unknown
    try {
      body = JSON.parse(await request.clone().text())
    } catch {
      return headersChanged ? new Request(request, { headers }) : request
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const record = body as Record<string, unknown>
      const leaked = stripKeys.filter((key) => Object.hasOwn(record, key))
      for (const key of leaked) {
        delete record[key]
        bodyChanged = true
      }
      if (targetModel !== undefined && typeof record.model === 'string') {
        if (record.model !== targetModel) {
          record.model = targetModel
          bodyChanged = true
        }
      }
      if (bodyChanged) {
        headers.delete('content-length')
        return new Request(request, { headers, body: JSON.stringify(record) })
      }
    }
  }

  return headersChanged ? new Request(request, { headers }) : request
}
