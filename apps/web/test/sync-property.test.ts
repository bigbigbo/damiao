import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Decision, DecisionExecutionView, EventSeq, Message, MessageId, MessageWriteRefs, OnboardingDecisionKind, QuoteRef, Thread,
  type AgentEvent, type Bootstrap, type MessagePage,
} from '@damiao/contracts'
import { assertProperty, schemaArbitrary } from '@damiao/testing'
import { QueryClient, type InfiniteData } from '@tanstack/react-query'
import { Schema } from 'effect'
import fc from 'fast-check'
import { projectBrainDelta, projectEventMeta, projectRefreshedMeta } from '../src/queries/activityProjection.js'
import { projectLatestThreadPage, projectLatestTimelinePage, selectConversationPages } from '../src/queries/conversationProjection.js'
import { queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent, flattenTimelinePages } from '../src/queries/sync.js'
import { projectThreadRename, projectThreadStatus, projectThreadTouch } from '../src/queries/threadProjection.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'
import { parseEventSummary } from '../src/services/payloads.js'
import { BrainActivityStepFrame } from '../src/services/sse.js'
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

test('a stale latest thread page merges fresh messages without replacing the cached thread', () => {
  assertProperty(fc.property(
    schemaArbitrary(Thread), fc.nat(100), fc.integer({ min: 1, max: 100 }), messages,
    (thread, version, gap, generated) => {
      const stale = { ...thread, title: 'stale title', version }
      const current = { ...thread, title: 'current title', version: version + gap }
      const fresh = generated.map((message) => ({ ...message, threadId: thread.id, seq: EventSeq.make(message.seq + 2) }))
      const oldest = { ...fresh[0]!, id: MessageId.make('fixture-older'), seq: EventSeq.make(1) }
      const newestCached = { ...fresh[0]!, id: MessageId.make('fixture-cached'), seq: EventSeq.make(2) }
      const head = { thread: current, messages: [newestCached], nextBefore: newestCached.seq }
      const older = { thread: stale, messages: [oldest], nextBefore: null }
      const cache = { pages: [head, older], pageParams: [undefined, head.nextBefore] }
      const result = projectLatestThreadPage(cache, { thread: stale, messages: [...fresh].reverse().concat(oldest), nextBefore: null })
      assert.equal(result.pages[0]?.thread, current)
      assert.deepEqual(result.pages[0]?.messages, [newestCached, ...fresh])
      assert.equal(result.pages[0]?.nextBefore, head.nextBefore)
      assert.equal(result.pages[1], older)
    },
  ))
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

test('out-of-order decision execution and answer SSE replays never regress either version', async () => {
  const revision = Schema.Struct({
    id: Decision.fields.id, kind: OnboardingDecisionKind,
    version: Decision.fields.version, executionVersion: DecisionExecutionView.fields.executionVersion,
  })
  const createdAt = '2026-01-01T00:00:00.000Z'
  const revisions = (decision: Decision | undefined) =>
    [decision?.version, decision?.execution?.executionVersion, decision?.status]
  await assertProperty(fc.asyncProperty(
    schemaArbitrary(revision),
    fc.shuffledSubarray([0, 1, 2], { minLength: 3, maxLength: 3 }),
    async ({ id, kind, version: rawVersion, executionVersion }, ordering) => {
      const version = rawVersion % 51
      const stride = 1 + executionVersion % 20
      const draft = { id, kind, version, threadId: null, createdAt, expiresAt: null, proposal: {} }
      const execution = { updatedAt: createdAt, steps: [], lastError: null }
      const snapshots: Decision[] = [
        { ...draft, status: 'pending', answer: null,
          execution: { ...execution, phase: 'applying', executionVersion: stride } },
        { ...draft, status: 'pending', answer: null,
          execution: { ...execution, phase: 'partially_failed', executionVersion: 2 * stride } },
        { ...draft, version: version + 1, status: 'approved',
          answer: { outcome: 'partial_manual_close' },
          execution: { ...execution, phase: 'resolved_manual', executionVersion: 3 * stride } },
      ]
      let current = snapshots[0]!
      const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => Response.json(current) })
      const client = new QueryClient()
      try {
        let latest = 0
        for (const index of [1, 0, ...ordering, 2, 1, 2]) {
          current = snapshots[index]!
          await applySseEvent(client, api, {
            seq: EventSeq.make(index + 1), entityId: id, createdAt: current.createdAt,
            type: index === 2 ? 'decision.answered' : 'decision.execution_updated',
            version: index === 2 ? current.version : current.execution!.executionVersion,
            summary: index === 2 ? { kind: current.kind, status: current.status }
              : { kind: current.kind, execution: current.execution! },
          })
          latest = Math.max(latest, index)
          const expected = snapshots[latest]!
          assert.deepEqual(revisions(client.getQueryData(queryKeys.decision(id))), revisions(expected))
          const pending = client.getQueryData<Decision[]>(queryKeys.decisions)
          assert.deepEqual(pending?.map(revisions), expected.status === 'pending' ? [revisions(expected)] : [])
        }
      } finally {
        client.clear()
      }
    },
  ))
})

test('strict message write refs round trip empty or one quote and reject additions', () => {
  const decode = Schema.decodeUnknownSync(MessageWriteRefs)
  const decodeOption = Schema.decodeUnknownOption(MessageWriteRefs)
  const encode = Schema.encodeSync(MessageWriteRefs)
  assertProperty(fc.property(schemaArbitrary(QuoteRef), (quote) => {
    for (const refs of [[], [quote]]) {
      assert.deepEqual(decode(JSON.parse(JSON.stringify(encode(refs)))), refs)
    }
    assert.equal(decodeOption([{ ...quote, decisionId: quote.messageId }])._tag, 'None')
    assert.equal(decodeOption([quote, quote])._tag, 'None')
  }))
})

test('read receipts, failures, and assistant replies each remove only the completed active message', () => {
  assertProperty(fc.property(messages, fc.nat(), (generated, index) => {
    const target = generated[index % generated.length]!
    const unrelated = MessageId.make('fixture-unrelated')
    const active = [...generated.map(({ id }) => id), unrelated]
    const cursorSeq = generated[generated.length - 1]!.seq
    const meta = projectRefreshedMeta(undefined, { ...bootstrap, cursorSeq, activeBrainMessages: active })
    const base = { seq: EventSeq.make(cursorSeq + 1), version: target.version, createdAt: target.createdAt }
    const events: AgentEvent[] = [
      { ...base, type: 'message.read', entityId: target.id, summary: { threadId: null, mode: 'acknowledged' } },
      { ...base, type: 'brain.failed', entityId: target.id, summary: { reason: 'fixture failure' } },
      {
        ...base,
        type: 'message.created',
        entityId: MessageId.make('fixture-reply'),
        summary: { threadId: null, role: 'assistant', replyToMessageId: target.id },
      },
    ]
    const remaining = active.filter((id) => id !== target.id)
    Object.freeze(active)
    for (const event of events) {
      const projected = projectEventMeta(meta, event, parseEventSummary(event))
      assert.deepEqual(projected?.activeBrainMessages, remaining, event.type)
      assert.equal(projected?.cursorSeq, event.seq, event.type)
    }
  }))
})

const delta = { messageId: MessageId.make('fixture-stream'), threadId: null, text: '' }
const deltaAt = '2026-01-01T00:00:00.000Z'

test('brain delta projection preserves full thinking across arbitrarily split legacy chunks', () => {
  const chunk = fc.string({ minLength: 900, maxLength: 1_050 })
  assertProperty(fc.property(chunk, chunk, (first, second) => {
    const initial = projectBrainDelta({}, { ...delta, thinkingDelta: first }, deltaAt)
    assert.equal(initial[delta.messageId]?.thinking, first)
    const projected = projectBrainDelta(initial, { ...delta, thinkingDelta: second }, deltaAt)
    const block = projected[delta.messageId]?.blocks?.[0]
    assert.ok(block?.kind === 'thinking')
    assert.equal(block.text, `${first}${second}`)
    assert.equal(projected[delta.messageId]?.thinking, block.text)
  }))
})

test('brain delta projection keeps every tool block and upserts in place while bounding legacy steps', () => {
  const steps = fc.array(schemaArbitrary(BrainActivityStepFrame, { size: 4 }), { minLength: 41, maxLength: 48 })
  assertProperty(fc.property(steps, fc.integer({ min: 1, max: 38 }), (generated, index) => {
    const ordered = generated.map((step, i) => ({ ...step, id: `fixture-step-${i}` }))
    const projected = ordered.reduce<ReturnType<typeof projectBrainDelta>>(
      (prev, step) => projectBrainDelta(prev, { ...delta, step }, deltaAt), {},
    )
    const retained = ordered.slice(-40)
    assert.deepEqual(projected[delta.messageId]?.steps, retained)
    const original = retained[index]!
    const replacement = { ...original, label: `${original.label} (updated)` }
    const updated = projectBrainDelta(projected, { ...delta, step: replacement }, deltaAt)
    const blocks = updated[delta.messageId]?.blocks
    assert.deepEqual(blocks?.map(({ id }) => id), ordered.map(({ id }) => id))
    const updatedTool = blocks?.find((block) => block.id === replacement.id)
    assert.ok(updatedTool?.kind === 'tool')
    assert.equal(updatedTool.label, replacement.label)
    assert.deepEqual(updated[delta.messageId]?.steps, retained.map((step, i) => i === index ? replacement : step))
    assert.deepEqual(projected[delta.messageId]?.steps, retained)
  }))
})

test('a stale thread transition cannot overwrite newer lifecycle or rename state', () => {
  assertProperty(fc.property(schemaArbitrary(Thread), fc.integer({ min: 1, max: 100 }), fc.nat(100), (thread, cachedVersion, offset) => {
    const cached = Object.freeze({ ...thread, version: cachedVersion })
    const opposite = cached.status === 'open' ? 'closed' : 'open'
    const staleVersion = offset % cachedVersion
    const title = `${cached.title ?? ''} (renamed)`
    const staleCommitted = { ...cached, title, version: staleVersion }
    assert.equal(projectThreadRename(cached, title, staleVersion), cached)
    assert.equal(projectThreadStatus(cached, opposite, staleVersion, cached.updatedAt), null)
    for (const committed of [undefined, staleCommitted]) {
      const sameStatus = projectThreadStatus(cached, cached.status, staleVersion, cached.updatedAt, committed)
      assert.deepEqual(sameStatus, { thread: cached })
      assert.equal(sameStatus?.thread, cached)
    }
    for (const eventVersion of [cachedVersion, cachedVersion + offset + 1]) {
      assert.deepEqual(projectThreadRename(cached, title, eventVersion), { ...cached, title, version: eventVersion })
      const changed = projectThreadStatus(cached, opposite, eventVersion, cached.updatedAt)
      assert.deepEqual(changed?.thread, { ...cached, status: opposite, version: eventVersion })
    }
    for (const eventVersion of [staleVersion, cachedVersion, cachedVersion + offset + 1]) {
      const touched = projectThreadTouch(cached, title, eventVersion)
      assert.equal(touched.version, Math.max(eventVersion, cachedVersion))
      assert.equal(touched.title, cached.title ?? title)
    }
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
