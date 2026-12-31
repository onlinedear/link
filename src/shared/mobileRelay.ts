export const LINK_MOBILE_RELAY_ORIGIN = 'https://link.cn.com'
export const LINK_MOBILE_RELAY_TUNNEL_PATH = '/mobile-relay/v1'
const SESSION_PATTERN = /^[A-Za-z0-9_-]{32,64}$/
const PUBLIC_PATH_PATTERN = /^\/m\/([A-Za-z0-9_-]{32,64})\/?$/

export function isValidOfficialMobileRelaySession(value: unknown): value is string {
  return typeof value === 'string' && SESSION_PATTERN.test(value)
}

export function officialMobileRelayPublicUrl(sessionId: string): string {
  if (!isValidOfficialMobileRelaySession(sessionId)) {
    throw new Error('Official relay session id is invalid')
  }
  return `${LINK_MOBILE_RELAY_ORIGIN}/m/${sessionId}`
}

export function officialMobileRelaySessionId(publicUrl: string | null | undefined): string | null {
  if (!publicUrl) return null
  try {
    const url = new URL(publicUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password || url.search || url.hash) return null
    const match = PUBLIC_PATH_PATTERN.exec(url.pathname)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

export function officialMobileRelayTunnelUrl(
  publicUrl: string | null | undefined,
  tunnelToken?: string | null
): string | null {
  if (!publicUrl || !tunnelToken) return null
  try {
    const url = new URL(publicUrl)
    const session = officialMobileRelaySessionId(publicUrl)
    if (!session) return null
    const protocol = url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : null
    if (!protocol) return null
    return `${protocol}//${url.host}${LINK_MOBILE_RELAY_TUNNEL_PATH}?session=${encodeURIComponent(session)}&token=${encodeURIComponent(tunnelToken)}`
  } catch {
    return null
  }
}
