import { SchedulesManager } from '@/components/settings/SchedulesSettingsSection'
import type { Bot } from '@/types'

/** Single-source scheduled tasks for this bot, backed by the shared schedules store. */
export function ChatSchedulesSection({ bot }: { bot: Bot }) {
  return <SchedulesManager target={{ kind: 'bot', id: bot.id }} />
}
