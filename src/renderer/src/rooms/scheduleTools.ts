/**
 * Room / 1-on-1 schedule MCP tools, backed by the single shared schedules store
 * (`@shared/schedules` + main-process scheduler). Agent tool calls only translate
 * their arguments into canonical ScheduleDraft/ScheduleItem operations.
 */
import type { AcpRoomToolName } from '@shared/ipc'
import type { ScheduleDraft, ScheduleItem, ScheduleSpec, ScheduleTarget } from '@shared/schedules'
import { isValidCivilDateTime, parseStrictIsoTimestamp } from '@shared/scheduleTime'
import { systemTimeZone } from '@/components/schedules/scheduleFormat'
import { useSchedulesStore } from '@/store/schedulesStore'
import type { RoomMember } from './model'
import { resolveMembers, type ToolOutcome } from './roomTools'

const SCHEDULE_TOOLS = new Set<string>(['room_schedules', 'room_schedule_create', 'room_schedule_cancel'])
const TARGET_SCHEDULE_LIMIT = 50

export function isScheduleTool(tool: string): boolean {
  return SCHEDULE_TOOLS.has(tool)
}

export interface ScheduleToolContext {
  scope: 'room' | 'chat'
  target: ScheduleTarget
  botId: string
  /** Room scope only: the calling member and room roster. */
  me?: RoomMember
  members?: readonly RoomMember[]
  speaker?: string
  lastHumanAuthor?: string
  now?: number
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function parseLocalTime(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const value = raw.trim()
  const iso = parseStrictIsoTimestamp(value)
  if (iso !== null) return iso
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value)
  if (!match) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number]
  if (!isValidCivilDateTime(year, month, day, hour, minute)) return undefined
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function targetMatches(item: ScheduleItem, target: ScheduleTarget): boolean {
  return item.target.kind === target.kind && item.target.id === target.id
}

function scheduleView(item: ScheduleItem) {
  return {
    id: item.id,
    name: item.name,
    prompt: item.prompt,
    status: item.enabled ? 'active' : 'paused',
    schedule: item.schedule,
    ...(item.enabled && item.nextRunAt ? { next_run: item.nextRunAt } : {}),
    ...(item.lastRunAt ? { last_run: item.lastRunAt } : {}),
    ...(item.schedule.kind === 'interval' && item.schedule.unit === 'minutes' ? { every_minutes: item.schedule.every } : {})
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Execute one schedule tool call. All mutations go through useSchedulesStore (canonical). */
export async function runScheduleTool(
  ctx: ScheduleToolContext,
  tool: AcpRoomToolName,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  if (!isScheduleTool(tool)) return { ok: false, error: `Unknown tool: ${tool}` }
  const store = useSchedulesStore.getState()
  const targetItems = store.schedules.filter((item) => targetMatches(item, ctx.target))

  if (tool === 'room_schedules') {
    const includeFinished = args['include_finished'] === true
    const list = (includeFinished ? targetItems : targetItems.filter((item) => item.enabled)).map(scheduleView)
    return { ok: true, result: { schedules: list, now: new Date(ctx.now ?? Date.now()).toString() } }
  }

  if (ctx.scope === 'room') {
    if (!ctx.me) return { ok: false, error: 'You are no longer a member of this room.' }
    if (ctx.speaker !== ctx.me.name) return { ok: false, error: 'Only the member whose turn is running can change schedules.' }
    if (tool === 'room_schedule_create' && ctx.lastHumanAuthor && ctx.lastHumanAuthor !== 'User') {
      return { ok: false, error: 'Only the room owner can ask for scheduled tasks; this request came from someone else.' }
    }
  }

  if (tool === 'room_schedule_cancel') {
    const id = text(args['id'], 128)
    const item = targetItems.find((schedule) => schedule.id === id)
    if (!item) return { ok: false, error: `No schedule with id ${id || '(empty)'}. Use room_schedules for the ids.` }
    if (!item.enabled) return { ok: false, error: 'That schedule is already paused.' }
    try {
      await store.setEnabled(item.id, false)
      return { ok: true, result: { cancelled: item.id } }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  const prompt = text(args['prompt'], 8000)
  if (!prompt) return { ok: false, error: '`prompt` is required.' }
  if (args['until'] !== undefined || args['max_runs'] !== undefined) {
    return { ok: false, error: '`until` and `max_runs` are not supported by the unified scheduler; use a cron schedule in Settings for advanced repeats.' }
  }
  if (targetItems.filter((item) => item.enabled).length >= TARGET_SCHEDULE_LIMIT) {
    return { ok: false, error: `At most ${TARGET_SCHEDULE_LIMIT} active schedules here; cancel some first.` }
  }

  let member = ctx.me
  if (ctx.scope === 'room' && args['member'] !== undefined && args['member'] !== '') {
    const { found, unknown } = resolveMembers([args['member']], ctx.members ?? [])
    if (unknown.length || !found[0]) {
      return { ok: false, error: `Unknown member: ${unknown[0] ?? String(args['member'])}. Use room_members for the exact names.` }
    }
    member = found[0]
  }
  const promptForTarget = ctx.scope === 'room' && member ? `@${member.name} ${prompt}` : prompt

  const now = ctx.now ?? Date.now()
  const hasAt = args['at'] !== undefined && args['at'] !== ''
  const hasIn = args['in_minutes'] !== undefined && args['in_minutes'] !== ''
  if (hasAt && hasIn) return { ok: false, error: 'Give either `at` or `in_minutes`, not both.' }
  if (!hasAt && !hasIn) return { ok: false, error: 'Give `at` or `in_minutes` for the first run.' }

  let firstRunMs: number
  if (hasIn) {
    const minutes = Number(args['in_minutes'])
    if (!Number.isFinite(minutes) || minutes < 0) return { ok: false, error: '`in_minutes` must be a positive number.' }
    firstRunMs = now + Math.round(minutes * 60_000)
  } else {
    const parsed = parseLocalTime(args['at'])
    if (parsed === undefined) return { ok: false, error: '`at` is not a time I can read. Use "YYYY-MM-DD HH:mm" local time or ISO 8601.' }
    firstRunMs = parsed
  }

  let spec: ScheduleSpec
  if (args['every_minutes'] !== undefined && args['every_minutes'] !== '') {
    const every = Number(args['every_minutes'])
    if (!Number.isInteger(every) || every < 5) return { ok: false, error: '`every_minutes` must be an integer of at least 5.' }
    if (every === 1440 || every === 10080) {
      const first = new Date(firstRunMs)
      const time = `${String(first.getHours()).padStart(2, '0')}:${String(first.getMinutes()).padStart(2, '0')}`
      spec = every === 1440
        ? { kind: 'daily', time }
        : { kind: 'weekly', time, dayOfWeek: first.getDay() }
    } else {
      spec = { kind: 'interval', every, unit: 'minutes' }
    }
  } else {
    spec = { kind: 'once', at: new Date(firstRunMs).toISOString() }
  }

  const draft: ScheduleDraft = {
    name: prompt.length > 120 ? `${prompt.slice(0, 119)}…` : prompt,
    target: ctx.target,
    prompt: promptForTarget,
    schedule: spec,
    timezone: systemTimeZone(),
    enabled: true,
    missedRunPolicy: 'skip',
    graceMinutes: 15
  }
  try {
    await useSchedulesStore.getState().create(draft)
    const created = useSchedulesStore.getState().schedules
      .filter((item) => targetMatches(item, ctx.target) && item.prompt === promptForTarget && item.name === draft.name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    return {
      ok: true,
      result: {
        ...(created ? { scheduled: scheduleView(created) } : { scheduled: { name: draft.name, prompt: draft.prompt, schedule: draft.schedule } }),
        note: 'Saved. The user can pause, edit or cancel it from Schedules.'
      }
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}
