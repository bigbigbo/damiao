import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EventSeq,
  MessageId,
  type AgentEvent,
  type Bootstrap,
} from '@damiao/contracts'
import { createActor, SimulatedClock, waitFor } from 'xstate'
import { composerMachine } from '../src/machines/composerMachine.js'
import { connectionMachine } from '../src/machines/connectionMachine.js'
import { workspaceMachine } from '../src/machines/workspaceMachine.js'
import { CursorExpiredError, NetworkError, UnauthorizedError } from '../src/services/errors.js'

const VALID_TOKEN = 'a'.repeat(64)

function sampleBootstrap(cursor: number): Bootstrap {
  return {
    messages: [],
    nextBefore: null,
    cursorSeq: EventSeq.make(cursor),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [],
    pendingDecisions: [],
    enabledMiniApps: [],
  }
}

function sampleEvent(seq: number): AgentEvent {
  return {
    seq: EventSeq.make(seq),
    type: 'message.created',
    entityId: MessageId.make(`msg-${seq}`),
    version: 1,
    summary: { threadId: null, threadVersion: null, role: 'assistant', preview: 'hello' },
    createdAt: '2026-11-20T12:00:00.000Z',
  }
}

test('pair exchange stays ahead of bootstrap, stores the returned token, and falls back on expiry', async () => {
  for (const fail of [false, true]) {
    let finish!: (token: string) => void
    let reject!: (error: Error) => void
    const calls: string[] = []
    const actor = createActor(connectionMachine, { input: {
      initialToken: 'stale',
      initialPairCode: 'pair-fixture',
      exchangePair: (code) => {
        calls.push(code)
        return new Promise((resolve, fail) => { finish = resolve; reject = fail })
      },
      onPairExchanged: (token) => calls.push(`stored:${token}`),
      loadBootstrap: async (token) => { calls.push(`bootstrap:${token}`); return sampleBootstrap(0) },
      connectStream: async ({ signal, onOpen }) => {
        onOpen()
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    } }).start()
    try {
      assert.equal(actor.getSnapshot().value, 'exchangingPair')
      assert.deepEqual(calls, ['pair-fixture'])
      if (fail) {
        reject(new Error('expired'))
        const snapshot = await waitFor(actor, (value) => value.matches('needsToken'), { timeout: 1000 })
        assert.match(snapshot.context.error ?? '', /配对码已过期/)
        assert.equal(snapshot.context.token, null)
        assert.deepEqual(calls, ['pair-fixture'])
      } else {
        finish(VALID_TOKEN)
        await waitFor(actor, (value) => value.matches('streaming'), { timeout: 1000 })
        assert.deepEqual(calls, ['pair-fixture', `stored:${VALID_TOKEN}`, `bootstrap:${VALID_TOKEN}`])
      }
      assert.equal(actor.getSnapshot().context.pairCode, undefined)
    } finally { actor.stop() }
  }
})

test('connectionMachine handles token submission, streaming cursor updates, and 409 cursor-expired resync', async () => {
  let bootstrapCalls = 0
  const bootstrapResults: Array<{ resync: boolean; cursorSeq: number }> = []
  const streamCursors: number[] = []
  let activeStreamResolve: (() => void) | null = null

  const actor = createActor(connectionMachine, {
    input: {
      baseRetryMs: 10,
      maxRetryMs: 20,
      loadBootstrap: async () => {
        bootstrapCalls += 1
        return sampleBootstrap(bootstrapCalls === 1 ? 10 : 42)
      },
      connectStream: async ({ after, signal, onOpen, onEvent }) => {
        streamCursors.push(after)
        if (streamCursors.length === 1) {
          onOpen()
          onEvent(sampleEvent(11))
          throw new CursorExpiredError({
            message: 'Event cursor is no longer valid. Reload /v1/bootstrap and reconnect.',
          })
        }
        onOpen()
        await new Promise<void>((resolve) => {
          activeStreamResolve = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      onBootstrap: (snapshot, meta) => {
        bootstrapResults.push({ resync: meta.resync, cursorSeq: snapshot.cursorSeq })
      },
    },
  })

  actor.start()
  assert.equal(actor.getSnapshot().value, 'needsToken')

  actor.send({ type: 'SUBMIT_TOKEN', token: `  ${VALID_TOKEN}  ` })

  const synced = await waitFor(
    actor,
    (snapshot) =>
      snapshot.matches('streaming')
      && snapshot.context.connected
      && snapshot.context.resyncCount === 1,
    { timeout: 2000 },
  )

  assert.equal(bootstrapCalls, 2)
  assert.deepEqual(bootstrapResults, [
    { resync: false, cursorSeq: 10 },
    { resync: true, cursorSeq: 42 },
  ])
  assert.deepEqual(streamCursors, [10, 42])
  assert.equal(synced.context.cursorSeq, 42)
  assert.equal(synced.context.token, VALID_TOKEN)

  // Verify XState connection context never stores business lists.
  assert.equal('messages' in synced.context, false)
  assert.equal('decisions' in synced.context, false)

  actor.send({ type: 'CLEAR_TOKEN' })
  assert.equal(actor.getSnapshot().value, 'needsToken')
  assert.equal(actor.getSnapshot().context.token, null)
  activeStreamResolve?.()
  actor.stop()
})

test('a failed 409 resync retains the cursor and retries the resync before streaming', async (t) => {
  const clock = new SimulatedClock()
  const resyncs: boolean[] = []
  const cursors: number[] = []
  let bootstraps = 0
  const actor = createActor(connectionMachine, {
    clock,
    input: {
      initialToken: VALID_TOKEN,
      baseRetryMs: 1,
      loadBootstrap: async () => {
        bootstraps += 1
        if (bootstraps === 2) throw new NetworkError({ message: 'Temporary outage' })
        return sampleBootstrap(bootstraps === 1 ? 10 : 42)
      },
      connectStream: async ({ after, signal, onOpen, onEvent }) => {
        cursors.push(after)
        if (cursors.length === 1) {
          onOpen()
          onEvent(sampleEvent(11))
          throw new NetworkError({ message: 'Stream disconnected' })
        }
        if (cursors.length === 2) {
          throw new CursorExpiredError({ message: 'Cursor expired' })
        }
        onOpen()
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      onBootstrap: (_, { resync }) => resyncs.push(resync),
    },
  })
  t.after(() => actor.stop())
  actor.start()
  await waitFor(actor, ({ context }) => context.retryCount === 1, { timeout: 1000 })
  clock.increment(1)
  const backingOff = await waitFor(actor, ({ context }) => context.retryCount === 2, { timeout: 1000 })
  assert.equal(backingOff.context.cursorSeq, 11)
  assert.equal(backingOff.context.connected, false)

  clock.increment(2)
  const recovered = await waitFor(actor, ({ context }) => context.connected, { timeout: 1000 })
  assert.equal(recovered.context.resyncCount, 1)
  assert.deepEqual(resyncs, [false, true])
  assert.deepEqual(cursors, [10, 11, 42])
})

test('connectionMachine returns to needsToken on 401 and reconnects after transient disconnect', async () => {
  let bootstrapAttempt = 0
  let streamAttempt = 0

  const actor = createActor(connectionMachine, {
    input: {
      initialToken: VALID_TOKEN,
      baseRetryMs: 15,
      maxRetryMs: 30,
      loadBootstrap: async () => {
        bootstrapAttempt += 1
        if (bootstrapAttempt === 1) {
          throw new UnauthorizedError({ message: 'Unauthorized' })
        }
        return sampleBootstrap(5)
      },
      connectStream: async ({ signal, onOpen }) => {
        streamAttempt += 1
        if (streamAttempt === 1) {
          throw new NetworkError({ message: 'ECONNREFUSED' })
        }
        onOpen()
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    },
  })

  actor.start()

  const rejected = await waitFor(
    actor,
    (snapshot) => snapshot.matches('needsToken') && snapshot.context.error !== null,
    { timeout: 2000 },
  )
  assert.equal(rejected.context.token, null)

  actor.send({ type: 'SUBMIT_TOKEN', token: VALID_TOKEN })

  const recovered = await waitFor(
    actor,
    (snapshot) => snapshot.matches('streaming') && snapshot.context.connected,
    { timeout: 2000 },
  )
  assert.equal(streamAttempt, 2)
  assert.equal(recovered.context.cursorSeq, 5)
  assert.equal(recovered.context.retryCount, 0)
  actor.stop()
})

test('workspaceMachine handles the sidebar and settings overlay', () => {
  const actor = createActor(workspaceMachine)
  actor.start()

  const initial = actor.getSnapshot()
  assert.deepEqual(initial.value, { overlay: 'none' })
  assert.equal(initial.context.sidebarCollapsed, false)
  const withStoredCollapse = createActor(workspaceMachine, { input: { sidebarCollapsed: true } }).start()
  assert.equal(withStoredCollapse.getSnapshot().context.sidebarCollapsed, true)
  withStoredCollapse.stop()

  actor.send({ type: 'TOGGLE_SIDEBAR' })
  assert.equal(actor.getSnapshot().context.sidebarCollapsed, true)
  actor.send({ type: 'TOGGLE_SIDEBAR' })
  assert.equal(actor.getSnapshot().context.sidebarCollapsed, false)

  actor.send({ type: 'OPEN_SETTINGS', tab: 'connectors' })
  assert.equal(actor.getSnapshot().matches({ overlay: 'settingsModal' }), true)
  assert.equal(actor.getSnapshot().context.settingsTab, 'connectors')

  actor.send({ type: 'SELECT_SETTINGS_TAB', tab: 'model' })
  assert.equal(actor.getSnapshot().context.settingsTab, 'model')

  actor.send({ type: 'CLOSE_OVERLAY' })
  assert.equal(actor.getSnapshot().matches({ overlay: 'none' }), true)

  actor.stop()
})

test('mobile navigation opens and dismisses without changing the saved desktop sidebar preference', () => {
  const actor = createActor(workspaceMachine, { input: { sidebarCollapsed: true } }).start()
  try {
    assert.equal(actor.getSnapshot().context.mobileSidebarOpen, false)
    actor.send({ type: 'OPEN_MOBILE_SIDEBAR' })
    assert.equal(actor.getSnapshot().context.mobileSidebarOpen, true)
    actor.send({ type: 'CLOSE_MOBILE_SIDEBAR' })
    assert.equal(actor.getSnapshot().context.mobileSidebarOpen, false)
    assert.equal(actor.getSnapshot().context.sidebarCollapsed, true)
  } finally {
    actor.stop()
  }
})

test('composerMachine isolates main/thread drafts and drives the submission lifecycle', () => {
  const mainComposer = createActor(composerMachine)
  const threadComposer = createActor(composerMachine)
  mainComposer.start()
  threadComposer.start()

  // Typing in the main composer leaves the thread composer untouched.
  mainComposer.send({ type: 'CHANGE_DRAFT', value: '排查 web 登录' })
  assert.equal(mainComposer.getSnapshot().context.draft, '排查 web 登录')
  assert.equal(threadComposer.getSnapshot().context.draft, '')

  // Blank submit is guarded.
  threadComposer.send({ type: 'CHANGE_DRAFT', value: '   ' })
  threadComposer.send({ type: 'SUBMIT' })
  assert.equal(threadComposer.getSnapshot().matches('idle'), true)

  // Failure retains draft; subsequent retry succeeds and resets draft.
  mainComposer.send({ type: 'SUBMIT' })
  assert.equal(mainComposer.getSnapshot().matches('submitting'), true)

  mainComposer.send({ type: 'SUBMIT_FAILED', message: 'Network error' })
  assert.equal(mainComposer.getSnapshot().matches('failed'), true)
  assert.equal(mainComposer.getSnapshot().context.error, 'Network error')
  assert.equal(mainComposer.getSnapshot().context.draft, '排查 web 登录')

  mainComposer.send({ type: 'SUBMIT' })
  mainComposer.send({ type: 'SUBMIT_SUCCEEDED' })
  assert.equal(mainComposer.getSnapshot().matches('idle'), true)
  assert.equal(mainComposer.getSnapshot().context.draft, '')
  assert.equal(mainComposer.getSnapshot().context.error, null)

  mainComposer.stop()
  threadComposer.stop()
})
