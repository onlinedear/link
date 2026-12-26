import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import type { ChatMessage } from '@/types'
import { MessageBubble, mergeConsecutiveToolOnlyMessages } from './MessageBubble'

function assistantMessage(tools: NonNullable<ChatMessage['tools']>): ChatMessage {
  return {
    id: 'm-tools',
    botId: 'bot_hermes',
    accountId: 'acc_hermes',
    role: 'bot',
    text: 'Done',
    createdAt: 1,
    tools
  }
}

describe('MessageBubble tool calls', () => {
  beforeEach(() => usePrefsStore.setState({ locale: 'en' }))
  afterEach(() => usePrefsStore.setState({ locale: 'en' }))

  it('collapses multiple tool calls by default and hides summaries', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: assistantMessage([
        { id: 't1', name: 'terminal', status: 'completed', summary: '{"command":"rm -rf /tmp/secret"}' },
        { id: 't2', name: 'vision_analyze', status: 'errored', summary: 'vision failed' }
      ]),
      isFirstInRun: true,
      isLastInRun: true
    }))

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('2 tools')
    expect(html).not.toContain('rm -rf /tmp/secret')
    expect(html).not.toContain('vision failed')
  })

  it('uses the tool name for a single collapsed tool', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: assistantMessage([
        { id: 't1', name: 'terminal', status: 'completed', summary: '{"command":"pwd"}' }
      ]),
      isFirstInRun: true,
      isLastInRun: true
    }))

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('terminal')
    expect(html).not.toContain('{"command":"pwd"}')
  })

  it('hides the Hermes (no content) placeholder on tool-only turns', () => {
    const message = assistantMessage([
      { id: 't1', name: 'terminal', status: 'completed', summary: '{"output":"ok"}' }
    ])
    message.text = '(no content)'

    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message,
      isFirstInRun: true,
      isLastInRun: true
    }))

    expect(html).not.toContain('(no content)')
    expect(html).toContain('terminal')
  })

  it('merges consecutive tool-only turns into the next reply', () => {
    const messages: ChatMessage[] = [
      { ...assistantMessage([{ id: 't1', name: 'terminal', status: 'completed' }]), id: 'm1', text: '(no content)' },
      { ...assistantMessage([{ id: 't1', name: 'vision_analyze', status: 'completed' }]), id: 'm2', text: '' },
      { ...assistantMessage([{ id: 't1', name: 'terminal', status: 'completed' }]), id: 'm3', text: 'Finished.' },
      { ...assistantMessage([{ id: 't1', name: 'terminal', status: 'completed' }]), id: 'm4', text: '(no content)' },
      {
        id: 'u1',
        botId: 'bot_hermes',
        accountId: 'acc_hermes',
        role: 'user',
        text: 'Next',
        createdAt: 2
      }
    ]

    const merged = mergeConsecutiveToolOnlyMessages(messages)

    expect(merged.map((message) => message.id)).toEqual(['m3', 'tool-group:m4:m4', 'u1'])
    expect(merged[0]?.tools?.map((tool) => tool.name)).toEqual(['terminal', 'vision_analyze', 'terminal'])
    expect(new Set(merged[0]?.tools?.map((tool) => tool.id)).size).toBe(3)
    expect(merged[1]?.tools?.length).toBe(1)
  })
})
