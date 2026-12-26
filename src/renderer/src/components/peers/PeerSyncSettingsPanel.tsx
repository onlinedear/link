import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { PEER_SYNC_OFFICIAL_RELAY_URL, type PeerRelayStateView } from '@shared/peerSync'
import { PeerInviteCard } from './PeerInviteCard'

/** Settings tab beside mobile sync. Relay settings live in the shared Relay tab. */
export function PeerSyncSettingsPanel() {
  const tr = useT()
  const state = usePeerSyncState()
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const sync = getBridge()?.peerSync
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const relay = state?.relay
  const relaySummary = relay?.enabled
    ? `${relayModeLabel(tr, relay)} · ${relayStatusLabel(tr, relay.status)}`
    : tr('Relay off')
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-[18px] font-semibold text-ink">{tr('Computer link')}</h2>
        <p className="mt-1 max-w-xl text-[13px] text-ink-secondary">
          {tr('Pair another Link desktop on your LAN or Tailscale network. Human messages stay on that direct socket. Platform logins never leave this machine.')}
        </p>
      </div>
      {state?.disabledReason && (
        <p className="rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[13px] text-status-error">
          {state.disabledReason} {tr('Computer link stays disabled until the OS keychain can store the identity. There is no plaintext key file.')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !sync || Boolean(state?.disabledReason)} onClick={() => sync && void run(() => state?.running ? sync.stop() : sync.start())}>
          {state?.running ? tr('Stop') : tr('Start')}
        </Button>
        <Button size="sm" disabled={busy || !sync || !state?.running} onClick={() => sync && void run(() => sync.rotateInvite())}>
          {tr('New invite')}
        </Button>
      </div>
      {state?.running && (
        <p className="text-[12px] text-ink-secondary">
          {state.hosts.length > 0 ? state.hosts.join(', ') : tr('No private LAN or Tailscale address is available. Computer link will not listen on all interfaces.')}
          {state.port ? `:${state.port}` : ''}
        </p>
      )}
      {state?.running && state.port !== null && (
        <p className="text-[12px] text-ink-secondary">
          {tr('PeerSync prefers port 38471. If that port is already in use, it listens on another free port and never uses 19472. Allow the port shown above through the firewall.')}
        </p>
      )}
      {state?.inviteToken && state.inviteExpiresAt !== null && (
        <PeerInviteCard token={state.inviteToken} expiresAt={state.inviteExpiresAt} />
      )}
      <ul className="space-y-2">
        {(state?.peers ?? []).map((peer) => (
          <li key={peer.peerId} className="flex items-center justify-between rounded-xl border border-line px-3 py-2">
            <div>
              <div className="text-[13px] font-medium text-ink">{peer.label || peer.peerId.slice(0, 10)}</div>
              <div className="text-[12px] text-ink-secondary">{peerStatusLabel(tr, peer.status)}{peer.sas ? ` · ${tr('SAS')} ${peer.sas}` : ''}</div>
            </div>
            {sync && peer.status !== 'revoked' && (
              <Button size="sm" variant="danger" onClick={() => void run(() => sync.revoke(peer.peerId))}>{tr('Revoke')}</Button>
            )}
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3 py-3">
        <div>
          <div className="text-[13px] font-medium text-ink">{tr('Computer link relay')}</div>
          <div className="text-[12px] text-ink-secondary">{relaySummary}</div>
        </div>
        <Button size="sm" onClick={() => setSettingsOpen(true, 'relay')}>{tr('Manage relay')}</Button>
      </div>
      {error && <p className="text-[12px] text-status-error">{error}</p>}
    </section>
  )
}

function peerStatusLabel(tr: (text: string) => string, status: 'pending' | 'paired' | 'revoked'): string {
  if (status === 'pending') return tr('Pending')
  if (status === 'paired') return tr('Paired')
  return tr('Revoked')
}

function relayModeLabel(tr: (text: string) => string, relay: PeerRelayStateView): string {
  if (relay.mode === 'official' || (relay.mode === 'self-hosted' && relay.selfHostedUrl === PEER_SYNC_OFFICIAL_RELAY_URL)) {
    return tr('Link relay')
  }
  if (relay.mode === 'local') return tr('This computer')
  return tr('Self-hosted URL')
}

function relayStatusLabel(tr: (text: string) => string, status: 'off' | 'connecting' | 'registered' | 'error'): string {
  if (status === 'connecting') return tr('Relay connecting')
  if (status === 'registered') return tr('Relay connected')
  if (status === 'error') return tr('Relay error')
  return tr('Relay off')
}
