import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, Message, MessageId, type AgentEvent, type Bootstrap, type MessagePage } from '@damiao/contracts'
import { assertProperty, schemaArbitrary } from '@damiao/testing'
import { QueryClient, type InfiniteData } from '@tanstack/react-query'
import fc from 'fast-check'
import { queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent, flattenTimelinePages } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'
import { formatStaticUnreadTitle, formatUnreadMarqueeText, shiftMarqueeFrame } from '../src/services/titleMarquee.js'

const bootstrap: Bootstrap = {
  messages: [], nextBefore: null, cursorSeq: EventSeq.make(0),
  lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 }, brief: [], pendingDecisions: [], enabledMiniApps: [],
}
const messages = fc.array(schemaArbitrary(Message, { size: 4 }), { minLength: 1, maxLength: 12 }).map((generated) =>
  generated.map((message, i): Message => ({ ...message, id: MessageId.make(`fixture-${i}`), seq: EventSeq.make(i + 1), threadId: null })),
)

function created(message: Message): AgentEvent {
  return {
    seq: message.seq, entityId: message.id, type: 'message.created', version: message.version,
    summary: { threadId: null, role: message.role, silent: message.silent ?? false }, createdAt: message.createdAt,
  }
}

test('duplicate SSE delivery and overlapping HTTP pages preserve exact chronological timeline', async () => {
  await assertProperty(fc.asyncProperty(messages, async (generated) => {
    const queryClient = new QueryClient()
    const timeline = () => queryClient.getQueryData<InfiniteData<MessagePage>>(queryKeys.timeline)!.pages
    let available: Message[] = []
    let reads = 0
    const api = createApiClient({
      getToken: () => 'fixture',
      fetchImpl: async () => {
        reads++
        return Response.json({ messages: available, nextBefore: null })
      },
    })
    try {
      applyBootstrapSnapshot(queryClient, bootstrap)
      for (const message of generated) {
        available = [...available, message]
        await applySseEvent(queryClient, api, created(message))
        const pageBeforeReplay = timeline()
        await applySseEvent(queryClient, api, created(message))
        assert.deepEqual(timeline(), pageBeforeReplay)
      }
      const wireMessages = JSON.parse(JSON.stringify(generated)) as Message[]
      assert.deepEqual(timeline().flatMap((page) => page.messages), wireMessages)
      assert.deepEqual(flattenTimelinePages([...timeline(), { messages: wireMessages.slice(0, 4) }]), wireMessages)
      assert.equal(reads, generated.length)
    } finally {
      queryClient.clear()
    }
  }), { seed: 20281, numRuns: 100 })
})

test('unread tracking counts each visible incoming message once and resets on selection', () => {
  assertProperty(fc.property(messages, (generated) => {
    const unread = createConversationUnread()
    unread.select(null)
    let expected = 0
    for (const message of generated) {
      const event = created(message)
      if (message.role !== 'user' && !message.silent) expected++
      unread.receive(event)
      unread.receive(event)
      assert.equal(unread.getSnapshot().main ?? 0, expected)
    }
    unread.select('main')
    unread.select(null)
    for (const message of generated) unread.receive(created(message))
    assert.equal(unread.getSnapshot().main ?? 0, 0)
    unread.dispose()
  }), { seed: 20282, numRuns: 100 })
})

test('unread marquee rotations preserve code points and titles never show negative counts', () => {
  assertProperty(fc.property(fc.string({ unit: 'grapheme' }), fc.integer(), fc.integer(), (title, unread, step) => {
    const marquee = formatUnreadMarqueeText(title, unread)
    const frame = shiftMarqueeFrame(marquee, step)
    assert.equal(shiftMarqueeFrame(frame, -step), marquee)
    assert.equal(formatStaticUnreadTitle(title, unread), unread > 0 ? `(${unread}) ${title}` : title)
    if (unread <= 0) assert.equal(marquee, title)
  }), { seed: 20283, numRuns: 100 })
})
