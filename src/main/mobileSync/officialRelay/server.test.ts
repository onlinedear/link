import { createServer, type Server as HttpServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MobileRelayConfig } from '@shared/mobileSync'
import { MobileRelayTunnel } from '../mobileRelay'
import { OfficialMobileRelayServer } from './server'
import { officialRelaySessionForToken } from './protocol'

const TUNNEL_TOKEN = 't'.repeat(32)
const SESSION = officialRelaySessionForToken(TUNNEL_TOKEN)

describe('official mobile relay tunnel', () => {
  let localServer: HttpServer
  let localWss: WebSocketServer
  let localPort: number
  let localWsPaths: string[]
  let relay: OfficialMobileRelayServer
  let relayPort: number
  let publicUrl: string
  let tunnel: MobileRelayTunnel

  beforeEach(async () => {
    localWsPaths = []
    localWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })
    localServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      if (req.url === '/api/mobile/v1/ping') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url?.startsWith('/api/mobile/v1/echo')) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-desktop': 'yes' })
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization ?? null,
          body: body.toString('utf8')
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    localServer.on('upgrade', (req, socket, head) => {
      if (!req.url?.startsWith('/api/mobile/v1/ws')) {
        socket.destroy()
        return
      }
      localWsPaths.push(req.url)
      localWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => ws.send(data))
      })
    })
    localServer.listen(0, '127.0.0.1')
    await once(localServer, 'listening')
    localPort = (localServer.address() as AddressInfo).port

    relay = new OfficialMobileRelayServer({ host: '127.0.0.1', port: 0, maxRequestBytes: 64 * 1024 })
    await relay.start()
    relayPort = relay.port!
    publicUrl = `http://127.0.0.1:${relayPort}/m/${SESSION}`
    const config: MobileRelayConfig = {
      mode: 'official',
      sshHost: '',
      remotePort: 19480,
      publicUrl,
      tunnelToken: TUNNEL_TOKEN
    }
    tunnel = new MobileRelayTunnel()
    tunnel.configure(config, localPort)
    await vi.waitFor(() => {
      expect(tunnel.view()).toMatchObject({ status: 'up', verified: true })
    })
  })

  afterEach(async () => {
    tunnel.stop()
    await relay.stop()
    for (const client of localWss.clients) client.terminate()
    await new Promise<void>((resolve) => localWss.close(() => resolve()))
    if (localServer.listening) {
      await new Promise<void>((resolve) => {
        localServer.close(() => resolve())
        localServer.closeAllConnections?.()
      })
    }
  })

  it('proxies mobile HTTP requests through the desktop tunnel and keeps headers/body', async () => {
    const ping = await fetch(`${publicUrl}/api/mobile/v1/ping`)
    expect(ping.status).toBe(200)
    expect(await ping.json()).toEqual({ ok: true })

    const echoed = await fetch(`${publicUrl}/api/mobile/v1/echo?x=1`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer device-token',
        'content-type': 'text/plain'
      },
      body: 'hello through relay'
    })
    expect(echoed.status).toBe(200)
    expect(echoed.headers.get('x-desktop')).toBe('yes')
    expect(await echoed.json()).toEqual({
      method: 'POST',
      url: '/api/mobile/v1/echo?x=1',
      authorization: 'Bearer device-token',
      body: 'hello through relay'
    })
  })

  it('proxies WebSocket upgrades and preserves the mobile token query', async () => {
    const ws = new WebSocket(`${publicUrl.replace('http:', 'ws:')}/api/mobile/v1/ws?token=abc`)
    await once(ws, 'open')
    ws.send('hello ws')
    const [message] = await once(ws, 'message')
    expect(String(message)).toBe('hello ws')
    expect(localWsPaths[0]).toBe('/api/mobile/v1/ws?token=abc')
    ws.close()
  })

  it('only exposes the mobile API path and requires an online tunnel', async () => {
    const notMobile = await fetch(`${publicUrl}/other`)
    expect(notMobile.status).toBe(404)
    const invalidSession = await fetch(`http://127.0.0.1:${relayPort}/m/bad/api/mobile/v1/ping`)
    expect(invalidSession.status).toBe(404)
    const offline = await fetch(`http://127.0.0.1:${relayPort}/m/${'o'.repeat(32)}/api/mobile/v1/ping`)
    expect(offline.status).toBe(503)
  })

  it('rejects oversized request bodies', async () => {
    const response = await fetch(`${publicUrl}/api/mobile/v1/echo`, {
      method: 'POST',
      body: Buffer.alloc(70 * 1024)
    })
    expect(response.status).toBe(413)
  })

  it('rejects a tunnel upgrade with the wrong private token', async () => {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${relayPort}/mobile-relay/v1?session=${SESSION}&token=${'w'.repeat(32)}`
      )
      ws.on('unexpected-response', (_req, res) => {
        try {
          expect(res.statusCode).toBe(400)
          ws.terminate()
          resolve()
        } catch (error) {
          reject(error)
        }
      })
      ws.on('open', () => reject(new Error('wrong tunnel token was accepted')))
      ws.on('error', () => undefined)
    })
    const ping = await fetch(`${publicUrl}/api/mobile/v1/ping`)
    expect(ping.status).toBe(200)
  })

  it('routes two concurrent desktop sessions independently', async () => {
    const secondToken = 'u'.repeat(32)
    const secondSession = officialRelaySessionForToken(secondToken)
    const secondUrl = `http://127.0.0.1:${relayPort}/m/${secondSession}`
    const secondTunnel = new MobileRelayTunnel()
    secondTunnel.configure({
      mode: 'official',
      sshHost: '',
      remotePort: 19480,
      publicUrl: secondUrl,
      tunnelToken: secondToken
    }, localPort)
    try {
      await vi.waitFor(() => expect(secondTunnel.view()).toMatchObject({ status: 'up', verified: true }))
      const [first, second] = await Promise.all([
        fetch(`${publicUrl}/api/mobile/v1/ping`),
        fetch(`${secondUrl}/api/mobile/v1/ping`)
      ])
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
    } finally {
      secondTunnel.stop()
    }
  })
})

