import { createHash } from 'node:crypto'

export const MOBILE_RELAY_MAX_REQUEST_BYTES = 16 * 1024 * 1024
export const MOBILE_RELAY_MAX_TUNNEL_MESSAGE_BYTES = 2 * 1024 * 1024

export function officialRelaySessionForToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url')
}

export function officialRelayTokenMatchesSession(sessionId: string, token: unknown): boolean {
  return typeof token === 'string' && token.length >= 32 && token.length <= 256 && officialRelaySessionForToken(token) === sessionId
}

export type RelayHeaderValue = string | string[]
export type RelayHeaders = Record<string, RelayHeaderValue>

export interface HttpRequestMessage {
  type: 'http-request'
  id: string
  method: string
  path: string
  headers: RelayHeaders
}

export interface HttpResponseMessage {
  type: 'http-response'
  id: string
  status: number
  headers: RelayHeaders
}

export interface HttpChunkMessage {
  type: 'http-request-chunk' | 'http-response-chunk'
  id: string
  data: string
}

export interface HttpEndMessage {
  type: 'http-request-end' | 'http-response-end'
  id: string
}

export interface HttpAbortMessage {
  type: 'http-abort'
  id: string
}

export interface HttpErrorMessage {
  type: 'http-error'
  id: string
  status?: number
  message?: string
}

export interface WsOpenMessage {
  type: 'ws-open'
  id: string
  path: string
  headers: RelayHeaders
}

export interface WsOpenResultMessage {
  type: 'ws-open-ok' | 'ws-open-error'
  id: string
  status?: number
  message?: string
}

export interface WsFrameMessage {
  type: 'ws-frame'
  id: string
  data: string
  binary: boolean
}

export interface WsCloseMessage {
  type: 'ws-close'
  id: string
  code?: number
  reason?: string
}

export type RelayToDesktopMessage =
  | HttpRequestMessage
  | (HttpChunkMessage & { type: 'http-request-chunk' })
  | (HttpEndMessage & { type: 'http-request-end' })
  | HttpAbortMessage
  | WsOpenMessage
  | WsFrameMessage
  | WsCloseMessage

export type DesktopToRelayMessage =
  | HttpResponseMessage
  | (HttpChunkMessage & { type: 'http-response-chunk' })
  | (HttpEndMessage & { type: 'http-response-end' })
  | HttpErrorMessage
  | WsOpenResultMessage
  | WsFrameMessage
  | WsCloseMessage

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

const WEBSOCKET_HANDSHAKE_HEADERS = new Set([
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'sec-websocket-accept'
])

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function safeHeaderValue(value: unknown): string | null {
  if (typeof value === 'string') return /[\r\n]/.test(value) ? null : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

export interface FilterHeaderOptions {
  stripHost?: boolean
  stripLength?: boolean
  stripWebSocket?: boolean
}

export function filterRelayHeaders(
  raw: Record<string, unknown> | null | undefined,
  options: FilterHeaderOptions = {}
): RelayHeaders {
  const out: RelayHeaders = {}
  if (!raw) return out
  for (const [rawName, rawValue] of Object.entries(raw)) {
    if (rawValue === undefined) continue
    const name = rawName.toLowerCase()
    if (!HEADER_NAME_RE.test(name)) continue
    if (HOP_BY_HOP.has(name)) continue
    if (options.stripHost && name === 'host') continue
    if (options.stripLength && name === 'content-length') continue
    if (options.stripWebSocket && WEBSOCKET_HANDSHAKE_HEADERS.has(name)) continue
    if (Array.isArray(rawValue)) {
      const values = rawValue.map(safeHeaderValue).filter((value): value is string => value !== null)
      if (values.length > 0) out[name] = values
    } else {
      const value = safeHeaderValue(rawValue)
      if (value !== null) out[name] = value
    }
  }
  return out
}

export function relayMessageId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null
}

export function relayPathAllowed(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/api/mobile/v1/')) return false
  if (/[\u0000-\u001F\u007F#]/.test(path)) return false
  return !path.split('/').includes('..')
}

