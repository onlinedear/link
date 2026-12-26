import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SchedulesRequest, SchedulesStateView, ScheduleItem, ScheduleDraft } from '@shared/schedules'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { EMPTY_SCHEDULES, useSchedulesStore } from '@/store/schedulesStore'
import type { Bot } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import { runScheduleTool } from './scheduleTools'

const NOW = new Date(2026, 5, 15, 18, 0, 0, 0).getTime()

const bot: Bot = {
  id: 'bot-1',
  name: 'Kiro',
  emoji: '',
  description: '',
  platformId: 'kiro',
  groupId: 'g1',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const kiro: RoomMember = { botId: 'kiro', accountId: 'acc-1', name: 'Kiro', platform: 'kiro', cursor: 0 }
const claude: RoomMember = { botId: 'claude', accountId: 'acc-2', name: 'Claude', platform: 'claude-code', cursor: 0 }
const room: CollabRoom = {
  id: 'room-1',
  title: 'Review',
  members: [kiro, claude],
  messages: [],
  mode: 'auto',
  limit: 6,
  brief: ''
}

function itemFromDraft(draft: ScheduleDraft, id = 'sched-new'): ScheduleItem {
  return {
    id,
    name: draft.name,
    target: draft.target,
    prompt: draft.prompt,
    schedule: draft.schedule,
    timezone: draft.timezone,
    enabled: draft.enabled ?? true,
    nextRunAt: '2026-06-15T19:00:00.000Z',
    lastRunAt: null,
    lastFiredSlot: null,
    missedRunPolicy: draft.missedRunPolicy ?? 'skip',
    graceMinutes: draft.graceMinutes ?? 15,
    createdAt: '2026-06-15T18:00:00.000Z',
    updatedAt: '2026-06-15T18:00:00.000Z'
  }
}

describe('unified schedule tools', () => {
  const originalBots = useBotStore.getState().bots
  const originalRooms = useRooms.getState().rooms
  let requests: SchedulesRequest[]
  let view: SchedulesStateView

  beforeEach(() => {
    requests = []
    view = { schedules: [], history: {} }
    useBotStore.setState({ bots: [bot] })
    useRooms.setState({ rooms: [room] })
    useSchedulesStore.setState({
      available: true,
      hydrated: true,
      schedules: EMPTY_SCHEDULES,
      history: {},
      busyIds: {},
      error: null
    })
    vi.stubGlobal('window', {
      electron: {
        schedules: {
          request: vi.fn(async (req: SchedulesRequest) => {
            requests.push(req)
            if (req.op === 'create') {
              view = { ...view, schedules: [...view.schedules, itemFromDraft(req.draft)] }
            } else if (req.op === 'setEnabled') {
              view = {
                ...view,
                schedules: view.schedules.map((s) => s.id === req.id ? { ...s, enabled: req.enabled } : s)
              }
            }
            return view
          }),
          onChanged: vi.fn(() => () => {}),
          onDispatch: vi.fn(() => () => {})
        }
      }
    })
  })

  afterEach(() => {
    useBotStore.setState({ bots: originalBots })
    useRooms.setState({ rooms: originalRooms })
    useSchedulesStore.setState({ schedules: EMPTY_SCHEDULES, history: {}, error: null })
    vi.unstubAllGlobals()
  })

  it('creates a one-off chat schedule with the canonical draft', async () => {
    const result = await runScheduleTool(
      { scope: 'chat', target: { kind: 'bot', id: bot.id }, botId: bot.id, now: NOW },
      'room_schedule_create',
      { prompt: '汇总新闻', in_minutes: 60 }
    )
    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    const req = requests[0]!
    expect(req.op).toBe('create')
    if (req.op !== 'create') return
    expect(req.draft.target).toEqual({ kind: 'bot', id: bot.id })
    expect(req.draft.schedule).toEqual({ kind: 'once', at: new Date(NOW + 60 * 60_000).toISOString() })
    expect(result.ok && (result.result as { scheduled: { prompt: string } }).scheduled.prompt).toBe('汇总新闻')
  })

  it('creates a room schedule that wakes the requested member and maps 24h repeats to daily', async () => {
    const result = await runScheduleTool(
      {
        scope: 'room',
        target: { kind: 'room', id: room.id },
        botId: kiro.botId,
        me: kiro,
        members: room.members,
        speaker: kiro.name,
        lastHumanAuthor: 'User',
        now: NOW
      },
      'room_schedule_create',
      { prompt: '看一下 CI', at: '2026-06-15 18:00', every_minutes: 1440, member: 'Claude' }
    )
    expect(result.ok).toBe(true)
    const req = requests[0]!
    if (req.op !== 'create') throw new Error('expected create')
    expect(req.draft.target).toEqual({ kind: 'room', id: room.id })
    expect(req.draft.prompt).toBe('@Claude 看一下 CI')
    expect(req.draft.schedule).toEqual({ kind: 'daily', time: '18:00' })
  })

  it('lists only enabled schedules by default and cancels by disabling', async () => {
    view = {
      schedules: [
        itemFromDraft({ name: 'active', target: { kind: 'bot', id: bot.id }, prompt: 'p', schedule: { kind: 'daily', time: '09:00' }, timezone: 'UTC' }, 'sched-a'),
        { ...itemFromDraft({ name: 'paused', target: { kind: 'bot', id: bot.id }, prompt: 'q', schedule: { kind: 'daily', time: '10:00' }, timezone: 'UTC' }, 'sched-b'), enabled: false }
      ],
      history: {}
    }
    useSchedulesStore.getState().applyState(view)
    const ctx = { scope: 'chat' as const, target: { kind: 'bot' as const, id: bot.id }, botId: bot.id, now: NOW }
    const activeList = await runScheduleTool(ctx, 'room_schedules', {})
    expect(activeList.ok).toBe(true)
    if (activeList.ok) {
      expect((activeList.result as { schedules: Array<{ id: string }> }).schedules.map((s) => s.id)).toEqual(['sched-a'])
    }
    const allList = await runScheduleTool(ctx, 'room_schedules', { include_finished: true })
    expect(allList.ok).toBe(true)
    if (allList.ok) expect((allList.result as { schedules: Array<{ id: string }> }).schedules).toHaveLength(2)
    const cancelled = await runScheduleTool(ctx, 'room_schedule_cancel', { id: 'sched-a' })
    expect(cancelled).toEqual({ ok: true, result: { cancelled: 'sched-a' } })
    expect(useSchedulesStore.getState().schedules.find((s) => s.id === 'sched-a')?.enabled).toBe(false)
  })

  it('rejects non-owner room requests, non-speaking callers and unsupported legacy args', async () => {
    const base = {
      scope: 'room' as const,
      target: { kind: 'room' as const, id: room.id },
      botId: kiro.botId,
      me: kiro,
      members: room.members,
      speaker: kiro.name
    }
    const nonOwner = await runScheduleTool(
      { ...base, lastHumanAuthor: '企业微信 10001', now: NOW },
      'room_schedule_create',
      { prompt: 'x', in_minutes: 5 }
    )
    expect(nonOwner.ok).toBe(false)
    const notSpeaking = await runScheduleTool(
      { ...base, speaker: claude.name, now: NOW },
      'room_schedule_create',
      { prompt: 'x', in_minutes: 5 }
    )
    expect(notSpeaking.ok).toBe(false)
    const legacyArgs = await runScheduleTool(
      { scope: 'chat', target: { kind: 'bot', id: bot.id }, botId: bot.id, now: NOW },
      'room_schedule_create',
      { prompt: 'x', in_minutes: 5, max_runs: 3 }
    )
    expect(legacyArgs.ok).toBe(false)
  })
})
