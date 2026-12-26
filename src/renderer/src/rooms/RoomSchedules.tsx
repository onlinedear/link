import { SchedulesManager } from '@/components/settings/SchedulesSettingsSection'
import type { CollabRoom } from './model'

/** Single-source scheduled tasks for this room, backed by the shared schedules store. */
export function RoomSchedules({ room }: { room: CollabRoom }) {
  return <SchedulesManager target={{ kind: 'room', id: room.id }} />
}
