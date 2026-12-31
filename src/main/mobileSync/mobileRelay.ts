/**
 * Mobile sync relay through Link's official relay or the user's own server.
 *
 * Phones that cannot reach this computer on the LAN (Wi-Fi client isolation, a
 * corporate network, mobile data) reach the sync server through a public HTTPS
 * origin instead. Link keeps an outbound SSH reverse tunnel to that server, so
 * the computer never accepts inbound connections:
 *
 *   phone --TLS--> https://<publicUrl>/api/mobile/v1/*  (reverse proxy on the server)
 *         --> server 127.0.0.1:<remotePort> --ssh -R--> this computer 127.0.0.1:<sync port>
 *
 * Official mode opens a WebSocket reverse tunnel to Link's relay server; self-hosted
 * mode keeps the outbound SSH reverse tunnel to the user's server.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LINK_MOBILE_RELAY_ORIGIN, officialMobileRelayPublicUrl, officialMobileRelaySessionId } from '@shared/mobileRelay'
import type { MobileRelayConfig, MobileRelayStatusView } from '@shared/mobileSync'
import { OfficialRelayClient, type OpenOfficialRelaySocket } from './officialRelay/client'
import { officialRelaySessionForToken } from './officialRelay/protocol'
import { parseRelayOrigins } from './mobileSyncServer'

export const DEFAULT_RELAY_CONFIG: MobileRelayConfig = {
  mode: 'lan',
  sshHost: '',
  remotePort: 19480,
  publicUrl: ''
}

const SSH_BIN = '/usr/bin/ssh'
const RETRY_MIN_MS = 5_000
const RETRY_MAX_MS = 60_000
/** How long an ssh process must stay alive before its forward counts as established. */
const SETTLE_MS = 3_000

/**
 * Host as written in `~/.ssh/config` or `user@host`. Strict charset and no
 * leading dash, so the value can never be read by ssh as an option.
 */
export function isValidSshHost(host: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/.test(host)
}

function newOfficialTunnelToken(): string {
  return randomBytes(32).toString('base64url')
}

function isValidOfficialTunnelToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{32,256}$/.test(value)
}

function normalizeOfficialRelayConfig(
  rawUrl: string,
  inputToken: string,
  existing?: MobileRelayConfig
): Pick<MobileRelayConfig, 'publicUrl' | 'tunnelToken'> {
  const trimmed = rawUrl.trim()
  const existingToken = existing?.mode === 'official' && existing.tunnelToken && isValidOfficialTunnelToken(existing.tunnelToken)
    ? existing.tunnelToken
    : ''
  if (inputToken && !isValidOfficialTunnelToken(inputToken)) {
    throw new Error('Official relay tunnel token is invalid')
  }
  if (!trimmed || trimmed === LINK_MOBILE_RELAY_ORIGIN || trimmed === `${LINK_MOBILE_RELAY_ORIGIN}/`) {
    const token = inputToken || existingToken || newOfficialTunnelToken()
    return { publicUrl: officialMobileRelayPublicUrl(officialRelaySessionForToken(token)), tunnelToken: token }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Official relay URL is invalid')
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== LINK_MOBILE_RELAY_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Official relay must use https://link.cn.com')
  }
  const session = officialMobileRelaySessionId(url.href)
  if (!session) throw new Error('Official relay URL must use https://link.cn.com/m/<session>')
  const token = inputToken || existingToken
  if (!token || officialRelaySessionForToken(token) !== session) {
    throw new Error('Official relay URL does not match its tunnel token')
  }
  return { publicUrl: officialMobileRelayPublicUrl(session), tunnelToken: token }
}

/** Validates and normalizes a config coming from the renderer. Throws on bad input. */
export function normalizeRelayConfig(
  input: unknown,
  options: { existing?: MobileRelayConfig } = {}
): MobileRelayConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const mode = raw.mode === 'official' ? 'official' : raw.mode === 'server' ? 'server' : 'lan'
  const sshHost = typeof raw.sshHost === 'string' ? raw.sshHost.trim() : ''
  const remotePort = Number(raw.remotePort ?? DEFAULT_RELAY_CONFIG.remotePort)
  const publicUrlRaw = typeof raw.publicUrl === 'string' ? raw.publicUrl.trim() : ''
  const safePort = Number.isInteger(remotePort) && remotePort >= 1024 && remotePort <= 65535
    ? remotePort
    : DEFAULT_RELAY_CONFIG.remotePort
  if (mode === 'official') {
    const inputToken = typeof raw.tunnelToken === 'string' ? raw.tunnelToken.trim() : ''
    const official = normalizeOfficialRelayConfig(publicUrlRaw, inputToken, options.existing)
    return {
      mode: 'official',
      sshHost: '',
      remotePort: safePort,
      ...official
    }
  }
  const [publicUrl] = parseRelayOrigins(publicUrlRaw)
  if (mode === 'server') {
    if (!isValidSshHost(sshHost)) throw new Error('Invalid SSH host: use an alias from ~/.ssh/config or user@host')
    if (!Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) {
      throw new Error('Server port must be between 1024 and 65535')
    }
    if (!publicUrl) throw new Error('Public URL must be an https:// origin without a path, e.g. https://example.com')
  }
  return {
    mode,
    sshHost: isValidSshHost(sshHost) ? sshHost : '',
    remotePort: safePort,
    publicUrl: publicUrl ?? ''
  }
}

export function loadRelayConfig(path: string): MobileRelayConfig {
  let parsed: unknown
  try {
    if (!existsSync(path)) return { ...DEFAULT_RELAY_CONFIG }
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ...DEFAULT_RELAY_CONFIG }
  }
  const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
  let legacyOfficial = false
  if (record?.mode === 'server' && typeof record['publicUrl'] === 'string') {
    try {
      const url = new URL(record['publicUrl'])
      legacyOfficial = url.protocol === 'https:' &&
        url.origin === LINK_MOBILE_RELAY_ORIGIN &&
        (url.pathname === '' || url.pathname === '/')
    } catch {
      legacyOfficial = false
    }
  }
  let config: MobileRelayConfig
  try {
    config = legacyOfficial
      ? normalizeRelayConfig({ mode: 'official', remotePort: record?.['remotePort'] })
      : normalizeRelayConfig(parsed)
  } catch {
    return { ...DEFAULT_RELAY_CONFIG }
  }
  if (legacyOfficial || (config.mode === 'official' && record?.['publicUrl'] !== config.publicUrl)) {
    try {
      saveRelayConfig(path, config)
    } catch {
      /* keep the in-memory config even if persistence fails */
    }
  }
  return config
}

export function saveRelayConfig(path: string, config: MobileRelayConfig): void {
  writeFileSync(path, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
}

export function defaultRelayConfigPath(userData: string): string {
  return join(userData, 'mobile-relay.json')
}

/** ssh arguments for the reverse tunnel. Never prompts: a GUI app has no terminal. */
export function relaySshArgs(config: MobileRelayConfig, localPort: number): string[] {
  return [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-R', `127.0.0.1:${config.remotePort}:127.0.0.1:${localPort}`,
    '--',
    config.sshHost
  ]
}

type Spawn = (cmd: string, args: string[]) => ChildProcess
type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>

export interface MobileRelayTunnelOptions {
  onChange?: (status: MobileRelayStatusView) => void
  spawnImpl?: Spawn
  fetchImpl?: Fetch
  openOfficialSocket?: OpenOfficialRelaySocket
}

/** Keeps one reverse tunnel alive while the relay is enabled and the sync server runs. */
export class MobileRelayTunnel {
  private config: MobileRelayConfig = { ...DEFAULT_RELAY_CONFIG }
  private localPort: number | null = null
  private child: ChildProcess | null = null
  private official: OfficialRelayClient | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private verifyTimer: ReturnType<typeof setTimeout> | null = null
  private verifyRetryMs = RETRY_MIN_MS
  private retryMs = RETRY_MIN_MS
  private status: MobileRelayStatusView['status'] = 'off'
  private lastError: string | undefined
  private verified = false
  private stderrTail = ''
  private readonly opts: MobileRelayTunnelOptions

  constructor(opts: MobileRelayTunnelOptions = {}) {
    this.opts = opts
  }

  view(): MobileRelayStatusView {
    const { tunnelToken: _tunnelToken, ...publicConfig } = this.config
    return { ...publicConfig, status: this.status, verified: this.verified, error: this.lastError }
  }

  currentConfig(): MobileRelayConfig {
    return { ...this.config }
  }

  /** Relay origins to advertise in the pairing QR code. */
  advertisedOrigins(): string[] {
    if (this.config.mode === 'official' && officialMobileRelaySessionId(this.config.publicUrl)) {
      return [this.config.publicUrl]
    }
    return this.config.mode === 'server' && this.config.publicUrl ? [this.config.publicUrl] : []
  }

  /** Applies a new config; (re)starts or stops the tunnel as needed. */
  configure(config: MobileRelayConfig, localPort: number | null): void {
    const changed = JSON.stringify(config) !== JSON.stringify(this.config)
    this.config = config
    if (changed || localPort !== this.localPort) {
      this.localPort = localPort
      this.restart()
    }
  }

  stop(): void {
    this.localPort = null
    this.teardown()
    this.setStatus('off')
  }

  private restart(): void {
    this.teardown()
    this.retryMs = RETRY_MIN_MS
    this.lastError = undefined
    this.verified = false
    if ((this.config.mode !== 'server' && this.config.mode !== 'official') || !this.localPort) {
      this.setStatus('off')
      return
    }
    this.launch()
  }

  private teardown(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    if (this.verifyTimer) clearTimeout(this.verifyTimer)
    this.retryTimer = null
    this.settleTimer = null
    this.verifyTimer = null
    const official = this.official
    this.official = null
    official?.stop()
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) child.kill('SIGTERM')
  }

  private launch(): void {
    if (!this.localPort) return
    if (this.config.mode === 'official') {
      this.launchOfficial()
      return
    }
    if (this.config.mode === 'server') {
      this.launchSsh()
      return
    }
    this.setStatus('off')
  }

  private launchOfficial(): void {
    this.setStatus('connecting')
    this.stderrTail = ''
    const connection = new OfficialRelayClient({
      publicUrl: this.config.publicUrl,
      tunnelToken: this.config.tunnelToken,
      localPort: this.localPort!,
      openSocket: this.opts.openOfficialSocket,
      onOpen: () => {
        if (this.official !== connection) return
        this.retryMs = RETRY_MIN_MS
        this.verifyRetryMs = RETRY_MIN_MS
        this.lastError = undefined
        this.verified = false
        this.setStatus('up')
        void this.verify(() => this.official === connection && this.status === 'up')
      },
      onDisconnect: (reason) => {
        if (this.official !== connection) return
        this.official = null
        if (this.verifyTimer) {
          clearTimeout(this.verifyTimer)
          this.verifyTimer = null
        }
        this.fail(reason)
      }
    })
    this.official = connection
    connection.start()
  }

  private launchSsh(): void {
    const localPort = this.localPort
    if (!localPort) return
    this.setStatus('connecting')
    this.stderrTail = ''
    const spawnImpl = this.opts.spawnImpl ?? ((cmd, args) => spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
    let child: ChildProcess
    try {
      child = spawnImpl(SSH_BIN, relaySshArgs(this.config, localPort))
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err))
      return
    }
    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-600)
    })
    child.on('error', (err) => {
      if (this.child === child) this.fail(err.message)
    })
    child.on('exit', (code) => {
      if (this.child !== child) return
      this.child = null
      if (this.settleTimer) clearTimeout(this.settleTimer)
      const detail = this.stderrTail.trim().split('\n').filter(Boolean).pop()
      this.fail(detail || `ssh exited (${code ?? 'signal'})`)
    })
    this.settleTimer = setTimeout(() => {
      if (this.child !== child) return
      this.retryMs = RETRY_MIN_MS
      this.verifyRetryMs = RETRY_MIN_MS
      this.lastError = undefined
      this.setStatus('up')
      void this.verify(() => this.child === child && this.status === 'up')
    }, SETTLE_MS)
  }

  /**
   * Confirms the public origin really reaches this computer (proxy route + tunnel).
   * The remote forward can take a few seconds longer than the ssh process to come
   * up on a long-haul link, so a failure is retried with backoff while the tunnel lives.
   */
  private async verify(isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return
    const fetchImpl: Fetch = this.opts.fetchImpl ?? ((url, init) => fetch(url, init))
    const publicUrl = this.config.publicUrl
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    let verified = false
    let lastError: string | undefined
    try {
      const res = await fetchImpl(`${publicUrl}/api/mobile/v1/ping`, { signal: controller.signal })
      verified = res.ok
      lastError = res.ok ? undefined : `${publicUrl} answered HTTP ${res.status}: check the reverse-proxy route`
    } catch (err) {
      lastError = `${publicUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      clearTimeout(timer)
    }
    if (!isCurrent() || this.status !== 'up') return
    this.verified = verified
    this.lastError = lastError
    this.emit()
    if (!verified) {
      const delay = this.verifyRetryMs
      this.verifyRetryMs = Math.min(this.verifyRetryMs * 2, RETRY_MAX_MS)
      this.verifyTimer = setTimeout(() => {
        this.verifyTimer = null
        void this.verify(isCurrent)
      }, delay)
    }
  }

  private fail(message: string): void {
    if (this.verifyTimer) {
      clearTimeout(this.verifyTimer)
      this.verifyTimer = null
    }
    this.lastError = message
    this.verified = false
    this.setStatus('error')
    if ((this.config.mode !== 'server' && this.config.mode !== 'official') || !this.localPort) return
    if (this.retryTimer) return
    const delay = this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.launch()
    }, delay)
  }

  private setStatus(status: MobileRelayStatusView['status']): void {
    this.status = status
    this.emit()
  }

  private emit(): void {
    this.opts.onChange?.(this.view())
  }
}
