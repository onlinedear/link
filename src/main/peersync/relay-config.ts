/**
 * Optional PeerSync relay settings. Disabled by default.
 * Written with `writeJsonAtomic` at mode 0600 under the PeerSync directory.
 * A corrupt file is moved aside and treated as relay-off so direct PeerSync
 * stays available.
 */
import { join } from 'node:path'
import {
  PEER_SYNC_OFFICIAL_RELAY_URL,
  PEER_SYNC_RELAY_DEFAULT_PORT,
  isValidPeerRelayPort,
  type PeerRelayConfig,
  type PeerRelayMode
} from '@shared/peerSync'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { PeerSyncError } from './errors'
import { quarantineCorruptFile } from './quarantine'
import { normalizeRelayUrl } from './relay/url'

export const RELAY_CONFIG_FILE_NAME = 'relay.json'

export type RelayStatus = 'off' | 'connecting' | 'registered' | 'error'

export type RelayConfig = PeerRelayConfig

export interface RelayStateView {
  enabled: boolean
  mode: PeerRelayMode
  url: string | null
  selfHostedUrl: string | null
  localPort: number
  status: RelayStatus
  error: string | null
}

const FILE_VERSION = 3
const DEFAULT_CONFIG: RelayConfig = {
  enabled: false,
  mode: 'official',
  url: null,
  localPort: PEER_SYNC_RELAY_DEFAULT_PORT
}

export class RelayConfigStore {
  private readonly path: string
  private config: RelayConfig = { ...DEFAULT_CONFIG }

  constructor(directory: string) {
    this.path = join(directory, RELAY_CONFIG_FILE_NAME)
    this.load()
  }

  get(): RelayConfig {
    return {
      enabled: this.config.enabled,
      mode: this.config.mode,
      url: this.config.url,
      localPort: this.config.localPort
    }
  }

  save(config: PeerRelayConfig): RelayConfig {
    if (!config || typeof config !== 'object') throw new PeerSyncError('dial', 'Relay config must be an object')
    const { enabled, mode } = config
    if (typeof enabled !== 'boolean') throw new PeerSyncError('dial', 'Relay enabled flag must be a boolean')
    if (mode !== 'official' && mode !== 'local' && mode !== 'self-hosted') {
      throw new PeerSyncError('dial', 'Relay mode is invalid')
    }
    if (!isValidPeerRelayPort(config.localPort)) {
      throw new PeerSyncError('dial', 'Local relay port must be between 1024 and 65535, excluding 19472 and 38471')
    }
    let normalized: string | null = null
    if (config.url !== null && config.url !== '') {
      if (typeof config.url !== 'string') throw new PeerSyncError('dial', 'Relay URL must be a string')
      normalized = normalizeRelayUrl(config.url).href
    }
    if (enabled && mode === 'self-hosted' && !normalized) {
      throw new PeerSyncError('dial', 'Relay URL is required for a self-hosted relay')
    }
    this.config = { enabled, mode, url: normalized, localPort: config.localPort }
    writeJsonAtomic(this.path, { version: FILE_VERSION, ...this.config }, 0o600)
    return this.get()
  }

  clear(): RelayConfig {
    this.config = { ...DEFAULT_CONFIG }
    writeJsonAtomic(this.path, { version: FILE_VERSION, ...this.config }, 0o600)
    return this.get()
  }

  private load(): void {
    const raw = readJsonFile<unknown>(this.path, null, isRelayDocument)
    if (raw === null) {
      this.config = { ...DEFAULT_CONFIG }
      return
    }
    const record = raw as Record<string, unknown>
    try {
      const url = typeof record.url === 'string' && record.url !== '' ? normalizeRelayUrl(record.url).href : null
      const localPort = typeof record.localPort === 'number' && isValidPeerRelayPort(record.localPort)
        ? record.localPort
        : PEER_SYNC_RELAY_DEFAULT_PORT
      if (record.version === 1) {
        const official = url === PEER_SYNC_OFFICIAL_RELAY_URL
        this.config = {
          enabled: record.enabled === true,
          mode: official ? 'official' : url ? 'self-hosted' : 'official',
          url: official ? null : url,
          localPort
        }
        return
      }
      if (record.mode !== 'official' && record.mode !== 'local' && record.mode !== 'self-hosted') {
        throw new PeerSyncError('dial', 'Relay mode is invalid')
      }
      if (record.enabled === true && record.mode === 'self-hosted' && !url) {
        throw new PeerSyncError('dial', 'Relay URL is required for a self-hosted relay')
      }
      this.config = { enabled: record.enabled === true, mode: record.mode, url, localPort }
    } catch (error) {
      quarantineCorruptFile(this.path, error)
      this.config = { ...DEFAULT_CONFIG }
    }
  }
}

function isRelayDocument(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  if ((record.version !== 1 && record.version !== 2 && record.version !== FILE_VERSION) || typeof record.enabled !== 'boolean') return false
  if (record.version >= 2 && record.mode !== 'official' && record.mode !== 'local' && record.mode !== 'self-hosted') return false
  return record.url === null || typeof record.url === 'string'
}

