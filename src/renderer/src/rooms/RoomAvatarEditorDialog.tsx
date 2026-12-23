import { useLayoutEffect, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import {
  BOT_COLORS,
  NotionAvatar,
  DEFAULT_VARIANT,
  avatarVariantsPage,
  botColorHex,
  resolveBotColor,
  type BotColorId
} from '@/components/ui/NotionAvatar'
import { avatarFromFile } from '@/lib/avatarImage'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import type { PeerRoomAppearance } from '@/components/peers/peerRoomPrefs'

interface RoomAvatarEditorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  seed: string
  value: PeerRoomAppearance
  onChange: (next: PeerRoomAppearance) => void
}

/**
 * Grok Bot-style appearance editor for group rooms: animated Bot character,
 * uploaded photo, or the default live member cluster.
 */
export function RoomAvatarEditorDialog({
  open,
  onOpenChange,
  seed,
  value,
  onChange
}: RoomAvatarEditorDialogProps) {
  const t = useT()
  const [tab, setTab] = useState<'bot' | 'upload'>(value.avatar ? 'upload' : 'bot')
  const [avatarError, setAvatarError] = useState<string>()
  const fileRef = useRef<HTMLInputElement>(null)
  const selectionId = useRef(0)

  useLayoutEffect(() => {
    setAvatarError(undefined)
    return () => { selectionId.current++ }
  }, [open, seed])

  const currentVariant = value.avatarShape === DEFAULT_VARIANT ? '' : (value.avatarShape ?? '')
  const currentColor = resolveBotColor(seed, value.avatarColor)
  const variants = ['', ...avatarVariantsPage(0)]
  const hasCustom = Boolean(value.avatar || value.avatarShape || value.avatarColor)

  const pickFile = async (file: File) => {
    if (!open) return
    const selection = ++selectionId.current
    try {
      const avatar = await avatarFromFile(file)
      if (selectionId.current !== selection) return
      onChange({ avatar })
      onOpenChange(false)
    } catch (error) {
      if (selectionId.current === selection) {
        setAvatarError(t('Could not read image: {reason}', {
          reason: error instanceof Error ? error.message : String(error)
        }))
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('Room appearance')} className="max-w-[360px]">
      <div className="mb-3 flex rounded-lg bg-hover p-0.5 text-[12px]" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'bot'}
          onClick={() => setTab('bot')}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'bot' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          Bot
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'upload'}
          onClick={() => setTab('upload')}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'upload' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t('Photo')}
        </button>
      </div>

      {tab === 'bot' ? (
        <div className="flex flex-col items-center gap-3">
          <div className="flex size-24 items-center justify-center rounded-2xl bg-hover/60">
            <NotionAvatar seed={seed} variant={currentVariant} color={currentColor} sizePx={72} />
          </div>

          {hasCustom && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                onChange({})
                onOpenChange(false)
              }}
            >
              <Sparkles className="size-3.5 text-accent-600" aria-hidden />
              {t('Use member avatars')}
            </Button>
          )}

          <div
            aria-label="Room shapes"
            className="grid max-h-[210px] w-full grid-cols-5 gap-1.5 overflow-y-auto rounded-xl bg-hover/40 p-2"
          >
            {variants.map((variant) => {
              const selected = !value.avatar && currentVariant === variant
              return (
                <button
                  key={variant || 'default'}
                  type="button"
                  title={variant || 'default'}
                  aria-pressed={selected}
                  onClick={() => onChange({ avatarShape: variant || DEFAULT_VARIANT, avatarColor: value.avatarColor ?? currentColor })}
                  className={cn(
                    'press-icon flex size-12 items-center justify-center rounded-xl transition-all',
                    selected ? 'bg-surface ring-2 ring-ink shadow-soft' : 'hover:bg-surface/70'
                  )}
                >
                  <NotionAvatar seed={seed} variant={variant} color={currentColor} sizePx={36} />
                </button>
              )
            })}
          </div>

          <div aria-label="Room colors" className="flex flex-wrap items-center justify-center gap-1.5 py-1">
            {BOT_COLORS.map((color) => {
              const selected = !value.avatar && currentColor === color.id && Boolean(value.avatarShape || value.avatarColor)
              return (
                <button
                  key={color.id}
                  type="button"
                  title={color.label}
                  aria-pressed={selected}
                  onClick={() => onChange({ avatarShape: value.avatarShape, avatarColor: color.id as BotColorId })}
                  className={cn(
                    'press-icon grid size-6 place-items-center rounded-full transition-transform',
                    selected && 'scale-110 ring-2 ring-ink ring-offset-2 ring-offset-surface'
                  )}
                >
                  <span className="size-4.5 rounded-full" style={{ backgroundColor: botColorHex(color.id) }} />
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 py-4">
          {value.avatar ? (
            <img src={value.avatar} alt="" className="size-24 rounded-full object-cover ring-1 ring-line" />
          ) : (
            <div className="flex size-24 items-center justify-center rounded-full bg-hover">
              <NotionAvatar seed={seed} variant={currentVariant} color={currentColor} sizePx={64} />
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void pickFile(file)
            }}
          />
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="primary" size="sm" onClick={() => fileRef.current?.click()}>
              {value.avatar ? t('Change photo') : t('Add a photo')}
            </Button>
            {value.avatar && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onChange({ avatarShape: value.avatarShape, avatarColor: value.avatarColor })
                  setTab('bot')
                }}
              >
                {t('Use animated Bot')}
              </Button>
            )}
            {hasCustom && (
              <Button type="button" variant="ghost" size="sm" onClick={() => { onChange({}); onOpenChange(false) }}>
                {t('Use member avatars')}
              </Button>
            )}
          </div>
        </div>
      )}
      {avatarError && <p className="mt-2 text-center text-[12px] text-status-error" role="alert">{avatarError}</p>}
    </Dialog>
  )
}
