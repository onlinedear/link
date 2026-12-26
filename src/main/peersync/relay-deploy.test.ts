import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildInstallScript,
  deployPeerSyncRelay,
  normalizeRelayDeployDomain,
  normalizeRelayDeployInput,
  parseRelaySshConfig,
  probePeerSyncRelayServer,
  type SshResult
} from './relay-deploy'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function bundleFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-deploy-'))
  dirs.push(dir)
  const path = join(dir, 'relay.mjs')
  writeFileSync(path, 'console.log("relay")\n')
  return path
}

const PROBE = [
  'OS=Linux',
  'ARCH=x86_64',
  'ROOT=no',
  'SYSTEMD=yes',
  'SYSTEMCTL=/bin/systemctl',
  'SUDO=yes',
  'CADDY=',
  'APT=/usr/bin/apt-get',
  'DNF=',
  'YUM=',
  'CURL=/usr/bin/curl',
  'WGET=',
  'TAR=/bin/tar',
  'SHA256SUM=/usr/bin/sha256sum',
  'BASE64=/usr/bin/base64'
].join('\n')

describe('PeerSync relay deployment', () => {
  it('normalizes domains and rejects unsafe inputs', () => {
    expect(normalizeRelayDeployDomain('https://Relay.Example.com/')).toBe('relay.example.com')
    expect(normalizeRelayDeployDomain('relay.example.com')).toBe('relay.example.com')
    for (const invalid of ['', 'localhost', '127.0.0.1', 'relay.example.com:443', 'wss://relay.example.com', 'bad_domain.example.com', 'relay.example.com/path']) {
      expect(normalizeRelayDeployDomain(invalid), invalid).toBeNull()
    }
    expect(normalizeRelayDeployInput({ sshHost: 'my-vps', domain: 'relay.example.com' })).toEqual({
      sshHost: 'my-vps',
      domain: 'relay.example.com',
      mobilePort: 19480
    })
    expect(() => normalizeRelayDeployInput({ sshHost: '-oProxyCommand=bad', domain: 'relay.example.com' })).toThrow(/SSH host/)
  })

  it('generates shell-valid install script with managed Caddy block', () => {
    const script = buildInstallScript({
      domain: 'relay.example.com',
      relayPort: 38472,
      mobilePort: 19480,
      nodeArch: 'x64',
      nodeSha256: '1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd',
      bundleBase64: Buffer.from('console.log("relay")').toString('base64')
    })
    expect(script).toContain('# BEGIN Link PeerSync relay')
    expect(script).toContain('relay.example.com {')
    expect(script).toContain('handle /api/mobile/v1/*')
    expect(script).toContain('reverse_proxy 127.0.0.1:19480')
    expect(script).toContain('reverse_proxy 127.0.0.1:38472')
    expect(script).toContain('Environment=RELAY_TRUST_PROXY=1')
    expect(script).toContain('LINK_DEPLOY_OK')
    expect(script).toContain('DOMAIN_PATTERN=\'relay\\.example\\.com\'')
    const checked = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' })
    expect(checked.stderr).toBe('')
    expect(checked.status).toBe(0)
  })

  it('probes the server, installs through sudo, and verifies the public URL', async () => {
    const calls: Array<{ command: string; script: string; timeout: number }> = []
    const responses: SshResult[] = [
      { code: 0, stdout: PROBE, stderr: '' },
      { code: 0, stdout: 'LINK_DEPLOY_OK\n', stderr: '' }
    ]
    const verified: string[] = []
    const result = await deployPeerSyncRelay({ sshHost: 'my-vps', domain: 'https://Relay.Example.com/' }, {
      bundlePath: bundleFile(),
      run: async (_host, command, script, timeout) => {
        calls.push({ command, script, timeout })
        return responses.shift()!
      },
      verify: async (url) => {
        verified.push(url)
        return { ok: true }
      }
    })
    expect(result).toEqual({ ok: true, url: 'wss://relay.example.com/peer-sync-relay/v1' })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.command).toBe('sh -s')
    expect(calls[1]!.command).toBe('sudo -n sh -s')
    expect(calls[1]!.script).toContain('DOMAIN=\'relay.example.com\'')
    expect(verified).toEqual(['wss://relay.example.com/peer-sync-relay/v1'])
  })

  it('runs the install as root when the SSH user is root', async () => {
    const commands: string[] = []
    const result = await deployPeerSyncRelay({ sshHost: 'root@my-vps', domain: 'relay.example.com' }, {
      bundlePath: bundleFile(),
      run: async (_host, command) => {
        commands.push(command)
        return commands.length === 1
          ? { code: 0, stdout: PROBE.replace('ROOT=no', 'ROOT=yes'), stderr: '' }
          : { code: 0, stdout: 'LINK_DEPLOY_OK\n', stderr: '' }
      },
      verify: async () => ({ ok: true })
    })
    expect(result.ok).toBe(true)
    expect(commands[1]).toBe('sh -s')
  })

  it('reports probe and install failures without verifying the URL', async () => {
    let verified = false
    const badProbe = await deployPeerSyncRelay({ sshHost: 'my-vps', domain: 'relay.example.com' }, {
      bundlePath: bundleFile(),
      run: async () => ({ code: 0, stdout: PROBE.replace('OS=Linux', 'OS=Darwin'), stderr: '' }),
      verify: async () => {
        verified = true
        return { ok: true }
      }
    })
    expect(badProbe).toEqual({ ok: false, error: 'Server must run Linux (found Darwin)' })
    expect(verified).toBe(false)

    const responses: SshResult[] = [
      { code: 0, stdout: PROBE, stderr: '' },
      { code: 1, stdout: '', stderr: 'LINK_DEPLOY_ERROR=DOMAIN_CONFLICT\n' }
    ]
    const conflict = await deployPeerSyncRelay({ sshHost: 'my-vps', domain: 'relay.example.com' }, {
      bundlePath: bundleFile(),
      run: async () => responses.shift()!,
      verify: async () => {
        verified = true
        return { ok: true }
      }
    })
    expect(conflict).toEqual({ ok: false, error: 'This domain already has a site in /etc/caddy/Caddyfile' })
    expect(verified).toBe(false)
  })

  it('returns an error when the HTTPS check fails after install', async () => {
    const responses: SshResult[] = [
      { code: 0, stdout: PROBE, stderr: '' },
      { code: 0, stdout: 'LINK_DEPLOY_OK\n', stderr: '' }
    ]
    const result = await deployPeerSyncRelay({ sshHost: 'my-vps', domain: 'relay.example.com' }, {
      bundlePath: bundleFile(),
      run: async () => responses.shift()!,
      verify: async () => ({ ok: false, error: 'certificate not ready' })
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('HTTPS verification failed')
    expect(result).toEqual({
      ok: false,
      error: 'Relay installed, but HTTPS verification failed: certificate not ready'
    })
  })

  it('lists named SSH config hosts and resolves their connection target', () => {
    const servers = parseRelaySshConfig(`
      Include ~/.orbstack/ssh/config
      Host 47.238.231.111
        HostName 47.238.231.111
      Host 47.238.231.111
        User root
      Host 82.156.80.89 tx-ubuntu
        HostName 82.156.80.89
        User ubuntu
      Host steven-vps
        HostName 38.14.254.60
        User root
        Port 2022
      Host *.internal
        User ignored
    `)
    expect(servers).toEqual([
      { alias: '47.238.231.111', host: '47.238.231.111', user: 'root', port: null },
      { alias: 'tx-ubuntu', host: '82.156.80.89', user: 'ubuntu', port: null },
      { alias: 'steven-vps', host: '38.14.254.60', user: 'root', port: 2022 }
    ])
  })

  it('probes a server without installing anything', async () => {
    const calls: string[] = []
    const ready = await probePeerSyncRelayServer(' steven-vps ', {
      run: async (host, command) => {
        calls.push(`${host}:${command}`)
        return { code: 0, stdout: PROBE.replace('CADDY=', 'CADDY=/usr/bin/caddy'), stderr: '' }
      }
    })
    expect(ready).toEqual({ ok: true, arch: 'x64', privilege: 'sudo', caddy: 'installed' })
    expect(calls).toEqual(['steven-vps:sh -s'])

    const unavailable = await probePeerSyncRelayServer('root@missing.example.com', {
      run: async () => ({ code: 255, stdout: '', stderr: 'ssh: Could not resolve hostname' })
    })
    expect(unavailable).toEqual({ ok: false, error: 'Could not connect over SSH: ssh: Could not resolve hostname' })
    expect(await probePeerSyncRelayServer('-oProxyCommand=bad')).toEqual({
      ok: false,
      error: 'Invalid SSH host: use an alias from ~/.ssh/config or user@host'
    })
  })
})
