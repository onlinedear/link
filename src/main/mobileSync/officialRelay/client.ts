import { request as httpRequest, type ClientRequest } from 'node:http'
import { WebSocket } from 'ws'
import { officialMobileRelayTunnelUrl } from '@shared/mobileRelay'
import {
  filterRelayHeaders,
  relayMessageId,
  relayPathAllowed,
  type DesktopToRelayMessage,
  type RelayHeaders
} from './protocol'

export interface OfficialRelaySocket {
  readyState?: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate?(): void
  on(event: string, listener: (...args: any[]) => void): unknown
}

export type OpenOfficialRelaySocket = (url: string) => OfficialRelaySocket

export interface OfficialRelayClientOptions {
  publicUrl: string
  tunnelToken?: string
  localPort: number
  openSocket?: OpenOfficialRelaySocket
  onOpen?: () => void
  onDisconnect?: (reason: string) => void
}

interface LocalSocketState {
  ws: WebSocket
  opened: boolean
  answered: boolean
  closed: boolean
  lastError: string
}

const defaultOpenSocket: OpenOfficialRelaySocket = (url) =>
  new WebSocket(url, { handshakeTimeout: 15_000, perMessageDeflate: false }) as unknown as OfficialRelaySocket

export class OfficialRelayClient {
  private socket: OfficialRelaySocket | null = null
  private stopped = false
  private readonly localRequests = new Map<string, ClientRequest>()
  private readonly localSockets = new Map<string, LocalSocketState>()

  constructor(private readonly opts: OfficialRelayClientOptions) {}

  start(): void {
    if (this.socket || this.stopped) return
    const url = officialMobileRelayTunnelUrl(this.opts.publicUrl, this.opts.tunnelToken)
    if (!url) {
      this.opts.onDisconnect?.('Official relay URL is invalid')
      return
    }
    let socket: OfficialRelaySocket
    try {
      socket = (this.opts.openSocket ?? defaultOpenSocket)(url)
    } catch (error) {
      this.opts.onDisconnect?.(error instanceof Error ? error.message : 'Could not connect to Link official relay')
      return
    }
    this.socket = socket
    let opened = false
    let lastError = ''
    socket.on('open', () => {
      if (this.socket !== socket || this.stopped) return
      opened = true
      this.opts.onOpen?.()
    })
    socket.on('message', (data: unknown) => {
      if (this.socket !== socket || this.stopped) return
      this.handleMessage(data)
    })
    socket.on('error', (error: unknown) => {
      if (this.socket !== socket) return
      lastError = error instanceof Error ? error.message : String(error)
    })
    socket.on('close', (code?: number) => {
      if (this.socket !== socket) return
      this.socket = null
      this.cleanupLocal()
      if (this.stopped) return
      this.opts.onDisconnect?.(
        lastError || (opened ? `Relay socket closed (${code ?? 'unknown'})` : 'Could not connect to Link official relay')
      )
    })
  }

  stop(): void {
    this.stopped = true
    const socket = this.socket
    this.socket = null
    this.cleanupLocal()
    if (!socket) return
    try {
      socket.close()
    } catch {
      socket.terminate?.()
    }
  }

  private isOpen(): boolean {
    const socket = this.socket
    return Boolean(socket && (socket.readyState === undefined || socket.readyState === WebSocket.OPEN))
  }

  private send(message: DesktopToRelayMessage): boolean {
    if (!this.isOpen()) return false
    try {
      this.socket!.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  private handleMessage(raw: unknown): void {
    const text = rawDataToBuffer(raw).toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const msg = parsed as Record<string, unknown>
    const type = msg['type']
    const id = relayMessageId(msg['id'])
    if (typeof type !== 'string' || !id) return
    if (type === 'http-request') {
      const method = typeof msg['method'] === 'string' ? msg['method'].toUpperCase() : ''
      const path = msg['path']
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !relayPathAllowed(path)) {
        this.send({ type: 'http-error', id, status: 400, message: 'Invalid mobile relay request' })
        return
      }
      this.startLocalRequest(id, method, path, msg['headers'])
      return
    }
    if (type === 'http-request-chunk') {
      const req = this.localRequests.get(id)
      if (!req) return
      try {
        req.write(Buffer.from(typeof msg['data'] === 'string' ? msg['data'] : '', 'base64'))
      } catch {
        req.destroy()
      }
      return
    }
    if (type === 'http-request-end') {
      const req = this.localRequests.get(id)
      if (!req) return
      try {
        req.end()
      } catch {
        req.destroy()
      }
      return
    }
    if (type === 'http-abort') {
      const req = this.localRequests.get(id)
      if (req) {
        this.localRequests.delete(id)
        req.destroy()
      }
      return
    }
    if (type === 'ws-open') {
      const path = msg['path']
      if (!relayPathAllowed(path)) {
        this.send({ type: 'ws-open-error', id, status: 400, message: 'Invalid relay WebSocket path' })
        return
      }
      this.openLocalSocket(id, path, msg['headers'])
      return
    }
    if (type === 'ws-frame') {
      const state = this.localSockets.get(id)
      if (!state || !state.opened || state.closed || state.ws.readyState !== WebSocket.OPEN) return
      const data = Buffer.from(typeof msg['data'] === 'string' ? msg['data'] : '', 'base64')
      try {
        if (msg['binary'] === true) state.ws.send(data, { binary: true })
        else state.ws.send(data.toString('utf8'))
      } catch {
        /* socket close will follow */
      }
      return
    }
    if (type === 'ws-close') {
      const state = this.localSockets.get(id)
      if (!state || state.closed) return
      state.closed = true
      this.localSockets.delete(id)
      try {
        state.ws.close(typeof msg['code'] === 'number' ? msg['code'] : 1000, typeof msg['reason'] === 'string' ? msg['reason'] : '')
      } catch {
        state.ws.terminate()
      }
    }
  }

  private startLocalRequest(id: string, method: string, path: string, rawHeaders: unknown): void {
    if (this.localRequests.has(id)) return
    const headers = filterRelayHeaders(
      rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders) ? rawHeaders as Record<string, unknown> : undefined,
      { stripHost: true, stripLength: true }
    ) as RelayHeaders
    const req = httpRequest({
      host: '127.0.0.1',
      port: this.opts.localPort,
      method,
      path,
      headers: headers as Record<string, string | string[]>
    }, (res) => {
      if (!this.localRequests.has(id)) {
        res.resume()
        return
      }
      if (!this.send({
        type: 'http-response',
        id,
        status: res.statusCode ?? 502,
        headers: filterRelayHeaders(res.headers, { stripLength: true })
      })) {
        res.resume()
        return
      }
      res.on('data', (chunk: Buffer) => {
        this.send({ type: 'http-response-chunk', id, data: Buffer.from(chunk).toString('base64') })
      })
      res.on('end', () => {
        this.localRequests.delete(id)
        this.send({ type: 'http-response-end', id })
      })
      res.on('error', () => {
        this.localRequests.delete(id)
        this.send({ type: 'http-error', id, status: 502, message: 'Desktop mobile sync response failed' })
      })
    })
    req.on('error', () => {
      if (!this.localRequests.delete(id)) return
      this.send({ type: 'http-error', id, status: 502, message: 'Desktop mobile sync server is unavailable' })
    })
    this.localRequests.set(id, req)
  }

  private openLocalSocket(id: string, path: string, rawHeaders: unknown): void {
    if (this.localSockets.has(id)) return
    const headers = filterRelayHeaders(
      rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders) ? rawHeaders as Record<string, unknown> : undefined,
      { stripHost: true, stripLength: true, stripWebSocket: true }
    ) as Record<string, string | string[]>
    let ws: WebSocket
    try {
      ws = new WebSocket(`ws://127.0.0.1:${this.opts.localPort}${path}`, { headers, perMessageDeflate: false })
    } catch {
      this.send({ type: 'ws-open-error', id, status: 502, message: 'Could not open desktop WebSocket' })
      return
    }
    const state: LocalSocketState = { ws, opened: false, answered: false, closed: false, lastError: '' }
    this.localSockets.set(id, state)
    ws.on('open', () => {
      if (state.closed || this.localSockets.get(id) !== state) return
      state.opened = true
      state.answered = true
      this.send({ type: 'ws-open-ok', id })
    })
    ws.on('message', (data, isBinary) => {
      if (state.closed || this.localSockets.get(id) !== state) return
      this.send({
        type: 'ws-frame',
        id,
        data: rawDataToBuffer(data).toString('base64'),
        binary: Boolean(isBinary)
      })
    })
    ws.on('unexpected-response', (req, res) => {
      if (state.closed) return
      state.closed = true
      state.answered = true
      this.localSockets.delete(id)
      this.send({ type: 'ws-open-error', id, status: res.statusCode ?? 502, message: 'Desktop relay refused WebSocket' })
      req.destroy()
    })
    ws.on('error', (error) => {
      state.lastError = error instanceof Error ? error.message : String(error)
    })
    ws.on('close', (code, reason) => {
      if (state.closed) return
      state.closed = true
      this.localSockets.delete(id)
      if (!state.answered) {
        state.answered = true
        this.send({ type: 'ws-open-error', id, status: 502, message: 'Could not open desktop WebSocket' })
      } else if (state.opened) {
        this.send({ type: 'ws-close', id, code, reason: String(reason) })
      }
    })
  }

  private cleanupLocal(): void {
    for (const req of this.localRequests.values()) {
      try {
        req.destroy()
      } catch {
        /* ignore */
      }
    }
    this.localRequests.clear()
    for (const state of this.localSockets.values()) {
      state.closed = true
      try {
        state.ws.close()
      } catch {
        state.ws.terminate()
      }
    }
    this.localSockets.clear()
  }
}

function rawDataToBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[])
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(String(data))
}

