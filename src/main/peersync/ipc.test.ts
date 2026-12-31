import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PEER_SYNC_CHANNELS } from '@shared/peerSync'

const fixture = vi.hoisted(() => ({
  directory: '',
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: { mainFrame: object; send: () => void; isDestroyed: () => boolean } }>,
  handle: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory },
  BrowserWindow: { getAllWindows: () => fixture.windows },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      fixture.handle.set(name, handler)
    }
  }
}))

let stopPeerSync: () => Promise<void>

beforeEach(async () => {
  vi.resetModules()
  fixture.handle.clear()
  fixture.windows = []
  fixture.directory = mkdtempSync(join(tmpdir(), 'peersync-ipc-'))
  const ipc = await import('./ipc')
  stopPeerSync = ipc.stopPeerSync
  ipc.registerPeerSyncIpc(() => (fixture.windows[0] ?? null) as never)
})

afterEach(async () => {
  await stopPeerSync()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('rejects a sender that is not the desktop window main frame', async () => {
  const sender = { mainFrame: {} }
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.getState)!({ sender, senderFrame: {} })).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.setRelay)!({ sender, senderFrame: {} }, {
    enabled: true,
    mode: 'self-hosted',
    url: 'wss://relay.example/peer-sync-relay/v1',
    localPort: 38472
  })).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.cancelDm)!({ sender, senderFrame: {} }, 'peer', 'id', false)).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.clearRelay)!({ sender, senderFrame: {} })).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.deployRelay)!({ sender, senderFrame: {} }, {
    sshHost: 'my-vps',
    domain: 'relay.example.com'
  })).rejects.toThrow('Desktop window required')
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.listRelayServers)!({ sender, senderFrame: {} })).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.probeRelayServer)!({ sender, senderFrame: {} }, 'my-vps')).rejects.toThrow(
    'Desktop window required'
  )
  await expect(fixture.handle.get(PEER_SYNC_CHANNELS.listIsolatedBots)!({ sender, senderFrame: {} })).rejects.toThrow(
    'Desktop window required'
  )
})

it('validates self-hosted relay URLs', async () => {
  const mainFrame = {}
  const sender = { mainFrame, send: () => undefined, isDestroyed: () => false }
  fixture.windows = [{ isDestroyed: () => false, webContents: sender }]
  const validate = fixture.handle.get(PEER_SYNC_CHANNELS.validateRelayUrl)!
  expect(await validate({ sender, senderFrame: mainFrame }, 'wss://relay.example.com')).toEqual({
    ok: true,
    url: 'wss://relay.example.com/peer-sync-relay/v1'
  })
  expect(await validate({ sender, senderFrame: mainFrame }, 'ws://relay.example.com/peer-sync-relay/v1')).toMatchObject({ ok: false })
  expect(await validate({ sender, senderFrame: mainFrame }, '')).toEqual({ ok: false, error: 'Relay URL is required' })
})

it('rejects a secondary BrowserWindow main frame even when it is a live Electron window', async () => {
  const primaryFrame = {}
  const secondaryFrame = {}
  const primaryContents = { mainFrame: primaryFrame, send: () => undefined, isDestroyed: () => false }
  const secondaryContents = { mainFrame: secondaryFrame, send: () => undefined, isDestroyed: () => false }
  fixture.windows = [
    { isDestroyed: () => false, webContents: primaryContents },
    { isDestroyed: () => false, webContents: secondaryContents }
  ]
  await expect(
    fixture.handle.get(PEER_SYNC_CHANNELS.getState)!({ sender: secondaryContents, senderFrame: secondaryFrame })
  ).rejects.toThrow('Desktop window required')
  await expect(
    fixture.handle.get(PEER_SYNC_CHANNELS.getState)!({ sender: primaryContents, senderFrame: primaryFrame })
  ).resolves.toMatchObject({ running: false })
})

it('rejects a malformed DM cancellation', async () => {
  const mainFrame = {}
  const sender = { mainFrame, send: () => undefined, isDestroyed: () => false }
  fixture.windows = [{ isDestroyed: () => false, webContents: sender }]
  const cancel = fixture.handle.get(PEER_SYNC_CHANNELS.cancelDm)!
  const event = { sender, senderFrame: mainFrame }
  await expect(cancel(event, 1, 'id', false)).rejects.toThrow('peerId must be a string')
  await expect(cancel(event, 'peer', null, false)).rejects.toThrow('id must be a string')
  await expect(cancel(event, 'peer', 'id', 'yes')).rejects.toThrow('retry must be a boolean')
})

it('stays disabled when the OS keychain cannot store the identity', async () => {
  const mainFrame = {}
  const sender = { mainFrame, send: () => undefined, isDestroyed: () => false }
  fixture.windows = [{ isDestroyed: () => false, webContents: sender }]
  const state = await fixture.handle.get(PEER_SYNC_CHANNELS.getState)!({ sender, senderFrame: mainFrame }) as {
    running: boolean
    disabledReason: string | null
  }
  expect(state.running).toBe(false)
  expect(state.disabledReason).toMatch(/keychain|safeStorage|unavailable/i)
})

it('resolves persisted peer rooms through the probe while the service is not running', async () => {
  const { isKnownPeerRoom } = await import('./peerRoomProbe')
  const roomId = 'peer_room_persisted_1'
  mkdirSync(join(fixture.directory, 'peer-sync', 'rooms'), { recursive: true })
  writeFileSync(join(fixture.directory, 'peer-sync', 'rooms', `${roomId}.json`), '{}')
  expect(isKnownPeerRoom(roomId)).toBe(true)
  expect(isKnownPeerRoom('local_room_1')).toBe(false)
})
