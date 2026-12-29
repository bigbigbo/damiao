import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ClientRequestId,
  DecisionId,
  EventSeq,
  MessageId,
  ThreadId,
  type AgentEvent,
} from '@damiao/contracts'
import { Effect, Fiber, Layer } from 'effect'
import { createApiClient, resolveDaemonBaseUrl } from '../src/services/api.js'
import {
  CursorExpiredError,
  DecodeError,
  UnauthorizedError,
  VersionConflictError,
} from '../src/services/errors.js'
import { decodeSseFrame, FetchTransport, parseSseFrames, streamEvents, streamEventsWithTransport } from '../src/services/sse.js'

test('interrupting a layer-provided SSE client cancels its pending body read', async () => {
  const opened = Promise.withResolvers<void>()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
  const transport = Layer.succeed(FetchTransport, { fetch: async () => new Response(body) })
  const fiber = Effect.runFork(streamEventsWithTransport({
    token: 'fixture', signal: new AbortController().signal, onOpen: opened.resolve, onEvent: () => assert.fail(),
  }).pipe(Effect.provide(transport)))
  await opened.promise
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(cancelled, true)
  assert.equal(body.locked, false)
})

const TOKEN = 'b'.repeat(64)

test('default REST, SSE, image and Mini-App paths resolve on the page origin, including Tailscale', async () => {
  assert.equal(resolveDaemonBaseUrl('  '), '')
  assert.equal(resolveDaemonBaseUrl(' https://custom.example/api/// '), 'https://custom.example/api')

  for (const origin of ['http://localhost:5173', 'http://192.0.2.10:5173', 'https://remote.example.test']) {
    const requests: string[] = []
    const api = createApiClient({
      getToken: () => TOKEN,
      fetchImpl: async (url, init) => {
        assert.ok(String(url).startsWith('/v1/'))
        assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${TOKEN}`)
        requests.push(new URL(String(url), origin).href)
        return jsonResponse({ error: 'test response' }, 401)
      },
    })
    await assert.rejects(Effect.runPromise(api.bootstrap()), UnauthorizedError)
    await assert.rejects(Effect.runPromise(api.uploadImage(new File(['image'], 'qa.png'))), UnauthorizedError)
    await assert.rejects(Effect.runPromise(api.getMiniAppUi('test-app')), UnauthorizedError)
    await assert.rejects(Effect.runPromise(api.streamEvents({
      after: EventSeq.make(0), signal: new AbortController().signal, onOpen() {}, onEvent() {},
    })), UnauthorizedError)
    assert.deepEqual(requests, [
      `${origin}/v1/bootstrap`, `${origin}/v1/attachments/images`, `${origin}/v1/apps/test-app/ui`, `${origin}/v1/events/stream?after=0`,
    ])
  }
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

test('parseSseFrames handles comments, CRLF, chunked boundaries, and multi-line data', () => {
  const chunk1 = ': connected\r\n\r\nid: 4\r\ndata: {"seq":4,'
  const first = parseSseFrames(chunk1)
  assert.deepEqual(first.frames, [])
  assert.equal(first.remainder, 'id: 4\ndata: {"seq":4,')

  const chunk2 = '"type":"message.created"}\n\nid: 5\ndata: line1\ndata: line2\n\n'
  const second = parseSseFrames(first.remainder + chunk2)
  assert.equal(second.remainder, '')
  assert.deepEqual(second.frames, [
    { id: '4', event: undefined, data: '{"seq":4,"type":"message.created"}' },
    { id: '5', event: undefined, data: 'line1\nline2' },
  ])
})

test('decodeSseFrame validates AgentEvent strictly via @damiao/contracts Schema', async () => {
  const validPayload = JSON.stringify({
    seq: 7,
    type: 'decision.created',
    entityId: 'dec-7',
    version: 1,
    summary: { kind: 'app_enable', status: 'pending', threadId: null },
    createdAt: '2026-11-20T12:00:00.000Z',
  })

  const decoded = await Effect.runPromise(decodeSseFrame({ id: '7', data: validPayload }))
  assert.equal(decoded.seq, 7)
  assert.equal(decoded.type, 'decision.created')

  await assert.rejects(
    Effect.runPromise(decodeSseFrame({ data: '{"seq":"not-a-number"}' })),
    (error) => error instanceof DecodeError,
  )

  await assert.rejects(
    Effect.runPromise(decodeSseFrame({ data: '{invalid json' })),
    (error) => error instanceof DecodeError,
  )
})

test('streamEvents sends Bearer header without leaking token in URL and classifies 401/409', async () => {
  const observed: Array<{ url: string; auth: string | null; lastEventId: string | null }> = []
  const received: AgentEvent[] = []
  const controller = new AbortController()

  const eventJson = JSON.stringify({
    seq: 9,
    type: 'message.created',
    entityId: 'msg-9',
    version: 1,
    summary: { threadId: null, threadVersion: null, role: 'assistant', preview: 'ok' },
    createdAt: '2026-11-20T12:00:00.000Z',
  })

  const fetchStream: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    observed.push({
      url,
      auth: headers.get('Authorization'),
      lastEventId: headers.get('Last-Event-ID'),
    })
    return sseResponse([': connected\n\n', `id: 9\ndata: ${eventJson}\n\n`])
  }

  await Effect.runPromise(
    streamEvents({
      baseUrl: 'http://127.0.0.1:17471',
      token: TOKEN,
      after: EventSeq.make(8),
      signal: controller.signal,
      fetchImpl: fetchStream,
      onEvent: (event) => {
        received.push(event)
        controller.abort()
      },
    }),
  )

  assert.equal(received.length, 1)
  assert.equal(received[0]?.seq, 9)
  assert.equal(observed[0]?.url, 'http://127.0.0.1:17471/v1/events/stream?after=8')
  assert.equal(observed[0]?.url.includes(TOKEN), false)
  assert.equal(observed[0]?.auth, `Bearer ${TOKEN}`)
  assert.equal(observed[0]?.lastEventId, '8')

  await assert.rejects(
    Effect.runPromise(
      streamEvents({
        token: TOKEN,
        after: EventSeq.make(1),
        signal: new AbortController().signal,
        fetchImpl: async () => jsonResponse({ error: 'Cursor expired' }, 409),
        onEvent: () => {},
      }),
    ),
    (error) => error instanceof CursorExpiredError,
  )

  await assert.rejects(
    Effect.runPromise(
      streamEvents({
        token: TOKEN,
        after: EventSeq.make(1),
        signal: new AbortController().signal,
        fetchImpl: async () => jsonResponse({ error: 'Unauthorized' }, 401),
        onEvent: () => {},
      }),
    ),
    (error) => error instanceof UnauthorizedError,
  )
})

test('createApiClient encodes auto clientRequestId, decodes contracts schemas, and classifies 401/409/decode errors', async () => {
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = []
  let seqCounter = 0

  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    generateRequestId: () => ClientRequestId.make(`req-${++seqCounter}`),
    fetchImpl: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url, method, auth: headers.get('Authorization'), body })

      if (url.endsWith('/v1/messages') && method === 'POST') {
        return jsonResponse({
          message: {
            id: 'msg-1',
            seq: 1,
            threadId: null,
            role: 'user',
            content: 'Hello',
            refs: [],
            version: 1,
            createdAt: '2026-11-20T12:00:00.000Z',
          },
          threadVersion: null,
        }, 201)
      }
      if (url.includes('/v1/decisions/dec-conflict/answer')) {
        return jsonResponse({ error: 'Expected version 1, current version is 2' }, 409)
      }
      if (url.includes('/v1/decisions/dec-unauth/answer')) {
        return jsonResponse({ error: 'Unauthorized' }, 401)
      }
      if (url.includes('/v1/threads/thread-bad')) {
        return jsonResponse({ bad: true }, 200)
      }
      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  const posted = await Effect.runPromise(api.postMessage({ content: 'Hello' }))
  assert.equal(posted.message.id, MessageId.make('msg-1'))
  assert.equal(requests[0]?.auth, `Bearer ${TOKEN}`)
  assert.equal(requests[0]?.url.includes(TOKEN), false)
  assert.deepEqual(requests[0]?.body, {
    clientRequestId: 'req-1',
    expectedVersion: 0,
    content: 'Hello',
  })

  await assert.rejects(
    Effect.runPromise(
      api.answerDecision(DecisionId.make('dec-conflict'), {
        clientRequestId: ClientRequestId.make('frozen-conflict'),
        expectedVersion: 1,
        status: 'approved',
      }),
    ),
    (error) => error instanceof VersionConflictError,
  )

  await assert.rejects(
    Effect.runPromise(
      api.answerDecision(DecisionId.make('dec-unauth'), {
        clientRequestId: ClientRequestId.make('frozen-unauth'),
        expectedVersion: 1,
        status: 'approved',
      }),
    ),
    (error) => error instanceof UnauthorizedError,
  )

  await assert.rejects(
    Effect.runPromise(api.getThread(ThreadId.make('thread-bad'))),
    (error) => error instanceof DecodeError,
  )
})

test('streamEvents routes ephemeral brain delta and queue frames without advancing the durable event cursor', async () => {
  const deltas: Array<{ messageId: string; threadId: string | null; text: string }> = []
  const queueFrames: unknown[] = []
  const received: AgentEvent[] = []
  const controller = new AbortController()

  const deltaJson = JSON.stringify({
    messageId: 'msg-user-1',
    threadId: null,
    text: 'Streaming chunk ',
  })
  const queue = { queuedMessageIds: ['msg-user-2'], running: [{ messageId: 'msg-user-1', threadId: null, canSteer: true }] }
  const eventJson = JSON.stringify({
    seq: 12,
    type: 'message.created',
    entityId: 'msg-reply-1',
    version: 1,
    summary: { threadId: null, threadVersion: null, role: 'assistant', preview: 'Streaming chunk done' },
    createdAt: '2026-11-20T12:00:00.000Z',
  })

  await Effect.runPromise(
    streamEvents({
      baseUrl: 'http://127.0.0.1:17471',
      token: TOKEN,
      after: EventSeq.make(11),
      signal: controller.signal,
      fetchImpl: async (input) => {
        assert.equal(new URL(String(input)).search, '?after=11&brainQueue=1')
        return sseResponse([
          ': connected\n\n',
          `event: brain.queue\ndata: ${JSON.stringify(queue)}\n\n`,
          `event: brain.delta\ndata: ${deltaJson}\n\n`,
          `id: 12\ndata: ${eventJson}\n\n`,
        ])
      },
      onBrainQueue: (snapshot) => queueFrames.push(snapshot),
      onDelta: (delta) => {
        deltas.push(delta)
      },
      onEvent: (event) => {
        received.push(event)
        controller.abort()
      },
    }),
  )

  assert.deepEqual(deltas, [{ messageId: 'msg-user-1', threadId: null, text: 'Streaming chunk ' }])
  assert.deepEqual(queueFrames, [queue])
  assert.equal(received.length, 1)
  assert.equal(received[0]?.seq, 12)
})
