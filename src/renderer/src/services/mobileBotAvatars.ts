import type { Bot } from '@/types'
import { avatarSeed, botColorHex, notionAvatarUri, resolveBotColor } from '@/components/ui/NotionAvatar'

const MOBILE_AVATAR_SIZE = 128
const CACHE_LIMIT = 80

const avatarCache = new Map<string, string>()
const pendingAvatars = new Set<string>()
let avatarRevision = 0

function avatarKey(bot: Pick<Bot, 'id' | 'avatarShape' | 'avatarColor'>): string {
  return `${bot.id}\u0000${bot.avatarShape ?? ''}\u0000${bot.avatarColor ?? ''}`
}

/** Changes whenever a generated avatar becomes available or its inputs change. */
export function mobileAvatarRevision(): number {
  return avatarRevision
}

/** Photo avatars win; otherwise use the rasterized desktop Notionist avatar when ready. */
export function mobileBotAvatar(bot: Pick<Bot, 'id' | 'avatar' | 'avatarShape' | 'avatarColor'>): string | undefined {
  if (bot.avatar) return bot.avatar
  return avatarCache.get(avatarKey(bot))
}

export function primeMobileBotAvatars(bots: readonly Bot[], onReady: () => void): void {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return

  const wanted = new Set<string>()
  for (const bot of bots) {
    if (bot.avatar) continue
    const key = avatarKey(bot)
    wanted.add(key)
    if (avatarCache.has(key) || pendingAvatars.has(key)) continue
    pendingAvatars.add(key)
    void rasterizeBotAvatar(bot).then((dataUrl) => {
      if (avatarCache.size >= CACHE_LIMIT) {
        const oldest = avatarCache.keys().next().value
        if (oldest) avatarCache.delete(oldest)
      }
      avatarCache.set(key, dataUrl)
      avatarRevision++
      onReady()
    }).catch(() => undefined).finally(() => {
      pendingAvatars.delete(key)
    })
  }

  let pruned = false
  for (const key of avatarCache.keys()) {
    if (!wanted.has(key)) {
      avatarCache.delete(key)
      pruned = true
    }
  }
  if (pruned) avatarRevision++
}

async function rasterizeBotAvatar(bot: Bot): Promise<string> {
  const image = new Image()
  image.decoding = 'async'
  image.src = notionAvatarUri(avatarSeed(bot.id, bot.avatarShape))
  await image.decode()

  const canvas = document.createElement('canvas')
  canvas.width = MOBILE_AVATAR_SIZE
  canvas.height = MOBILE_AVATAR_SIZE
  const context = canvas.getContext('2d')
  if (!context) throw new Error('2D canvas unavailable')
  context.fillStyle = botColorHex(resolveBotColor(bot.id, bot.avatarColor))
  context.fillRect(0, 0, MOBILE_AVATAR_SIZE, MOBILE_AVATAR_SIZE)
  context.drawImage(image, 0, 0, MOBILE_AVATAR_SIZE, MOBILE_AVATAR_SIZE)
  return canvas.toDataURL('image/png')
}
