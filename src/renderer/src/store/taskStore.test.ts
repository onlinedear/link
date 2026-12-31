import { beforeEach, describe, expect, it } from 'vitest'
import { useBotStore } from './botStore'
import { closeTaskBoard, openTaskBoard, showLiveRuns, useTasks } from './taskStore'

describe('task board and live runs navigation', () => {
  beforeEach(() => {
    closeTaskBoard()
    useBotStore.setState({ liveRunsOpen: false, canvasOpen: false, settingsOpen: false })
  })

  it('closes Live Runs when opening the task board', () => {
    useBotStore.setState({ liveRunsOpen: true })
    openTaskBoard()
    expect(useTasks.getState().boardOpen).toBe(true)
    expect(useBotStore.getState().liveRunsOpen).toBe(false)
  })

  it('closes the task board when opening Live Runs', () => {
    openTaskBoard()
    showLiveRuns()
    expect(useTasks.getState().boardOpen).toBe(false)
    expect(useBotStore.getState().liveRunsOpen).toBe(true)
  })
})
