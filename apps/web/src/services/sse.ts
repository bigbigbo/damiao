import { AgentEvent, MessageId, ThreadId, type EventSeq } from '@damiao/contracts'
import { Context, Effect, Layer, Schema } from 'effect'
import {
  CursorExpiredError,
  DecodeError,
  HttpError,
  NetworkError,
  UnauthorizedError,
} from './errors.js'

export const browserFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

export class FetchTransport extends Context.Service<FetchTransport, { readonly fetch: typeof fetch }>()(
  '@damiao/web/FetchTransport',
) {
  static readonly live = Layer.succeed(this, { fetch: browserFetch })
}

export interface SseRawFrame {
  readonly id?: string
  readonly event?: string
  readonly data: string
}

export interface ParsedSseChunk {
  readonly frames: ReadonlyArray<SseRawFrame>
  readonly remainder: string
}

export function parseSseFrames(input: string): ParsedSseChunk {
  const normalized = input.replace(/\r\n/g, '\n')
  const frames: SseRawFrame[] = []
  let start = 0

  while (true) {
    const boundary = normalized.indexOf('\n\n', start)
    if (boundary === -1) break

    const block = normalized.slice(start, boundary)
    start = boundary + 2

    if (!block.trim()) continue

    let id: string | undefined
    let event: string | undefined
    const dataLines: string[] = []

    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const colonIndex = line.indexOf(':')
      const field = colonIndex === -1 ? line : line.slice(0, colonIndex)
      let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1)
      if (value.startsWith(' ')) value = value.slice(1)

      if (field === 'id') id = value
      else if (field === 'event') event = value
      else if (field === 'data') dataLines.push(value)
    }

    if (dataLines.length > 0) {
      frames.push({ id, event, data: dataLines.join('\n') })
    }
  }

  return { frames, remainder: normalized.slice(start) }
}

export const BrainActivityStepFrame = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['tool', 'steer', 'compaction']),
  toolName: Schema.optionalKey(Schema.String),
  label: Schema.String,
  status: Schema.Literals(['running', 'done', 'error']),
  durationMs: Schema.optionalKey(Schema.Number),
})
export type BrainActivityStepFrame = Schema.Schema.Type<typeof BrainActivityStepFrame>

export const BrainDeltaFrame = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  text: Schema.String,
  thinkingDelta: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.Literals(['thinking', 'tool', 'replying', 'compacting'])),
  step: Schema.optionalKey(BrainActivityStepFrame),
})
export type BrainDeltaFrame = Schema.Schema.Type<typeof BrainDeltaFrame>

const decodeAgentEvent = Schema.decodeUnknownEffect(AgentEvent)
const decodeBrainDelta = Schema.decodeUnknownEffect(BrainDeltaFrame)

export function decodeSseFrame(frame: SseRawFrame): Effect.Effect<AgentEvent, DecodeError> {
  return Effect.try({
    try: () => JSON.parse(frame.data) as unknown,
    catch: (cause) => new DecodeError({
      message: `Invalid SSE JSON payload: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  }).pipe(
    Effect.flatMap((parsed) =>
      decodeAgentEvent(parsed).pipe(
        Effect.mapError((error) => new DecodeError({ message: error.message })),
      ),
    ),
  )
}

export function decodeBrainDeltaFrame(frame: SseRawFrame): Effect.Effect<BrainDeltaFrame, DecodeError> {
  return Effect.try({
    try: () => JSON.parse(frame.data) as unknown,
    catch: (cause) => new DecodeError({
      message: `Invalid brain.delta JSON payload: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  }).pipe(
    Effect.flatMap((parsed) =>
      decodeBrainDelta(parsed).pipe(
        Effect.mapError((error) => new DecodeError({ message: error.message })),
      ),
    ),
  )
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown }
    if (typeof payload?.error === 'string' && payload.error.trim().length > 0) {
      return payload.error
    }
  } catch {
    // Fallback to statusText below when error body is not JSON.
  }
  return response.statusText || `HTTP ${response.status}`
}

export interface StreamEventsOptions {
  readonly baseUrl?: string
  readonly token: string
  readonly after?: EventSeq
  readonly signal: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly onOpen?: () => void
  readonly onEvent: (event: AgentEvent) => void
  readonly onDelta?: (delta: BrainDeltaFrame) => void
}

export type StreamEventsError =
  | UnauthorizedError
  | CursorExpiredError
  | HttpError
  | NetworkError
  | DecodeError

export function streamEventsWithTransport(options: Omit<StreamEventsOptions, 'fetchImpl'>) {
  return FetchTransport.use(({ fetch }) => streamEvents({ ...options, fetchImpl: fetch }))
}

export function streamEvents(
  options: StreamEventsOptions,
): Effect.Effect<void, StreamEventsError> {
  const fetchFn = options.fetchImpl ?? browserFetch
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '')
  const query = options.after !== undefined ? `?after=${encodeURIComponent(String(options.after))}` : ''
  const url = `${baseUrl}/v1/events/stream${query}`

  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: 'text/event-stream',
  }
  if (options.after !== undefined) {
    headers['Last-Event-ID'] = String(options.after)
  }

  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetchFn(url, { method: 'GET', headers, signal: AbortSignal.any([options.signal, signal]) }),
      catch: (cause) => new NetworkError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    })

    if (response.status === 401) {
      const message = yield* Effect.promise(() => readErrorBody(response))
      return yield* Effect.fail(new UnauthorizedError({ message }))
    }
    if (response.status === 409) {
      const message = yield* Effect.promise(() => readErrorBody(response))
      return yield* Effect.fail(new CursorExpiredError({ message }))
    }
    if (!response.ok) {
      const message = yield* Effect.promise(() => readErrorBody(response))
      return yield* Effect.fail(new HttpError({ status: response.status, message }))
    }
    if (!response.body) {
      return yield* Effect.fail(new NetworkError({ message: 'SSE response body is unavailable' }))
    }

    const body = response.body
    yield* Effect.acquireUseRelease(Effect.sync(() => body.getReader()), (reader) => Effect.gen(function* () {
      options.onOpen?.()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!options.signal.aborted) {
        const chunk = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: (cause) => new NetworkError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
        })

        if (chunk.done) {
          if (options.signal.aborted) return
          return yield* Effect.fail(new NetworkError({ message: 'SSE stream closed by server' }))
        }

        buffer += decoder.decode(chunk.value, { stream: true })
        const parsed = parseSseFrames(buffer)
        buffer = parsed.remainder

        for (const frame of parsed.frames) {
          if (frame.event === 'brain.delta') {
            const delta = yield* decodeBrainDeltaFrame(frame)
            options.onDelta?.(delta)
            continue
          }
          const event = yield* decodeSseFrame(frame)
          options.onEvent(event)
        }
      }
    }), (reader) => Effect.promise(async () => {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }))
  })
}
