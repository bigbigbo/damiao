import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, Message, MessageId, Thread, type AgentEvent, type Bootstrap, type MessagePage } from '@damiao/contracts'
import { assertProperty, schemaArbitrary } from '@damiao/testing'
import { QueryClient, type InfiniteData } from '@tanstack/react-query'
import fc from 'fast-check'
import { projectEventMeta, projectRefreshedMeta } from '../src/queries/activityProjection.js'
import { projectLatestTimelinePage, selectConversationPages } from '../src/queries/conversationProjection.js'
import { queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent, flattenTimelinePages } from '../src/queries/sync.js'
import { projectThreadStatus, projectThreadTouch } from '../src/queries/threadProjection.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'
import { parseEventSummary } from '../src/services/payloads.js'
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

test('latest-page projection preserves older pages and selects each anchor once after replay', () => {
  assertProperty(fc.property(messages, fc.nat(), (generated, split) => {
    const older = { messages: generated.slice(0, split % generated.length), nextBefore: null }
    const head = { messages: [], nextBefore: generated[0]!.seq }
    const cache = { pages: [head, older], pageParams: [undefined, head.nextBefore] }
    const incoming = { messages: [...generated].reverse(), nextBefore: null }
    const projected = projectLatestTimelinePage(cache, incoming)
    assert.equal(projected.pages[1], older)
    assert.equal(projected.pages[0]?.nextBefore, head.nextBefore)
    assert.deepEqual(projectLatestTimelinePage(projected, incoming), projected)
    const anchor = generated[split % generated.length]!
    const selected = selectConversationPages(projected.pages, anchor.seq)
    assert.deepEqual(selected.messages, generated)
    assert.equal(selected.anchorId, anchor.id)
    assert.deepEqual(cache.pages, [head, older])
  }))
})

test('replayed SSE and stale bootstrap snapshots cannot regress the live activity cursor', () => {
  assertProperty(fc.property(messages, (generated) => {
    let meta = projectRefreshedMeta(undefined, { ...bootstrap, activeBrainMessages: [] })
    const expected = []
    for (const message of generated) {
      const event = created(message)
      const summary = parseEventSummary(event)
      meta = projectEventMeta(meta, event, summary)!
      if (message.role === 'user') expected.push(message.id)
      assert.equal(projectEventMeta(meta, event, summary), meta)
      assert.equal(meta.cursorSeq, message.seq)
      assert.deepEqual(meta.activeBrainMessages, expected)
      assert.deepEqual(projectRefreshedMeta(meta, bootstrap), meta)
    }
  }))
})

test('a stale thread transition cannot overwrite newer lifecycle or rename state', () => {
  assertProperty(fc.property(schemaArbitrary(Thread), fc.nat(100), fc.nat(100), (thread, cachedVersion, eventVersion) => {
    const cached = { ...thread, version: cachedVersion }
    const opposite = cached.status === 'open' ? 'closed' : 'open'
    const changed = projectThreadStatus(cached, opposite, eventVersion, thread.updatedAt)
    if (eventVersion < cachedVersion) assert.equal(changed, null)
    else assert.deepEqual(changed?.thread, { ...cached, status: opposite, version: eventVersion })
    const touched = projectThreadTouch(cached, 'generated title', eventVersion)
    assert.equal(touched.version, Math.max(eventVersion, cachedVersion))
    assert.equal(touched.title, cached.title ?? 'generated title')
  }))
})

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
