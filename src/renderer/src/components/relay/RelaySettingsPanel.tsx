import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useEffect, useState, type ReactNode } from 'react'
import { Check, CircleAlert, Cloud, Info, LoaderCircle, Monitor, Plus, Server } from 'lucide-react'
import {
  LINK_MOBILE_RELAY_CONFIG,
  type MobileSyncStateView
} from '@shared/mobileSync'
import {
  PEER_SYNC_OFFICIAL_RELAY_URL,
  PEER_SYNC_RELAY_DEFAULT_PORT,
  isValidPeerRelayPort,
  type PeerRelayServer,
  type PeerRelayServerProbeResult,
  type PeerSyncStateView
} from '@shared/peerSync'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { TextInput } from '@/components/ui/Field'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { usePeerSyncState } from '@/services/peerSyncBridge'

const MANUAL_SERVER = '__manual__'
const DEPLOYED_RELAY_KEY = 'link.relay.deployed.v1'
const SSH_HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/

type ConnectionLine = 'official' | 'local' | 'deployed'
type StatusTone = 'ok' | 'warn' | 'muted' | 'error'
type DeployStep = 1 | 2 | 3

interface DeployedRelay {
  sshHost: string
  domain: string
  url: string
}

function readStoredDeployment(): DeployedRelay | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = JSON.parse(window.localStorage.getItem(DEPLOYED_RELAY_KEY) ?? 'null') as Partial<DeployedRelay> | null
    if (!raw || typeof raw.sshHost !== 'string' || typeof raw.domain !== 'string' || typeof raw.url !== 'string') return null
    return { sshHost: raw.sshHost, domain: raw.domain, url: raw.url }
  } catch {
    return null
  }
}

function storeDeployment(value: DeployedRelay): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(DEPLOYED_RELAY_KEY, JSON.stringify(value))
  } catch {
    /* The active config still works without this UI hint. */
  }
}

function originFromWss(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'wss:' ? `https://${url.host}` : ''
  } catch {
    return ''
  }
}

function originFromPublicUrl(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.origin : ''
  } catch {
    return ''
  }
}

function domainFromWss(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'wss:' ? url.hostname.toLowerCase() : ''
  } catch {
    return ''
  }
}

function normalizeDeployDomain(raw: string): string | null {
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

function mobileStatusLine(state: MobileSyncStateView | null): { text: string; tone: StatusTone } {
  const relay = state?.relay
  if (!relay || (relay.mode !== 'server' && relay.mode !== 'official')) {
    return { text: desktopCopy("仅同一网络内的手机能连上", "Only phones on the same network can connect"), tone: 'muted' }
  }
  if (!state?.running) {
    return { text: desktopCopy("同步服务未运行，隧道未建立", "Sync is off, so the tunnel is down"), tone: 'muted' }
  }
  if (relay.status === 'connecting') return { text: desktopCopy("正在连接服务器…", "Connecting to the server…"), tone: 'warn' }
  if (relay.status === 'error') {
    return { text: relay.error || desktopCopy("隧道断开，稍后自动重连", "Tunnel dropped; retrying automatically"), tone: 'error' }
  }
  if (relay.status === 'up' && relay.verified) return { text: desktopCopy("已连接", "Connected"), tone: 'ok' }
  if (relay.status === 'up') {
    return {
      text: relay.error || desktopCopy("隧道已建立，正在验证公网地址…", "Tunnel is up; checking the public address…"),
      tone: relay.error ? 'error' : 'warn'
    }
  }
  return { text: desktopCopy("未连接", "Not connected"), tone: 'muted' }
}

function peerStatusTone(relay: PeerSyncStateView['relay'] | undefined, running: boolean | undefined): StatusTone {
  if (!relay || !relay.enabled || running === false) return 'muted'
  if (relay.status === 'connecting') return 'warn'
  if (relay.status === 'registered') return 'ok'
  if (relay.status === 'error') return 'error'
  return 'muted'
}

function liveTone(tones: StatusTone[]): StatusTone {
  if (tones.includes('error')) return 'error'
  if (tones.includes('warn')) return 'warn'
  return tones.includes('ok') ? 'ok' : 'muted'
}

function relayServerLabel(server: PeerRelayServer): string {
  const user = server.user ? `${server.user}@` : ''
  const port = server.port && server.port !== 22 ? `:${server.port}` : ''
  const target = `${user}${server.host}${port}`
  return server.alias === server.host ? target : `${server.alias} · ${target}`
}

function relayErrorText(raw: string): string {
  const text = raw.replace(/^Error invoking remote method ['"](?:botark|bothub):[^'"]+['"]:\s*(?:Error:\s*)?/, '').trim()
  const sshConnect = /^Could not connect over SSH: ([\s\S]+)$/.exec(text)
  if (sshConnect) return desktopCopy("无法通过 SSH 连接服务器：{0}", "Could not connect over SSH: {0}", [sshConnect[1]])
  const linux = /^Server must run Linux \(found (.+)\)$/.exec(text)
  if (linux) return desktopCopy("服务器需要运行 Linux（检测到 {0}）", "Server must run Linux (found {0})", [linux[1]])
  const arch = /^Unsupported server architecture: (.+)$/.exec(text)
  if (arch) return desktopCopy("不支持的服务器架构：{0}", "Unsupported server architecture: {0}", [arch[1]])
  const verify = /^Relay installed, but HTTPS verification failed: ([\s\S]+)$/.exec(text)
  if (verify) return desktopCopy("中转已安装，但 HTTPS 验证失败：{0}", "Relay installed, but HTTPS verification failed: {0}", [verify[1]])
  if (text === 'Another relay deployment is already running') return desktopCopy("另一个部署任务正在进行", "Another relay deployment is already running")
  if (text === 'Relay deploy bundle is missing; rebuild Link.') return desktopCopy("缺少中转部署包，请重新构建 Link。", "Relay deploy bundle is missing; rebuild Link.")
  if (text === 'Server must use systemd') return desktopCopy("服务器需要使用 systemd", "Server must use systemd")
  if (text === 'SSH login needs root or passwordless sudo') return desktopCopy("SSH 登录需要 root 权限或免密 sudo", "SSH login needs root or passwordless sudo")
  if (text === 'Server needs curl or wget to download Node.js') return desktopCopy("服务器需要 curl 或 wget 来下载 Node.js", "Server needs curl or wget to download Node.js")
  if (text === 'Server needs tar, sha256sum, and base64') return desktopCopy("服务器需要 tar、sha256sum 和 base64", "Server needs tar, sha256sum, and base64")
  if (text === 'Server needs Caddy or apt/dnf/yum to install it') return desktopCopy("服务器需要安装 Caddy，或提供 apt/dnf/yum 自动安装", "Server needs Caddy or apt/dnf/yum to install it")
  if (text === 'Could not create the relay service user') return desktopCopy("无法创建中转服务用户", "Could not create the relay service user")
  if (text === 'Could not download and verify Node.js on the server') return desktopCopy("无法在服务器上下载并校验 Node.js", "Could not download and verify Node.js on the server")
  if (text === 'The relay service failed to start on the server') return desktopCopy("服务器上的中转服务启动失败", "The relay service failed to start on the server")
  if (text === 'Could not install Caddy on the server') return desktopCopy("无法在服务器上安装 Caddy", "Could not install Caddy on the server")
  if (text === 'Install Caddy manually; this server has no supported package manager') return desktopCopy("请手动安装 Caddy；这台服务器没有受支持的包管理器", "Install Caddy manually; this server has no supported package manager")
  if (text === 'Caddy is installed but has no caddy.service systemd unit') return desktopCopy("Caddy 已安装，但没有 caddy.service", "Caddy is installed but has no caddy.service systemd unit")
  if (text === 'This domain already has a site in /etc/caddy/Caddyfile') return desktopCopy("这个域名已在服务器 Caddyfile 中配置，不能重复部署", "This domain already has a site in /etc/caddy/Caddyfile")
  if (text === 'Caddy rejected the new configuration; the previous config was restored') return desktopCopy("Caddy 拒绝了新配置，已恢复原配置", "Caddy rejected the new configuration; the previous config was restored")
  if (text === 'Caddy could not reload the new configuration') return desktopCopy("Caddy 无法重新加载新配置", "Caddy could not reload the new configuration")
  if (text === 'Caddy could not start with the new configuration') return desktopCopy("Caddy 无法使用新配置启动", "Caddy could not start with the new configuration")
  if (text === 'Invalid SSH host: use an alias from ~/.ssh/config or user@host') return desktopCopy("SSH 主机无效，请使用 ~/.ssh/config 中的别名或 user@host", "Invalid SSH host: use an alias from ~/.ssh/config or user@host")
  if (text === 'Public domain is invalid; use a hostname such as relay.example.com') return desktopCopy("访问域名无效，请填写类似 relay.example.com 的域名", "Public domain is invalid; use a hostname such as relay.example.com")
  if (text === 'Relay URL is required') return desktopCopy("需要填写中继地址", "Relay URL is required")
  if (text === 'Official relay URL is invalid') return desktopCopy("官方中转地址无效", "Official relay URL is invalid")
  if (text === 'Official relay must use https://link.cn.com') return desktopCopy("官方中转必须使用 https://link.cn.com", "Official relay must use https://link.cn.com")
  if (text === 'Official relay URL must use https://link.cn.com/m/<session>') return desktopCopy("官方中转地址必须使用 https://link.cn.com/m/<session>", "Official relay URL must use https://link.cn.com/m/<session>")
  if (text === 'Official relay URL does not match its tunnel token') return desktopCopy("官方中转地址与隧道令牌不匹配", "Official relay URL does not match its tunnel token")
  if (text === 'Official relay tunnel token is invalid') return desktopCopy("官方中转隧道令牌无效", "Official relay tunnel token is invalid")
  return text || desktopCopy("操作失败", "Request failed")
}

function StepIndicator({ step }: { step: DeployStep }) {
  const items: Array<{ value: DeployStep; label: string }> = [
    { value: 1, label: desktopCopy("选择服务器", "Choose server") },
    { value: 2, label: desktopCopy("部署", "Deploy") },
    { value: 3, label: desktopCopy("完成", "Done") }
  ]
  return (
    <div className="flex items-center gap-1.5 pr-1 text-[11.5px] text-ink-muted">
      {items.map((item, index) => {
        const current = item.value === step
        const done = item.value < step
        return (
          <div key={item.value} className="flex items-center gap-1.5">
            {index > 0 && <span className="h-px w-4 bg-line-strong" aria-hidden />}
            <span className={cn(
              'flex size-[18px] items-center justify-center rounded-full text-[10px] font-semibold',
              current || done ? 'bg-ink text-surface' : 'border border-line-strong text-ink-muted'
            )}>
              {done ? <Check className="size-3" aria-hidden /> : item.value}
            </span>
            <span className={cn('hidden whitespace-nowrap sm:inline', current && 'font-medium text-ink')}>{item.label}</span>
          </div>
        )
      })}
    </div>
  )
}

function ConnectionRow({
  selected,
  disabled,
  onSelect,
  icon,
  title,
  description,
  badge,
  statusTone
}: {
  selected: boolean
  disabled: boolean
  onSelect: () => void
  icon: ReactNode
  title: string
  description: string
  badge?: string
  statusTone: StatusTone
}) {
  return (
    <label className={cn(
      'flex cursor-pointer items-start gap-3 px-5 py-4 transition-colors',
      selected ? 'bg-main/65' : 'bg-surface hover:bg-hover/35',
      disabled && 'cursor-default opacity-65'
    )}>
      <input
        type="radio"
        className="sr-only"
        checked={selected}
        disabled={disabled}
        onChange={onSelect}
      />
      <span className={cn(
        'mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full border-2 transition-colors',
        selected ? 'border-ink' : 'border-line-strong'
      )}>
        {selected && <span className="size-2 rounded-full bg-ink" />}
      </span>
      <span className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center', selected ? 'text-ink' : 'text-ink-secondary')}>
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13.5px] font-semibold text-ink">{title}</span>
            {badge && (
              <span className="rounded-full border border-line/80 bg-surface px-1.5 py-0.5 text-[10.5px] font-normal text-ink-secondary">
                {badge}
              </span>
            )}
            <span
              aria-hidden
              className={cn(
                'size-1.5 rounded-full',
                statusTone === 'ok' && 'bg-status-online',
                statusTone === 'warn' && 'bg-status-attention',
                statusTone === 'error' && 'bg-status-error',
                statusTone === 'muted' && 'bg-line-strong'
              )}
            />
          </span>
          <span className="mt-1 block text-[12px] leading-[17px] text-ink-secondary">{description}</span>
        </span>
      </span>
    </label>
  )
}

export function RelaySettingsPanel() {
  useDesktopLocale()
  const peerState = usePeerSyncState()
  const [mobileState, setMobileState] = useState<MobileSyncStateView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [localPort, setLocalPort] = useState(String(peerState?.relay.localPort ?? PEER_SYNC_RELAY_DEFAULT_PORT))
  const [storedDeployment, setStoredDeployment] = useState<DeployedRelay | null>(() => readStoredDeployment())

  const [deployOpen, setDeployOpen] = useState(false)
  const [deployStep, setDeployStep] = useState<DeployStep>(1)
  const [servers, setServers] = useState<PeerRelayServer[]>([])
  const [serversLoading, setServersLoading] = useState(false)
  const [serverChoice, setServerChoice] = useState('')
  const [manualHost, setManualHost] = useState('')
  const [domainInput, setDomainInput] = useState('')
  const [probe, setProbe] = useState<PeerRelayServerProbeResult | null>(null)
  const [probeBusy, setProbeBusy] = useState(false)
  const [deploying, setDeploying] = useState(false)
  const [deployError, setDeployError] = useState<string>()
  const [deployedResult, setDeployedResult] = useState<DeployedRelay | null>(null)

  useEffect(() => {
    const mobile = getBridge()?.mobileSync
    if (!mobile) return
    let alive = true
    void mobile.getState().then((next) => {
      if (alive) setMobileState(next)
    }).catch(() => undefined)
    const stop = mobile.onStateChanged((next) => setMobileState(next))
    return () => {
      alive = false
      stop()
    }
  }, [])

  const peerRelay = peerState?.relay
  const mobileRelay = mobileState?.relay
  const peerBridge = getBridge()?.peerSync
  const mobileBridge = getBridge()?.mobileSync

  useEffect(() => {
    if (peerRelay) setLocalPort(String(peerRelay.localPort))
  }, [peerRelay?.localPort])

  const deployedPeerUrl = peerRelay?.selfHostedUrl && peerRelay.selfHostedUrl !== PEER_SYNC_OFFICIAL_RELAY_URL
    ? peerRelay.selfHostedUrl
    : null
  const mobileDeployedOrigin = originFromPublicUrl(mobileRelay?.publicUrl)
  const mobileMatchesDeployed = Boolean(
    deployedPeerUrl &&
    mobileRelay?.mode === 'server' &&
    mobileDeployedOrigin &&
    mobileDeployedOrigin === originFromWss(deployedPeerUrl)
  )
  const deployedRelay: DeployedRelay | null = deployedPeerUrl
    ? {
        sshHost: storedDeployment?.url === deployedPeerUrl
          ? storedDeployment.sshHost
          : mobileMatchesDeployed
            ? mobileRelay?.sshHost ?? ''
            : '',
        domain: storedDeployment?.url === deployedPeerUrl
          ? storedDeployment.domain
          : domainFromWss(deployedPeerUrl),
        url: deployedPeerUrl
      }
    : null

  const activeLocal = Boolean(peerRelay?.enabled && peerRelay.mode === 'local')
  const activeDeployed = Boolean(peerRelay?.enabled && peerRelay.mode === 'self-hosted' && deployedPeerUrl)
  const activeLine: ConnectionLine = activeLocal ? 'local' : activeDeployed ? 'deployed' : 'official'
  const mobileLine = mobileStatusLine(mobileState)
  const peerTone = peerStatusTone(peerRelay, peerState?.running)
  const officialTone = liveTone([peerTone, mobileLine.tone])
  const localTone = peerTone
  const deployedTone = liveTone([peerTone, mobileLine.tone])
  const localPortNumber = Number(localPort)
  const localPortValid = isValidPeerRelayPort(localPortNumber)
  const safeLocalPort = localPortValid
    ? localPortNumber
    : peerRelay?.localPort ?? PEER_SYNC_RELAY_DEFAULT_PORT

  const server = servers.find((item) => item.alias === serverChoice) ?? null
  const sshHost = serverChoice === MANUAL_SERVER ? manualHost.trim() : serverChoice.trim()
  const sshHostValid = SSH_HOST_PATTERN.test(sshHost)
  const normalizedDomain = normalizeDeployDomain(domainInput)
  const domainTouched = domainInput.trim().length > 0
  const domainInvalid = domainTouched && !normalizedDomain
  const canStartDeploy = Boolean(peerBridge)
    && Boolean(sshHostValid)
    && Boolean(normalizedDomain)
    && probe?.ok === true
    && !probeBusy
    && !deploying

  const serverOptions = [
    ...servers.map((item) => ({ value: item.alias, label: relayServerLabel(item) })),
    { value: MANUAL_SERVER, label: desktopCopy("手动填写 SSH 主机…", "Enter an SSH host manually…") }
  ]

  useEffect(() => {
    if (!deployOpen || deployStep !== 1) return
    if (!sshHost || !sshHostValid) {
      setProbe(null)
      setProbeBusy(false)
      return
    }
    let alive = true
    setProbe(null)
    setProbeBusy(true)
    setDeployError(undefined)
    const timer = setTimeout(() => {
      void peerBridge?.probeRelayServer(sshHost).then((next) => {
        if (alive) setProbe(next)
      }).catch((err) => {
        if (alive) setProbe({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }).finally(() => {
        if (alive) setProbeBusy(false)
      })
    }, 350)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [deployOpen, deployStep, sshHost, sshHostValid, peerBridge])

  const applyOfficial = async () => {
    if (!peerBridge) return
    setBusy(true)
    setError(undefined)
    try {
      if (mobileBridge) {
        const next = await mobileBridge.setRelayConfig(LINK_MOBILE_RELAY_CONFIG)
        setMobileState(next)
      }
      await peerBridge.setRelay({
        enabled: true,
        mode: 'official',
        url: peerRelay?.selfHostedUrl ?? null,
        localPort: safeLocalPort
      })
    } catch (err) {
      setError(relayErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      setBusy(false)
    }
  }

  const applyLocal = async (port = localPortNumber) => {
    if (!peerBridge) return
    if (!isValidPeerRelayPort(port)) {
      setError(desktopCopy("本机中转端口需在 1024–65535 之间（19472 和 38471 除外）", "Local relay port must be from 1024 to 65535, except 19472 and 38471"))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      if (mobileBridge) {
        const next = await mobileBridge.setRelayConfig({
          mode: 'lan',
          sshHost: mobileRelay?.sshHost ?? '',
          remotePort: mobileRelay?.remotePort ?? LINK_MOBILE_RELAY_CONFIG.remotePort,
          publicUrl: mobileRelay?.publicUrl ?? ''
        })
        setMobileState(next)
      }
      await peerBridge.setRelay({
        enabled: true,
        mode: 'local',
        url: peerRelay?.selfHostedUrl ?? null,
        localPort: port
      })
      setLocalPort(String(port))
    } catch (err) {
      setError(relayErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      setBusy(false)
    }
  }

  const saveDeployedLine = async (deployment: DeployedRelay) => {
    if (!peerBridge) throw new Error('Relay settings are unavailable')
    if (mobileBridge) {
      const next = await mobileBridge.setRelayConfig({
        mode: 'server',
        sshHost: deployment.sshHost,
        remotePort: LINK_MOBILE_RELAY_CONFIG.remotePort,
        publicUrl: `https://${deployment.domain}`
      })
      setMobileState(next)
    }
    await peerBridge.setRelay({
      enabled: true,
      mode: 'self-hosted',
      url: deployment.url,
      localPort: safeLocalPort
    })
    storeDeployment(deployment)
    setStoredDeployment(deployment)
  }

  const applyDeployed = async () => {
    if (!peerBridge || !deployedRelay) return
    if (!deployedRelay.sshHost) {
      setError(desktopCopy("找不到部署时使用的 SSH 主机，请重新部署到我的服务器。", "The SSH host used for this deployment is missing; deploy to my server again."))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const checked = await peerBridge.validateRelayUrl(deployedRelay.url)
      if (!checked.ok) {
        setError(relayErrorText(checked.error))
        return
      }
      await saveDeployedLine({ ...deployedRelay, url: checked.url })
    } catch (err) {
      setError(relayErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      setBusy(false)
    }
  }

  const openDeployDialog = () => {
    setDeployStep(1)
    setServers([])
    setServerChoice('')
    setManualHost('')
    setDomainInput('')
    setProbe(null)
    setProbeBusy(false)
    setDeployError(undefined)
    setDeployedResult(null)
    setDeployOpen(true)
    if (!peerBridge) return
    setServersLoading(true)
    void peerBridge.listRelayServers().then((list) => {
      setServers(list)
      if (list.length === 0) setServerChoice(MANUAL_SERVER)
    }).catch(() => {
      setServers([])
      setServerChoice(MANUAL_SERVER)
    }).finally(() => setServersLoading(false))
  }

  const startDeploy = async () => {
    if (!peerBridge || !sshHostValid || !normalizedDomain || probe?.ok !== true) return
    const deployment: DeployedRelay = {
      sshHost,
      domain: normalizedDomain,
      url: `wss://${normalizedDomain}/peer-sync-relay/v1`
    }
    setDeployStep(2)
    setDeploying(true)
    setDeployError(undefined)
    setDeployedResult(null)
    try {
      const result = await peerBridge.deployRelay({
        sshHost: deployment.sshHost,
        domain: deployment.domain,
        mobilePort: LINK_MOBILE_RELAY_CONFIG.remotePort
      })
      if (!result.ok) {
        setDeployError(relayErrorText(result.error))
        return
      }
      const completed = { ...deployment, url: result.url }
      setDeployedResult(completed)
      try {
        await saveDeployedLine(completed)
        setDeployStep(3)
      } catch (err) {
        setDeployError(desktopCopy(
          "服务器已部署，但切换线路失败：{0}",
          "Deployment finished, but switching the connection line failed: {0}",
          [relayErrorText(err instanceof Error ? err.message : String(err))]
        ))
      }
    } catch (err) {
      setDeployError(relayErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      setDeploying(false)
    }
  }

  const retryDeployment = async () => {
    if (!deployedResult) {
      await startDeploy()
      return
    }
    setDeploying(true)
    setDeployError(undefined)
    try {
      await saveDeployedLine(deployedResult)
      setDeployStep(3)
    } catch (err) {
      setDeployError(desktopCopy(
        "服务器已部署，但切换线路失败：{0}",
        "Deployment finished, but switching the connection line failed: {0}",
        [relayErrorText(err instanceof Error ? err.message : String(err))]
      ))
    } finally {
      setDeploying(false)
    }
  }

  const closeDeployDialog = () => {
    if (deploying) return
    setDeployOpen(false)
  }

  const mobileNote = activeLine === 'local'
    ? desktopCopy(
        "当前不使用公网中转。手机仅能在同一网络或可直连这台电脑时访问。",
        "No public relay is in use. Phones can connect only on the same network or when they can reach this computer directly."
      )
    : activeLine === 'deployed'
      ? desktopCopy(
          "手机远程访问：{0} · 使用你的服务器",
          "Phone remote access: {0} · Using your server",
          [mobileLine.text]
        )
      : desktopCopy(
          "手机远程访问：{0} · 使用 Link 官方服务器",
          "Phone remote access: {0} · Using Link official server",
          [mobileLine.text]
        )

  const footer = deployStep === 1 ? (
    <>
      <Button variant="ghost" onClick={closeDeployDialog}>{desktopCopy("取消", "Cancel")}</Button>
      <Button variant="primary" disabled={!canStartDeploy} onClick={() => void startDeploy()}>
        {desktopCopy("开始部署", "Start deployment")}
      </Button>
    </>
  ) : deployStep === 2 ? (
    deploying ? (
      <Button variant="primary" disabled>
        <LoaderCircle className="animate-spin" />{desktopCopy("部署中…", "Deploying…")}
      </Button>
    ) : deployError ? (
      <>
        <Button variant="ghost" onClick={() => setDeployStep(1)}>{desktopCopy("返回修改", "Back")}</Button>
        <Button variant="primary" onClick={() => void retryDeployment()}>
          {deployedResult ? desktopCopy("重试启用", "Retry activation") : desktopCopy("重试部署", "Retry deployment")}
        </Button>
      </>
    ) : null
  ) : (
    <Button variant="primary" onClick={closeDeployDialog}>{desktopCopy("完成", "Done")}</Button>
  )

  return (
    <section className="space-y-5">
      <div>
        <h2 className="text-[18px] font-semibold text-ink">{desktopCopy("连接线路", "Connection line")}</h2>
        <p className="mt-1 max-w-xl text-[13px] text-ink-secondary">
          {desktopCopy("设备之间的远程访问经由这条线路转发", "Remote access between devices is routed through this line")}
        </p>
      </div>

      {error && (
        <p role="alert" className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {error}
        </p>
      )}

      <div className="overflow-hidden rounded-2xl border border-line/70 bg-surface shadow-soft">
        <ConnectionRow
          selected={activeLine === 'official'}
          disabled={busy}
          onSelect={() => void applyOfficial()}
          icon={<Cloud className="size-4" aria-hidden />}
          title={desktopCopy("Link 官方中转", "Link official relay")}
          badge={desktopCopy("默认", "Default")}
          description={desktopCopy("无需设置，电脑和手机都能通过 Link 中转远程访问", "No setup required; computers and phones use Link relay for remote access")}
          statusTone={officialTone}
        />
        <div className="h-px bg-line/60" />
        <ConnectionRow
          selected={activeLine === 'local'}
          disabled={busy}
          onSelect={() => void applyLocal()}
          icon={<Monitor className="size-4" aria-hidden />}
          title={desktopCopy("这台电脑当中转", "Use this computer as relay")}
          description={desktopCopy(
            "其他设备需要能直接访问到这台电脑；电脑休眠或退出 Link 时都会断开",
            "Other devices must be able to reach this computer directly; it disconnects when this computer sleeps or quits Link"
          )}
          statusTone={localTone}
        />
        {deployedRelay && (
          <>
            <div className="h-px bg-line/60" />
            <ConnectionRow
              selected={activeLine === 'deployed'}
              disabled={busy}
              onSelect={() => void applyDeployed()}
              icon={<Server className="size-4" aria-hidden />}
              title={desktopCopy("我的服务器", "My server")}
              description={deployedRelay.domain || originFromWss(deployedRelay.url)}
              statusTone={deployedTone}
            />
          </>
        )}
        <div className="h-px bg-line/60" />
        <div className="flex items-center px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={openDeployDialog}
            className="press inline-flex items-center gap-1.5 rounded-lg px-1 py-1 text-[12.5px] font-medium text-ink-secondary hover:text-ink disabled:opacity-40"
          >
            <Plus className="size-3.5" aria-hidden />
            {desktopCopy("部署到我的服务器", "Deploy to my server")}
          </button>
        </div>
      </div>

      {activeLine === 'local' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line/70 bg-surface px-5 py-3.5 shadow-soft">
          <div>
            <div className="text-[12.5px] font-medium text-ink">{desktopCopy("本机中转端口", "Local relay port")}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-muted">
              {peerRelay?.url || desktopCopy("保存后在这台电脑上启动中转", "Starts the relay on this computer after saving")}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <TextInput
              aria-label={desktopCopy("本机中转端口", "Local relay port")}
              value={localPort}
              inputMode="numeric"
              disabled={busy}
              invalid={Boolean(localPort) && !localPortValid}
              className="h-8 w-24 font-mono text-[12px]"
              onChange={(event) => setLocalPort(event.target.value.replace(/\D/g, ''))}
            />
            <Button size="sm" disabled={busy || !localPortValid || localPortNumber === peerRelay?.localPort} onClick={() => void applyLocal()}>
              {desktopCopy("应用", "Apply")}
            </Button>
          </div>
        </div>
      )}

      <div className="flex items-start gap-2 text-[12px] leading-[18px] text-ink-secondary">
        <Info className="mt-0.5 size-3.5 shrink-0 text-ink-muted" aria-hidden />
        <div className="space-y-1">
          <p className={cn(
            mobileLine.tone === 'error' && 'text-status-error',
            mobileLine.tone === 'ok' && 'text-status-online-ink'
          )}>
            {mobileNote}
          </p>
          {mobileRelay?.error && activeLine !== 'local' && (
            <p className="text-[11.5px] text-status-error">{relayErrorText(mobileRelay.error)}</p>
          )}
          {peerRelay?.error && (
            <p className="text-[11.5px] text-status-error">{relayErrorText(peerRelay.error)}</p>
          )}
        </div>
      </div>

      <Dialog
        open={deployOpen}
        onOpenChange={(open) => {
          if (!open) closeDeployDialog()
          else setDeployOpen(true)
        }}
        title={desktopCopy("部署到我的服务器", "Deploy to my server")}
        headerEnd={<StepIndicator step={deployStep} />}
        className="w-[min(94vw,640px)]"
        footer={footer}
      >
        {deployStep === 1 && (
          <div className="space-y-5">
            <p className="text-[13px] leading-5 text-ink-secondary">
              {desktopCopy(
                "把中转装到你自己的 Linux 服务器上，手机和外网设备都能连。Link 会通过 SSH 连接安装，自动申请并续期 HTTPS 证书。云服务器需要在安全组里放行 TCP 80 和 443。",
                "Install the relay on your own Linux server so phones and remote devices can connect. Link installs it over SSH and obtains and renews the HTTPS certificate automatically. Cloud servers must allow TCP 80 and 443 in their firewall."
              )}
            </p>

            <div className="grid items-center gap-2 sm:grid-cols-[1fr_340px]">
              <span className="text-[13px] font-medium text-ink">{desktopCopy("服务器", "Server")}</span>
              <Select
                value={serverChoice}
                onValueChange={(value) => {
                  setServerChoice(value)
                  setDeployError(undefined)
                }}
                options={serverOptions}
                placeholder={serversLoading ? desktopCopy("正在读取 SSH 服务器…", "Loading SSH servers…") : desktopCopy("选择服务器", "Choose server")}
                disabled={serversLoading}
                aria-label={desktopCopy("选择服务器", "Choose server")}
                className="w-full"
              />
            </div>

            {serverChoice === MANUAL_SERVER && (
              <div className="grid items-center gap-2 sm:grid-cols-[1fr_340px]">
                <span className="text-[12px] text-ink-secondary">{desktopCopy("SSH 主机", "SSH host")}</span>
                <TextInput
                  value={manualHost}
                  onChange={(event) => setManualHost(event.target.value)}
                  placeholder="user@host"
                  spellCheck={false}
                  invalid={Boolean(manualHost.trim()) && !sshHostValid}
                />
              </div>
            )}

            <div className={cn(
              'rounded-xl border px-4 py-3.5',
              probe && !probe.ok ? 'border-status-error/25 bg-status-error/8' : 'border-line/70 bg-main/60'
            )}>
              {!sshHost ? (
                <div className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <span className="size-1.5 rounded-full bg-ink-muted" aria-hidden />
                  {desktopCopy("选择服务器后，会先检查它能否部署。", "After choosing a server, Link checks whether it can deploy there.")}
                </div>
              ) : !sshHostValid ? (
                <div className="flex items-center gap-2 text-[12px] text-status-error">
                  <CircleAlert className="size-3.5 shrink-0" aria-hidden />
                  {desktopCopy("请输入有效的 SSH 主机，例如 ~/.ssh/config 中的别名或 user@host。", "Enter a valid SSH host, such as an alias from ~/.ssh/config or user@host.")}
                </div>
              ) : probeBusy ? (
                <div className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
                  {desktopCopy("正在检查服务器…", "Checking the server…")}
                </div>
              ) : probe?.ok ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-ink-secondary">
                  <span className="flex items-center gap-1.5 text-status-online-ink">
                    <Check className="size-3.5" aria-hidden />{desktopCopy("可以部署", "Ready to deploy")}
                  </span>
                  <span>Linux · {probe.arch}</span>
                  <span>{probe.privilege === 'root' ? desktopCopy("root 权限", "root access") : desktopCopy("免密 sudo", "passwordless sudo")}</span>
                  <span>{probe.caddy === 'installed' ? desktopCopy("Caddy 已安装", "Caddy installed") : desktopCopy("将自动安装 Caddy", "Caddy will be installed")}</span>
                </div>
              ) : probe && !probe.ok ? (
                <div className="flex items-start gap-2 text-[12px] text-status-error">
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>{relayErrorText(probe.error)}</span>
                </div>
              ) : null}
            </div>

            <div className="space-y-2">
              <label htmlFor="relay-deploy-domain" className="block text-[13px] font-medium text-ink">
                {desktopCopy("访问地址", "Access address")}
              </label>
              <TextInput
                id="relay-deploy-domain"
                value={domainInput}
                onChange={(event) => {
                  setDomainInput(event.target.value)
                  setDeployError(undefined)
                }}
                placeholder="relay.example.com"
                spellCheck={false}
                invalid={domainInvalid}
              />
              {domainInvalid ? (
                <p className="text-[11.5px] text-status-error">
                  {desktopCopy("请填写解析到这台服务器的域名，例如 relay.example.com。", "Enter a domain pointing to this server, such as relay.example.com.")}
                </p>
              ) : (
                <p className="text-[11.5px] leading-[17px] text-ink-muted">
                  {desktopCopy(
                    "其他设备连接中转用的地址。请先把域名解析到这台服务器，并放行 TCP 80 和 443。",
                    "Other devices use this address to reach the relay. Point the domain to this server and allow TCP 80 and 443 first."
                  )}
                </p>
              )}
            </div>
          </div>
        )}

        {deployStep === 2 && (
          <div className="space-y-4">
            <div className="rounded-xl border border-line/70 bg-main/60 px-4 py-3.5">
              <div className="text-[11.5px] text-ink-muted">{desktopCopy("服务器", "Server")}</div>
              <div className="mt-0.5 break-all text-[13px] font-medium text-ink">{server ? relayServerLabel(server) : sshHost}</div>
              <div className="mt-2 text-[11.5px] text-ink-muted">{desktopCopy("访问地址", "Access address")}</div>
              <div className="mt-0.5 break-all font-mono text-[12px] text-ink-secondary">
                {deployedResult ? `https://${deployedResult.domain}` : domainInput.trim()}
              </div>
            </div>

            {deploying && (
              <div className="flex items-start gap-3 rounded-xl border border-line/70 bg-surface px-4 py-4">
                <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin text-accent" aria-hidden />
                <div>
                  <div className="text-[13px] font-medium text-ink">{desktopCopy("正在部署中转…", "Deploying relay…")}</div>
                  <p className="mt-1 text-[12px] leading-[18px] text-ink-secondary">
                    {desktopCopy(
                      "正在连接服务器并安装服务，通常需要 1–3 分钟。请保持 Link 运行。",
                      "Connecting to the server and installing the service. This usually takes 1–3 minutes. Keep Link running."
                    )}
                  </p>
                </div>
              </div>
            )}

            {deployError && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-status-error/25 bg-status-error/8 px-4 py-3 text-[12px] leading-[18px] text-status-error">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>{deployError}</span>
              </div>
            )}
          </div>
        )}

        {deployStep === 3 && deployedResult && (
          <div className="space-y-5 py-2 text-center">
            <div className="mx-auto flex size-11 items-center justify-center rounded-full bg-status-online/12 text-status-online">
              <Check className="size-5" aria-hidden />
            </div>
            <div>
              <h3 className="text-[15px] font-semibold text-ink">{desktopCopy("部署成功", "Deployment complete")}</h3>
              <p className="mt-1 text-[12.5px] text-ink-secondary">
                {desktopCopy("已自动切换到你的服务器线路。", "The connection line has switched to your server automatically.")}
              </p>
            </div>
            <div className="space-y-3 rounded-xl border border-line/70 bg-main/60 px-4 py-3.5 text-left">
              <div>
                <div className="text-[11.5px] text-ink-muted">{desktopCopy("电脑互联", "Computer link")}</div>
                <code className="mt-0.5 block break-all font-mono text-[12px] text-ink-secondary">{deployedResult.url}</code>
              </div>
              <div>
                <div className="text-[11.5px] text-ink-muted">{desktopCopy("手机远程访问", "Phone remote access")}</div>
                <code className="mt-0.5 block break-all font-mono text-[12px] text-ink-secondary">https://{deployedResult.domain}/api/mobile/v1/*</code>
              </div>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  )
}
