import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import {
  PEER_SYNC_RELAY_DEFAULT_PORT,
  type PeerRelayDeployRequest,
  type PeerRelayDeployResult,
  type PeerRelayServer,
  type PeerRelayServerProbeResult
} from '@shared/peerSync'

const NODE_VERSION = '26.15.1'
const NODE_SHA256 = {
  x64: '1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd',
  arm64: '445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5'
} as const
const SSH_HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/
const MAX_OUTPUT_CHARS = 512 * 1024
const SSH_BIN = process.platform === 'win32' ? 'ssh' : '/usr/bin/ssh'
const PROBE_TIMEOUT_MS = 30_000
const INSTALL_TIMEOUT_MS = 600_000
const VERIFY_TIMEOUT_MS = 30_000
const RELAY_PATH = '/peer-sync-relay/v1'

const PROBE_SCRIPT = String.raw`set -u
printf 'OS=%s\n' "$(uname -s 2>/dev/null || true)"
printf 'ARCH=%s\n' "$(uname -m 2>/dev/null || true)"
printf 'ROOT=%s\n' "$([ "$(id -u)" = 0 ] && printf yes || printf no)"
printf 'SYSTEMD=%s\n' "$([ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && printf yes || printf no)"
printf 'SYSTEMCTL=%s\n' "$(command -v systemctl 2>/dev/null || true)"
printf 'SUDO=%s\n' "$(sudo -n true >/dev/null 2>&1 && printf yes || printf no)"
printf 'CADDY=%s\n' "$(command -v caddy 2>/dev/null || true)"
printf 'APT=%s\n' "$(command -v apt-get 2>/dev/null || true)"
printf 'DNF=%s\n' "$(command -v dnf 2>/dev/null || true)"
printf 'YUM=%s\n' "$(command -v yum 2>/dev/null || true)"
printf 'CURL=%s\n' "$(command -v curl 2>/dev/null || true)"
printf 'WGET=%s\n' "$(command -v wget 2>/dev/null || true)"
printf 'TAR=%s\n' "$(command -v tar 2>/dev/null || true)"
printf 'SHA256SUM=%s\n' "$(command -v sha256sum 2>/dev/null || true)"
printf 'BASE64=%s\n' "$(command -v base64 2>/dev/null || true)"
`

export interface SshResult {
  code: number
  stdout: string
  stderr: string
}

export type SshRunner = (sshHost: string, remoteCommand: string, script: string, timeoutMs: number) => Promise<SshResult>

interface RelayServerProbe {
  arch: 'x64' | 'arm64'
  nodeSha256: string
  privilege: 'root' | 'sudo'
}

export interface RelayDeployOptions {
  bundlePath: string
  relayPort?: number
  run?: SshRunner
  verify?: (url: string) => Promise<{ ok: true } | { ok: false; error: string }>
}

export function isValidRelaySshHost(host: string): boolean {
  return SSH_HOST_PATTERN.test(host)
}

export function normalizeRelayDeployDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.trim().toLowerCase()
  if (text.startsWith('https://')) text = text.slice('https://'.length)
  text = text.replace(/\/+$/, '')
  if (!text || text.length > 253 || text.endsWith('.')) return null
  if (/[\s/:?#@]/.test(text)) return null
  if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) return null
  const labels = text.split('.')
  if (labels.length < 2) return null
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null
  return text
}

export function normalizeRelayDeployInput(input: unknown): PeerRelayDeployRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Relay deploy request must be an object')
  const raw = input as Record<string, unknown>
  const sshHost = typeof raw.sshHost === 'string' ? raw.sshHost.trim() : ''
  if (!isValidRelaySshHost(sshHost)) {
    throw new Error('Invalid SSH host: use an alias from ~/.ssh/config or user@host')
  }
  const domain = normalizeRelayDeployDomain(raw.domain)
  if (!domain) throw new Error('Public domain is invalid; use a hostname such as relay.example.com')
  const mobilePort = raw.mobilePort === undefined ? 19480 : raw.mobilePort
  if (typeof mobilePort !== 'number' || !Number.isInteger(mobilePort) || mobilePort < 1024 || mobilePort > 65535) {
    throw new Error('Mobile sync server port must be between 1024 and 65535')
  }
  return { sshHost, domain, mobilePort }
}

const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** Reads host aliases shown in the deploy picker. Wildcard/negated entries are ignored. */
export function parseRelaySshConfig(text: string): PeerRelayServer[] {
  const blocks: Array<{ aliases: string[]; hostName: string; user: string | null; port: number | null }> = []
  let current: { aliases: string[]; hostName: string; user: string | null; port: number | null } | null = null

  const flush = () => {
    if (current && current.aliases.length) blocks.push(current)
    current = null
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const match = /^(\S+)\s+(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (key === 'host') {
      flush()
      const aliases = value
        .split(/\s+/)
        .filter((alias) => isValidRelaySshHost(alias) && !alias.includes('*') && !alias.includes('?'))
      current = { aliases: [...new Set(aliases)], hostName: '', user: null, port: null }
      continue
    }
    if (!current) continue
    if (key === 'hostname') current.hostName = value
    else if (key === 'user') current.user = value || null
    else if (key === 'port') {
      const parsed = Number(value)
      current.port = Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null
    }
  }
  flush()

  const servers = new Map<string, PeerRelayServer>()
  for (const block of blocks) {
    const named = block.aliases.filter((alias) => !IPV4_PATTERN.test(alias))
    const aliases = named.length ? named : block.aliases
    for (const alias of aliases) {
      const existing = servers.get(alias)
      servers.set(alias, {
        alias,
        host: block.hostName || existing?.host || alias,
        user: existing?.user ?? block.user,
        port: existing?.port ?? block.port
      })
    }
  }
  return [...servers.values()]
}

export async function listRelayDeployServers(configPath = join(homedir(), '.ssh', 'config')): Promise<PeerRelayServer[]> {
  try {
    return parseRelaySshConfig(await readFile(configPath, 'utf8'))
  } catch {
    return []
  }
}

export async function probePeerSyncRelayServer(
  input: unknown,
  options: { run?: SshRunner } = {}
): Promise<PeerRelayServerProbeResult> {
  const sshHost = typeof input === 'string' ? input.trim() : ''
  if (!isValidRelaySshHost(sshHost)) {
    return { ok: false, error: 'Invalid SSH host: use an alias from ~/.ssh/config or user@host' }
  }
  try {
    const run = options.run ?? runSsh
    const result = await run(sshHost, 'sh -s', PROBE_SCRIPT, PROBE_TIMEOUT_MS)
    if (result.code !== 0) {
      return { ok: false, error: `Could not connect over SSH: ${lastLine(result.stderr) || `exit ${result.code}`}` }
    }
    const values = parseKeyValues(result.stdout)
    const probe = parseProbe(result.stdout)
    return {
      ok: true,
      arch: probe.arch,
      privilege: probe.privilege,
      caddy: values.get('CADDY') ? 'installed' : 'installable'
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function runSsh(
  sshHost: string,
  remoteCommand: string,
  script: string,
  timeoutMs: number
): Promise<SshResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH_BIN, [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '--',
      sshHost,
      remoteCommand
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 1_000).unref()
    }, timeoutMs)
    const finish = (result: SshResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_CHARS - stdout.length)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_CHARS - stderr.length)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      finish({
        code: timedOut ? -1 : code ?? -1,
        stdout,
        stderr: timedOut ? `${stderr}\nSSH command timed out after ${timeoutMs}ms` : stderr
      })
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(script)
  })
}

function parseKeyValues(output: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (match) values.set(match[1]!, match[2]!)
  }
  return values
}

function parseProbe(stdout: string): RelayServerProbe {
  const values = parseKeyValues(stdout)
  const os = values.get('OS') ?? ''
  if (os !== 'Linux') throw new Error(`Server must run Linux (found ${os || 'unknown'})`)
  const arch = values.get('ARCH') ?? ''
  const nodeArch = arch === 'x86_64' ? 'x64' : arch === 'aarch64' || arch === 'arm64' ? 'arm64' : null
  if (!nodeArch) throw new Error(`Unsupported server architecture: ${arch || 'unknown'}`)
  if (values.get('SYSTEMD') !== 'yes' || !values.get('SYSTEMCTL')) throw new Error('Server must use systemd')
  if (values.get('ROOT') !== 'yes' && values.get('SUDO') !== 'yes') {
    throw new Error('SSH login needs root or passwordless sudo')
  }
  if (!values.get('CURL') && !values.get('WGET')) throw new Error('Server needs curl or wget to download Node.js')
  if (!values.get('TAR') || !values.get('SHA256SUM') || !values.get('BASE64')) {
    throw new Error('Server needs tar, sha256sum, and base64')
  }
  if (!values.get('CADDY') && !values.get('APT') && !values.get('DNF') && !values.get('YUM')) {
    throw new Error('Server needs Caddy or apt/dnf/yum to install it')
  }
  return {
    arch: nodeArch,
    nodeSha256: NODE_SHA256[nodeArch],
    privilege: values.get('ROOT') === 'yes' ? 'root' : 'sudo'
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function wrapBase64(base64: string): string {
  return base64.replace(/.{1,76}/g, '$&\n').trimEnd()
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

export function buildInstallScript(options: {
  domain: string
  relayPort: number
  mobilePort: number
  nodeArch: 'x64' | 'arm64'
  nodeSha256: string
  bundleBase64: string
}): string {
  const domainPattern = escapeRegExp(options.domain)
  const bundle = wrapBase64(options.bundleBase64)
  return String.raw`set -eu
INSTALL_DIR=/opt/link-peersync-relay
SERVICE_NAME=link-peersync-relay
RELAY_USER=link-relay
CADDYFILE=/etc/caddy/Caddyfile
DOMAIN=${shellQuote(options.domain)}
DOMAIN_PATTERN=${shellQuote(domainPattern)}
PORT=${options.relayPort}
MOBILE_PORT=${options.mobilePort}
NODE_VERSION=${NODE_VERSION}
NODE_ARCH=${shellQuote(options.nodeArch)}
NODE_SHA256=${shellQuote(options.nodeSha256)}
TMP_DIR="$(mktemp -d)"
CADDY_BACKUP=""

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

fail() {
  printf 'LINK_DEPLOY_ERROR=%s\n' "$1" >&2
  exit 1
}

if [ "$(uname -s)" != "Linux" ]; then fail "UNSUPPORTED_OS"; fi

if ! id "$RELAY_USER" >/dev/null 2>&1; then
  NOLOGIN="$(command -v nologin 2>/dev/null || printf /bin/false)"
  useradd --system --home-dir "$INSTALL_DIR" --shell "$NOLOGIN" "$RELAY_USER" || fail "USER_CREATE_FAILED"
fi
install -d -o "$RELAY_USER" -g "$RELAY_USER" -m 0750 "$INSTALL_DIR"

base64 -d > "$INSTALL_DIR/relay.mjs.new" <<'LINK_RELAY_BUNDLE'
${bundle}
LINK_RELAY_BUNDLE
mv -f "$INSTALL_DIR/relay.mjs.new" "$INSTALL_DIR/relay.mjs"
chown "$RELAY_USER:$RELAY_USER" "$INSTALL_DIR/relay.mjs"
chmod 0640 "$INSTALL_DIR/relay.mjs"

install_node() {
  TARBALL="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.gz"
  PRIMARY="https://nodejs.org/dist/v$NODE_VERSION/$TARBALL"
  MIRROR="https://cdn.npmmirror.com/binaries/node/v$NODE_VERSION/$TARBALL"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$PRIMARY" -o "$TMP_DIR/$TARBALL" || curl -fsSL "$MIRROR" -o "$TMP_DIR/$TARBALL" || return 1
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$TMP_DIR/$TARBALL" "$PRIMARY" || wget -qO "$TMP_DIR/$TARBALL" "$MIRROR" || return 1
  else
    return 1
  fi
  printf '%s  %s\n' "$NODE_SHA256" "$TMP_DIR/$TARBALL" | sha256sum -c - >/dev/null || return 1
  rm -rf "$INSTALL_DIR/node.new"
  mkdir -p "$INSTALL_DIR/node.new"
  tar -xzf "$TMP_DIR/$TARBALL" -C "$INSTALL_DIR/node.new" --strip-components=1 || return 1
  rm -rf "$INSTALL_DIR/node"
  mv "$INSTALL_DIR/node.new" "$INSTALL_DIR/node"
  chown -R "$RELAY_USER:$RELAY_USER" "$INSTALL_DIR/node"
}

NODE_BIN="$INSTALL_DIR/node/bin/node"
if [ ! -x "$NODE_BIN" ] || [ "$("$NODE_BIN" --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  install_node || fail "NODE_DOWNLOAD_FAILED"
fi

cat > "/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=Link PeerSync relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RELAY_USER
Group=$RELAY_USER
WorkingDirectory=$INSTALL_DIR
Environment=HOST=127.0.0.1
Environment=PORT=$PORT
Environment=RELAY_TRUST_PROXY=1
ExecStart=$NODE_BIN $INSTALL_DIR/relay.mjs
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
MemoryMax=256M

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME" || fail "RELAY_START_FAILED"
sleep 1
systemctl is-active --quiet "$SERVICE_NAME" || fail "RELAY_START_FAILED"

if ! command -v caddy >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq || fail "CADDY_INSTALL_FAILED"
    apt-get install -y -qq caddy || fail "CADDY_INSTALL_FAILED"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y caddy || fail "CADDY_INSTALL_FAILED"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y caddy || fail "CADDY_INSTALL_FAILED"
  else
    fail "CADDY_INSTALL_UNSUPPORTED"
  fi
fi
systemctl cat caddy.service >/dev/null 2>&1 || fail "CADDY_SERVICE_MISSING"

if [ -f "$CADDYFILE" ]; then
  CADDY_BACKUP="$TMP_DIR/Caddyfile.backup"
  cp -a "$CADDYFILE" "$CADDY_BACKUP"
fi
if [ -f "$CADDYFILE" ]; then
  awk 'BEGIN { skip=0 } /^# BEGIN Link PeerSync relay$/ { skip=1; next } /^# END Link PeerSync relay$/ { skip=0; next } !skip { print }' "$CADDYFILE" > "$TMP_DIR/Caddyfile.new"
else
  : > "$TMP_DIR/Caddyfile.new"
fi

if grep -Ev '^[[:space:]]*#' "$TMP_DIR/Caddyfile.new" | grep -Eq "(^|[[:space:],])$DOMAIN_PATTERN([[:space:]]*,|[[:space:]]*\{)"; then
  fail "DOMAIN_CONFLICT"
fi

cat >> "$TMP_DIR/Caddyfile.new" <<'CADDY'
# BEGIN Link PeerSync relay
${options.domain} {
  handle /api/mobile/v1/* {
    header Cache-Control no-store
    reverse_proxy 127.0.0.1:${options.mobilePort}
  }
  handle /peer-sync-relay/v1 {
    reverse_proxy 127.0.0.1:${options.relayPort}
  }
  respond 404
}
# END Link PeerSync relay
CADDY

install -d -m 0755 "$(dirname "$CADDYFILE")"
install -m 0644 "$TMP_DIR/Caddyfile.new" "$CADDYFILE"

if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >"$TMP_DIR/caddy-validate.log" 2>&1; then
  if [ -n "$CADDY_BACKUP" ]; then cp -a "$CADDY_BACKUP" "$CADDYFILE"; else rm -f "$CADDYFILE"; fi
  cat "$TMP_DIR/caddy-validate.log" >&2
  fail "CADDY_CONFIG_INVALID"
fi

systemctl enable caddy >/dev/null 2>&1 || true
if systemctl is-active --quiet caddy; then
  systemctl reload caddy || systemctl restart caddy || fail "CADDY_RELOAD_FAILED"
else
  systemctl start caddy || fail "CADDY_START_FAILED"
fi

printf 'LINK_DEPLOY_OK\n'
`
}

function lastLine(text: string): string {
  return text.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
}

function formatInstallError(result: SshResult): string {
  const code = /LINK_DEPLOY_ERROR=([A-Z_]+)/.exec(result.stderr)?.[1]
  const messages: Record<string, string> = {
    UNSUPPORTED_OS: 'Server must run Linux',
    USER_CREATE_FAILED: 'Could not create the relay service user',
    NODE_DOWNLOAD_FAILED: 'Could not download and verify Node.js on the server',
    RELAY_START_FAILED: 'The relay service failed to start on the server',
    CADDY_INSTALL_FAILED: 'Could not install Caddy on the server',
    CADDY_INSTALL_UNSUPPORTED: 'Install Caddy manually; this server has no supported package manager',
    CADDY_SERVICE_MISSING: 'Caddy is installed but has no caddy.service systemd unit',
    DOMAIN_CONFLICT: 'This domain already has a site in /etc/caddy/Caddyfile',
    CADDY_CONFIG_INVALID: 'Caddy rejected the new configuration; the previous config was restored',
    CADDY_RELOAD_FAILED: 'Caddy could not reload the new configuration',
    CADDY_START_FAILED: 'Caddy could not start with the new configuration'
  }
  if (code && messages[code]) return messages[code]
  return lastLine(result.stderr) || `Deployment failed (exit ${result.code})`
}

async function verifyRelayWebSocket(url: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS
  let lastError = 'HTTPS check failed'
  while (Date.now() < deadline) {
    const checked = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      const ws = new WebSocket(url, { handshakeTimeout: 5_000 })
      let settled = false
      const finish = (result: { ok: true } | { ok: false; error: string }) => {
        if (settled) return
        settled = true
        ws.terminate()
        resolve(result)
      }
      const timer = setTimeout(() => finish({ ok: false, error: 'timed out waiting for relay challenge' }), 6_000)
      ws.once('message', (data) => {
        clearTimeout(timer)
        try {
          const message = JSON.parse(data.toString()) as { type?: string }
          if (message.type === 'relay.challenge') finish({ ok: true })
          else finish({ ok: false, error: 'unexpected relay response' })
        } catch {
          finish({ ok: false, error: 'invalid relay response' })
        }
      })
      ws.once('error', (error) => {
        clearTimeout(timer)
        finish({ ok: false, error: error.message })
      })
      ws.once('close', () => {
        clearTimeout(timer)
        finish({ ok: false, error: 'connection closed before relay challenge' })
      })
    })
    if (checked.ok) return checked
    lastError = checked.error
    await new Promise((resolve) => setTimeout(resolve, 1_500))
  }
  return { ok: false, error: lastError }
}

export async function deployPeerSyncRelay(
  input: unknown,
  options: RelayDeployOptions
): Promise<PeerRelayDeployResult> {
  try {
    const request = normalizeRelayDeployInput(input)
    const run = options.run ?? runSsh
    const probeResult = await run(request.sshHost, 'sh -s', PROBE_SCRIPT, PROBE_TIMEOUT_MS)
    if (probeResult.code !== 0) {
      return { ok: false, error: `Could not connect over SSH: ${lastLine(probeResult.stderr) || `exit ${probeResult.code}`}` }
    }
    const probe = parseProbe(probeResult.stdout)
    const bundle = await readFile(options.bundlePath)
    if (bundle.length === 0) return { ok: false, error: 'Relay deploy bundle is empty' }
    const relayPort = options.relayPort ?? PEER_SYNC_RELAY_DEFAULT_PORT
    const script = buildInstallScript({
      domain: request.domain,
      relayPort,
      mobilePort: request.mobilePort ?? 19480,
      nodeArch: probe.arch,
      nodeSha256: probe.nodeSha256,
      bundleBase64: bundle.toString('base64')
    })
    const remoteCommand = probe.privilege === 'root' ? 'sh -s' : 'sudo -n sh -s'
    const installResult = await run(request.sshHost, remoteCommand, script, INSTALL_TIMEOUT_MS)
    if (installResult.code !== 0 || !installResult.stdout.includes('LINK_DEPLOY_OK')) {
      return { ok: false, error: formatInstallError(installResult) }
    }
    const url = `wss://${request.domain}${RELAY_PATH}`
    const verify = options.verify ?? verifyRelayWebSocket
    const checked = await verify(url)
    if (!checked.ok) return { ok: false, error: `Relay installed, but HTTPS verification failed: ${checked.error}` }
    return { ok: true, url }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
