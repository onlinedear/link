import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PEER_SYNC_OFFICIAL_RELAY_URL, PEER_SYNC_RELAY_DEFAULT_PORT } from '@shared/peerSync'
import { RELAY_CONFIG_FILE_NAME, RelayConfigStore } from './relay-config'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('relay config persistence', () => {
  it('defaults off and writes mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    const store = new RelayConfigStore(dir)
    expect(store.get()).toEqual({ enabled: false, mode: 'official', url: null, localPort: PEER_SYNC_RELAY_DEFAULT_PORT })
    store.save({ enabled: true, mode: 'self-hosted', url: 'ws://127.0.0.1:38472/peer-sync-relay/v1', localPort: 39472 })
    const path = join(dir, RELAY_CONFIG_FILE_NAME)
    expect(JSON.parse(readFileSync(path, 'utf8')).enabled).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8')).mode).toBe('self-hosted')
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(() => store.save({ enabled: true, mode: 'self-hosted', url: 'ws://8.8.8.8:38472/peer-sync-relay/v1', localPort: 39472 })).toThrow(/ws:/i)
    expect(() => store.save({ enabled: true, mode: 'self-hosted', url: null, localPort: 39472 })).toThrow(/required/i)
    expect(JSON.parse(readFileSync(path, 'utf8')).localPort).toBe(39472)
    store.clear()
    expect(store.get().enabled).toBe(false)
    expect(store.get().mode).toBe('official')
  })

  it('supports all three modes while preserving the self-hosted URL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    const store = new RelayConfigStore(dir)
    store.save({ enabled: true, mode: 'official', url: 'wss://relay.example.com/peer-sync-relay/v1', localPort: 39472 })
    expect(store.get()).toEqual({ enabled: true, mode: 'official', url: 'wss://relay.example.com/peer-sync-relay/v1', localPort: 39472 })
    store.save({ enabled: true, mode: 'local', url: 'wss://relay.example.com/peer-sync-relay/v1', localPort: 39472 })
    expect(store.get()).toEqual({ enabled: true, mode: 'local', url: 'wss://relay.example.com/peer-sync-relay/v1', localPort: 39472 })
  })

  it('validates the local relay port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    const store = new RelayConfigStore(dir)
    for (const localPort of [1023, 19472, 38471, 65536, 39472.5]) {
      expect(() => store.save({ enabled: true, mode: 'local', url: null, localPort })).toThrow(/port/i)
    }
    store.save({ enabled: true, mode: 'local', url: null, localPort: 1024 })
    expect(store.get().localPort).toBe(1024)
    store.save({ enabled: true, mode: 'local', url: null, localPort: 65535 })
    expect(store.get().localPort).toBe(65535)
  })

  it('migrates a v1 relay config to the new mode model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), JSON.stringify({
      version: 1,
      enabled: true,
      url: 'ws://127.0.0.1:38472/peer-sync-relay/v1'
    }))
    const store = new RelayConfigStore(dir)
    expect(store.get()).toEqual({
      enabled: true,
      mode: 'self-hosted',
      url: 'ws://127.0.0.1:38472/peer-sync-relay/v1',
      localPort: PEER_SYNC_RELAY_DEFAULT_PORT
    })
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), JSON.stringify({
      version: 1,
      enabled: true,
      url: PEER_SYNC_OFFICIAL_RELAY_URL
    }))
    expect(new RelayConfigStore(dir).get()).toEqual({ enabled: true, mode: 'official', url: null, localPort: PEER_SYNC_RELAY_DEFAULT_PORT })
  })

  it('migrates a v2 relay config with the default local port', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), JSON.stringify({
      version: 2,
      enabled: true,
      mode: 'local',
      url: null
    }))
    expect(new RelayConfigStore(dir).get()).toEqual({
      enabled: true,
      mode: 'local',
      url: null,
      localPort: PEER_SYNC_RELAY_DEFAULT_PORT
    })
  })

  it('quarantines a corrupt relay.json and falls back to relay-off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-relay-cfg-'))
    dirs.push(dir)
    writeFileSync(join(dir, RELAY_CONFIG_FILE_NAME), '{not json', 'utf8')
    const store = new RelayConfigStore(dir)
    expect(store.get()).toEqual({ enabled: false, mode: 'official', url: null, localPort: PEER_SYNC_RELAY_DEFAULT_PORT })
    expect(readdirSync(dir).some((name) => name.startsWith('relay.json.corrupt-'))).toBe(true)
  })
})
