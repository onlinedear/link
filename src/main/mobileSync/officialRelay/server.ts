import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  LINK_MOBILE_RELAY_TUNNEL_PATH,
  isValidOfficialMobileRelaySession
} from '../../../shared/mobileRelay'
import {
  MOBILE_RELAY_MAX_REQUEST_BYTES,
  MOBILE_RELAY_MAX_TUNNEL_MESSAGE_BYTES,
  filterRelayHeaders,
  relayMessageId,
  relayPathAllowed,
  officialRelayTokenMatchesSession,
  type RelayToDesktopMessage,
  type RelayHeaders
} from './protocol'

export interface OfficialMobileRelayServerOptions {
  host?: string
  port?: number
  maxRequestBytes?: number
}

interface PendingHttp {
  session: TunnelSession
  res: ServerResponse
  headersSent: boolean
  closed: boolean
}

interface PhoneSocket {
  id: string
  session: TunnelSession
  phone: WebSocket
  open: boolean
  closed: boolean
  timer: ReturnType<typeof setTimeout> | null
  queue: Array<{ type: 'ws-frame'; id: string; data: string; binary: boolean }>
}

interface TunnelSession {
  sessionId: string
  ws: WebSocket
  alive: boolean
  heartbeat: ReturnType<typeof setInterval> | null
  pendingHttp: Map<string, PendingHttp>
  phoneSockets: Map<string, PhoneSocket>
}

const PHONE_WS_PATH = /^\/m\/([^/]+)(\/api\/mobile\/v1\/ws)$/
const PHONE_HTTP_PATH = /^\/m\/([^/]+)(\/api\/mobile\/v1\/.*)$/
const WS_ACCEPT_KEY = /^[+/0-9A-Za-z]{22}==$/
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

export class OfficialMobileRelayServer {
  private readonly requestedHost: string
  private readonly requestedPort: number
  private readonly maxRequestBytes: number
  private http: HttpServer | null = null
  private tunnelWss: WebSocketServer | null = null
  private phoneWss: WebSocketServer | null = null
  private portValue: number | null = null
  private readonly sessions = new Map<string, TunnelSession>()

  constructor(options: OfficialMobileRelayServerOptions = {}) {
    this.requestedHost = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.maxRequestBytes = Math.max(1, Math.min(options.maxRequestBytes ?? MOBILE_RELAY_MAX_REQUEST_BYTES, MOBILE_RELAY_MAX_REQUEST_BYTES))
  }

  get port(): number | null {
    return this.portValue
  }

  async start(): Promise<void> {
    if (this.http) return
    this.tunnelWss = new WebSocketServer({
      noServer: true,
      maxPayload: MOBILE_RELAY_MAX_TUNNEL_MESSAGE_BYTES,
      perMessageDeflate: false
    })
    this.phoneWss = new WebSocketServer({
      noServer: true,
      maxPayload: 64 * 1024,
      perMessageDeflate: false
    })
    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
    this.http = server
    this.portValue = await listen(server, this.requestedPort, this.requestedHost)
  }

  async stop(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      this.tunnelsDrop(session, 'Relay server stopped', 503)
    }
    this.sessions.clear()
    const tunnelWss = this.tunnelWss
    const phoneWss = this.phoneWss
    const http = this.http
    this.tunnelWss = null
    this.phoneWss = null
    this.http = null
    this.portValue = null
    for (const wss of [tunnelWss, phoneWss]) {
      if (!wss) continue
      for (const client of wss.clients) terminateQuietly(client)
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        ;(http as HttpServer & { closeAllConnections?: () => void }).closeAllConnections?.()
      })
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://relay.local')
    } catch {
      sendJson(res, 400, { ok: false, message: 'Invalid request' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true })
      return
    }
    const match = PHONE_HTTP_PATH.exec(url.pathname)
    const sessionId = match?.[1]
    if (!match || !sessionId || !isValidOfficialMobileRelaySession(sessionId)) {
      sendJson(res, 404, { ok: false, message: 'Not found' })
      return
    }
    const pathWithQuery = url.search ? `${match[2]}${url.search}` : match[2]!
    if (!relayPathAllowed(pathWithQuery)) {
      sendJson(res, 404, { ok: false, message: 'Not found' })
      return
    }
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? '')) {
      sendJson(res, 405, { ok: false, message: 'Method not allowed' })
      return
    }
    const session = this.sessions.get(sessionId)
    if (!session) {
      sendJson(res, 503, { ok: false, message: 'Desktop is offline' })
      return
    }
    const id = randomUUID()
    const pending: PendingHttp = { session, res, headersSent: false, closed: false }
    session.pendingHttp.set(id, pending)
    res.on('close', () => {
      if (pending.closed || res.writableEnded) return
      pending.closed = true
      session.pendingHttp.delete(id)
      this.send(session, { type: 'http-abort', id })
    })
    const requestHeaders = filterRelayHeaders(req.headers, { stripHost: true, stripLength: true })
    if (!this.send(session, {
      type: 'http-request',
      id,
      method: req.method ?? 'GET',
      path: pathWithQuery,
      headers: requestHeaders
    })) {
      pending.closed = true
      session.pendingHttp.delete(id)
      sendJson(res, 502, { ok: false, message: 'Desktop relay is unavailable' })
      return
    }
    let total = 0
    req.on('data', (chunk: Buffer) => {
      if (pending.closed) return
      total += chunk.length
      if (total > this.maxRequestBytes) {
        pending.closed = true
        session.pendingHttp.delete(id)
        this.send(session, { type: 'http-abort', id })
        if (!pending.headersSent && !res.headersSent) sendJson(res, 413, { ok: false, message: 'Payload too large' })
        else if (!res.writableEnded) res.end()
        return
      }
      if (chunk.length > 0) {
        this.send(session, { type: 'http-request-chunk', id, data: chunk.toString('base64') })
      }
    })
    req.on('end', () => {
      if (!pending.closed) this.send(session, { type: 'http-request-end', id })
    })
    req.on('error', () => {
      if (pending.closed) return
      pending.closed = true
      session.pendingHttp.delete(id)
      this.send(session, { type: 'http-abort', id })
      if (!pending.headersSent && !res.headersSent) sendJson(res, 400, { ok: false, message: 'Request aborted' })
    })
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://relay.local')
    } catch {
      rejectUpgrade(socket, 400, 'Bad request')
      return
    }
    if (url.pathname === LINK_MOBILE_RELAY_TUNNEL_PATH) {
      const sessionId = url.searchParams.get('session')
      const token = url.searchParams.get('token')
      if (
        !isValidOfficialMobileRelaySession(sessionId) ||
        !officialRelayTokenMatchesSession(sessionId, token) ||
        !upgradeHeadersAllow(req) ||
        !this.tunnelWss
      ) {
        rejectUpgrade(socket, 400, 'Invalid relay session')
        return
      }
      this.tunnelWss.handleUpgrade(req, socket, head, (ws) => this.acceptTunnel(sessionId, ws))
      return
    }
    const match = PHONE_WS_PATH.exec(url.pathname)
    const sessionId = match?.[1]
    if (!match || !sessionId || !isValidOfficialMobileRelaySession(sessionId) || !upgradeHeadersAllow(req) || !this.phoneWss) {
      rejectUpgrade(socket, 404, 'Not found')
      return
    }
    const session = this.sessions.get(sessionId)
    if (!session) {
      rejectUpgrade(socket, 503, 'Desktop is offline')
      return
    }
    const path = url.search ? `${match[2]}${url.search}` : match[2]!
    if (!relayPathAllowed(path)) {
      rejectUpgrade(socket, 404, 'Not found')
      return
    }
    this.phoneWss.handleUpgrade(req, socket, head, (phone) => {
      const id = randomUUID()
      const state: PhoneSocket = {
        id,
        session,
        phone,
        open: false,
        closed: false,
        timer: null,
        queue: []
      }
      session.phoneSockets.set(id, state)
      const timeout = setTimeout(() => {
        if (state.open || state.closed) return
        this.closePhone(state, 1011, 'Relay open timeout')
        this.send(session, { type: 'ws-close', id, code: 1001, reason: 'Relay open timeout' })
      }, 10_000)
      state.timer = timeout
      const headers = filterRelayHeaders(req.headers, { stripHost: true, stripLength: true, stripWebSocket: true })
      this.send(session, { type: 'ws-open', id, path, headers })
      phone.on('message', (data: RawData, isBinary: boolean) => {
        if (state.closed) return
        const frame = {
          type: 'ws-frame' as const,
          id,
          data: rawDataToBuffer(data).toString('base64'),
          binary: Boolean(isBinary)
        }
        if (state.open) this.send(session, frame)
        else state.queue.push(frame)
      })
      phone.on('close', (code, reason) => {
        if (state.timer) clearTimeout(state.timer)
        state.timer = null
        if (session.phoneSockets.get(id) === state) session.phoneSockets.delete(id)
        if (!state.closed) {
          state.closed = true
          this.send(session, { type: 'ws-close', id, code, reason: String(reason) })
        }
      })
      phone.on('error', () => undefined)
    })
  }

  private acceptTunnel(sessionId: string, ws: WebSocket): void {
    const previous = this.sessions.get(sessionId)
    if (previous) {
      this.sessions.delete(sessionId)
      this.tunnelsDrop(previous, 'Desktop relay reconnected', 503)
    }
    const session: TunnelSession = {
      sessionId,
      ws,
      alive: true,
      heartbeat: null,
      pendingHttp: new Map(),
      phoneSockets: new Map()
    }
    this.sessions.set(sessionId, session)
    session.heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!session.alive) {
        terminateQuietly(ws)
        return
      }
      session.alive = false
      try {
        ws.ping()
      } catch {
        terminateQuietly(ws)
      }
    }, 30_000)
    session.heartbeat.unref?.()
    ws.on('pong', () => {
      session.alive = true
    })
    ws.on('message', (data: RawData) => {
      if (this.sessions.get(sessionId) !== session) return
      const text = rawDataToBuffer(data).toString('utf8')
      this.handleDesktopMessage(session, text)
    })
    ws.on('close', () => {
      if (this.sessions.get(sessionId) !== session) return
      this.sessions.delete(sessionId)
      this.tunnelsDrop(session, 'Desktop relay disconnected', 502)
    })
    ws.on('error', () => undefined)
  }

  private handleDesktopMessage(session: TunnelSession, raw: string): void {
    let message: unknown
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return
    const msg = message as Record<string, unknown>
    const type = msg['type']
    const id = relayMessageId(msg['id'])
    if (typeof type !== 'string' || !id) return
    if (type === 'http-response' || type === 'http-response-chunk' || type === 'http-response-end' || type === 'http-error') {
      const pending = session.pendingHttp.get(id)
      if (!pending || pending.closed) return
      if (type === 'http-response') {
        const status = typeof msg['status'] === 'number' && msg['status'] >= 100 && msg['status'] <= 599 ? msg['status'] : 502
        const headers = filterRelayHeaders(
          msg['headers'] && typeof msg['headers'] === 'object' && !Array.isArray(msg['headers'])
            ? msg['headers'] as Record<string, unknown>
            : undefined,
          { stripLength: true }
        )
        if (pending.headersSent || pending.res.headersSent) return
        try {
          pending.res.writeHead(status, headers as RelayHeaders)
          pending.headersSent = true
        } catch {
          pending.closed = true
          session.pendingHttp.delete(id)
          sendJson(pending.res, 502, { ok: false, message: 'Invalid relay response' })
        }
        return
      }
      if (type === 'http-response-chunk') {
        if (!pending.headersSent || pending.res.writableEnded) return
        try {
          pending.res.write(Buffer.from(String(msg['data'] ?? ''), 'base64'))
        } catch {
          pending.closed = true
          session.pendingHttp.delete(id)
          pending.res.destroy()
        }
        return
      }
      if (type === 'http-response-end') {
        pending.closed = true
        session.pendingHttp.delete(id)
        if (!pending.res.writableEnded) pending.res.end()
        return
      }
      pending.closed = true
      session.pendingHttp.delete(id)
      const status = typeof msg['status'] === 'number' && msg['status'] >= 400 && msg['status'] <= 599 ? msg['status'] : 502
      const messageText = typeof msg['message'] === 'string' ? msg['message'].slice(0, 200) : 'Desktop relay request failed'
      if (!pending.headersSent && !pending.res.headersSent) sendJson(pending.res, status, { ok: false, message: messageText })
      else if (!pending.res.writableEnded) pending.res.end()
      return
    }
    if (type === 'ws-open-ok' || type === 'ws-open-error' || type === 'ws-frame' || type === 'ws-close') {
      const state = session.phoneSockets.get(id)
      if (!state || state.closed) return
      if (type === 'ws-open-ok') {
        if (state.open) return
        if (state.timer) clearTimeout(state.timer)
        state.timer = null
        state.open = true
        for (const frame of state.queue) this.send(session, frame)
        state.queue = []
        return
      }
      if (type === 'ws-open-error') {
        const status = typeof msg['status'] === 'number' ? msg['status'] : 502
        const code = status === 401 || status === 403 ? 4001 : 1011
        this.closePhone(state, code, typeof msg['message'] === 'string' ? msg['message'].slice(0, 120) : 'Desktop relay refused WebSocket')
        return
      }
      if (type === 'ws-frame') {
        if (!state.open || state.phone.readyState !== WebSocket.OPEN) return
        const payload = Buffer.from(String(msg['data'] ?? ''), 'base64')
        state.phone.send(payload, { binary: Boolean(msg['binary']) })
        return
      }
      const code = typeof msg['code'] === 'number' ? msg['code'] : 1000
      const reason = typeof msg['reason'] === 'string' ? msg['reason'].slice(0, 120) : ''
      this.closePhone(state, code, reason)
    }
  }

  private closePhone(state: PhoneSocket, code: number, reason: string): void {
    if (state.closed) return
    state.closed = true
    if (state.timer) clearTimeout(state.timer)
    state.timer = null
    state.session.phoneSockets.delete(state.id)
    try {
      state.phone.close(code, reason)
    } catch {
      terminateQuietly(state.phone)
    }
  }

  private tunnelsDrop(session: TunnelSession, reason: string, status: number): void {
    if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    for (const [id, pending] of [...session.pendingHttp]) {
      session.pendingHttp.delete(id)
      if (pending.closed) continue
      pending.closed = true
      if (!pending.headersSent && !pending.res.headersSent) sendJson(pending.res, status, { ok: false, message: reason })
      else if (!pending.res.writableEnded) pending.res.end()
    }
    for (const state of [...session.phoneSockets.values()]) {
      this.closePhone(state, 1012, reason)
    }
    session.phoneSockets.clear()
    try {
      session.ws.close(status === 503 ? 1001 : 1011, reason)
    } catch {
      terminateQuietly(session.ws)
    }
  }

  private send(session: TunnelSession, message: RelayToDesktopMessage): boolean {
    if (session.ws.readyState !== WebSocket.OPEN) return false
    try {
      session.ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...JSON_HEADERS,
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return
  const body = JSON.stringify({ ok: false, message })
  const reason = status === 400 ? 'Bad Request' : status === 404 ? 'Not Found' : status === 503 ? 'Service Unavailable' : 'Bad Gateway'
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  )
}

function upgradeHeadersAllow(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false
  const upgrade = req.headers.upgrade
  if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') return false
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !WS_ACCEPT_KEY.test(key)) return false
  const version = req.headers['sec-websocket-version']
  return version === '13' || version === '8'
}

function rawDataToBuffer(data: RawData | Buffer | ArrayBuffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (Array.isArray(data)) return Buffer.concat(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(String(data))
}

function terminateQuietly(ws: WebSocket): void {
  ws.on('error', () => undefined)
  try {
    ws.terminate()
  } catch {
    /* already closed */
  }
}

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('Mobile relay listener has no port'))
        return
      }
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

