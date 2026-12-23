import type { AgentEvent, Bootstrap, EventSeq } from '@damiao/contracts'
import { assign, fromCallback, fromPromise, setup } from 'xstate'
import { CursorExpiredError, UnauthorizedError, formatApiError } from '../services/errors.js'
import type { BrainDeltaFrame } from '../services/sse.js'

export interface ConnectionMachineInput {
  readonly initialToken?: string | null
  readonly initialPairCode?: string
  readonly exchangePair?: (code: string, signal: AbortSignal) => Promise<string>
  readonly onPairExchanged?: (token: string) => void
  readonly baseRetryMs?: number
  readonly maxRetryMs?: number
  readonly loadBootstrap: (token: string, signal: AbortSignal) => Promise<Bootstrap>
  readonly connectStream: (params: {
    readonly token: string
    readonly after: EventSeq
    readonly signal: AbortSignal
    readonly onOpen: () => void
    readonly onEvent: (event: AgentEvent) => void
    readonly onDelta?: (delta: BrainDeltaFrame) => void
  }) => Promise<void>
  readonly onBootstrap?: (snapshot: Bootstrap, meta: { readonly resync: boolean }) => void
  readonly onEvent?: (event: AgentEvent) => void
  readonly onDelta?: (delta: BrainDeltaFrame) => void
}

export interface ConnectionContext {
  readonly token: string | null
  readonly pairCode: string | undefined
  readonly exchangePair: ConnectionMachineInput['exchangePair']
  readonly onPairExchanged: ConnectionMachineInput['onPairExchanged']
  readonly cursorSeq: EventSeq | null
  readonly connected: boolean
  readonly retryCount: number
  readonly resyncCount: number
  readonly resyncPending: boolean
  readonly error: string | null
  readonly baseRetryMs: number
  readonly maxRetryMs: number
  readonly loadBootstrap: ConnectionMachineInput['loadBootstrap']
  readonly connectStream: ConnectionMachineInput['connectStream']
  readonly onBootstrap?: ConnectionMachineInput['onBootstrap']
  readonly onEvent?: ConnectionMachineInput['onEvent']
  readonly onDelta?: ConnectionMachineInput['onDelta']
}

export type ConnectionEvent =
  | { readonly type: 'SUBMIT_TOKEN'; readonly token: string }
  | { readonly type: 'CLEAR_TOKEN' }
  | { readonly type: 'STREAM_OPENED' }
  | { readonly type: 'EVENT_RECEIVED'; readonly seq: EventSeq }
  | { readonly type: 'CURSOR_EXPIRED'; readonly message: string }
  | { readonly type: 'UNAUTHORIZED'; readonly message: string }
  | { readonly type: 'STREAM_DISCONNECTED'; readonly message: string }
  | { readonly type: 'RETRY_NOW' }
  | { readonly type: 'FORCE_RESYNC' }

function isUnauthorized(error: unknown): boolean {
  if (error instanceof UnauthorizedError) return true
  return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'UnauthorizedError'
}

function isCursorExpired(error: unknown): boolean {
  if (error instanceof CursorExpiredError) return true
  return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'CursorExpiredError'
}

interface BootstrapActorInput {
  readonly token: string
  readonly loadBootstrap: ConnectionMachineInput['loadBootstrap']
}

interface StreamActorInput {
  readonly token: string
  readonly after: EventSeq
  readonly connectStream: ConnectionMachineInput['connectStream']
  readonly onEvent?: ConnectionMachineInput['onEvent']
  readonly onDelta?: ConnectionMachineInput['onDelta']
}

const bootstrapActor = fromPromise<Bootstrap, BootstrapActorInput>(({ input, signal }) =>
  input.loadBootstrap(input.token, signal),
)

const streamActor = fromCallback<ConnectionEvent, StreamActorInput>(({ input, sendBack }) => {
  const controller = new AbortController()

  void input
    .connectStream({
      token: input.token,
      after: input.after,
      signal: controller.signal,
      onOpen: () => {
        if (!controller.signal.aborted) {
          sendBack({ type: 'STREAM_OPENED' })
        }
      },
      onEvent: (event) => {
        if (controller.signal.aborted) return
        input.onEvent?.(event)
        sendBack({ type: 'EVENT_RECEIVED', seq: event.seq })
      },
      onDelta: (delta) => {
        if (controller.signal.aborted) return
        input.onDelta?.(delta)
      },
    })
    .then(() => {
      if (!controller.signal.aborted) {
        sendBack({ type: 'STREAM_DISCONNECTED', message: '事件流连接已断开，正在尝试重连。' })
      }
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted) return
      if (isCursorExpired(error)) {
        sendBack({ type: 'CURSOR_EXPIRED', message: formatApiError(error) })
        return
      }
      if (isUnauthorized(error)) {
        sendBack({ type: 'UNAUTHORIZED', message: formatApiError(error) })
        return
      }
      sendBack({ type: 'STREAM_DISCONNECTED', message: formatApiError(error) })
    })

  return () => {
    controller.abort()
  }
})

export const connectionMachine = setup({
  types: {
    input: {} as ConnectionMachineInput,
    context: {} as ConnectionContext,
    events: {} as ConnectionEvent,
  },
  actors: {
    pairActor: fromPromise<string, { code: string; exchange: NonNullable<ConnectionMachineInput['exchangePair']> }>(
      ({ input, signal }) => input.exchange(input.code, signal),
    ),
    bootstrapActor,
    streamActor,
  },
  guards: {
    hasPair: ({ context }) => context.pairCode !== undefined && context.exchangePair !== undefined,
    hasToken: ({ context }) => Boolean(context.token && context.token.trim().length > 0),
    hasNonEmptySubmittedToken: ({ event }) =>
      event.type === 'SUBMIT_TOKEN' && event.token.trim().length > 0,
    hasCursor: ({ context }) => context.cursorSeq !== null,
    hasPendingResync: ({ context }) => context.resyncPending,
    isUnauthorizedError: ({ event }) => 'error' in event && isUnauthorized(event.error),
  },
  delays: {
    reconnectDelay: ({ context }) => {
      const exponent = Math.max(0, context.retryCount - 1)
      return Math.min(context.baseRetryMs * 2 ** exponent, context.maxRetryMs)
    },
  },
}).createMachine({
  id: 'connection',
  initial: 'starting',
  context: ({ input }) => ({
    token: input.initialToken?.trim() ? input.initialToken.trim() : null,
    pairCode: input.initialPairCode,
    exchangePair: input.exchangePair,
    onPairExchanged: input.onPairExchanged,
    cursorSeq: null,
    connected: false,
    retryCount: 0,
    resyncCount: 0,
    resyncPending: false,
    error: null,
    baseRetryMs: input.baseRetryMs ?? 1000,
    maxRetryMs: input.maxRetryMs ?? 15_000,
    loadBootstrap: input.loadBootstrap,
    connectStream: input.connectStream,
    onBootstrap: input.onBootstrap,
    onEvent: input.onEvent,
    onDelta: input.onDelta,
  }),
  on: {
    SUBMIT_TOKEN: {
      guard: 'hasNonEmptySubmittedToken',
      target: '.bootstrapping',
      actions: assign({
        token: ({ event }) => event.token.trim(),
        pairCode: undefined,
        cursorSeq: null,
        connected: false,
        retryCount: 0,
        resyncPending: false,
        error: null,
      }),
    },
    CLEAR_TOKEN: {
      target: '.needsToken',
      actions: assign({
        token: null,
        pairCode: undefined,
        cursorSeq: null,
        connected: false,
        retryCount: 0,
        resyncPending: false,
        error: null,
      }),
    },
  },
  states: {
    starting: {
      always: [
        { guard: 'hasPair', target: 'exchangingPair' },
        { target: 'needsToken' },
      ],
    },
    exchangingPair: {
      invoke: {
        src: 'pairActor',
        input: ({ context }) => ({ code: context.pairCode!, exchange: context.exchangePair! }),
        onDone: {
          target: 'bootstrapping',
          actions: [
            ({ context, event }) => context.onPairExchanged?.(event.output),
            assign({ token: ({ event }) => event.output, pairCode: undefined, error: null }),
          ],
        },
        onError: {
          target: 'needsToken',
          actions: assign({ token: null, pairCode: undefined, error: '配对码已过期或不可用。请刷新页面，或手动输入连接令牌。' }),
        },
      },
    },
    needsToken: {
      always: {
        guard: 'hasToken',
        target: 'bootstrapping',
      },
    },
    bootstrapping: {
      invoke: {
        src: 'bootstrapActor',
        input: ({ context }) => ({
          token: context.token!,
          loadBootstrap: context.loadBootstrap,
        }),
        onDone: {
          target: 'streaming',
          actions: [
            ({ context, event }) => {
              context.onBootstrap?.(event.output, { resync: false })
            },
            assign({
              cursorSeq: ({ event }) => event.output.cursorSeq,
              retryCount: 0,
              connected: false,
              error: null,
            }),
          ],
        },
        onError: [
          {
            guard: 'isUnauthorizedError',
            target: 'needsToken',
            actions: assign({
              token: null,
              cursorSeq: null,
              connected: false,
              retryCount: 0,
              resyncPending: false,
              error: ({ event }) => formatApiError(event.error),
            }),
          },
          {
            target: 'reconnecting',
            actions: assign({
              connected: false,
              error: ({ event }) => formatApiError(event.error),
            }),
          },
        ],
      },
    },
    streaming: {
      invoke: {
        src: 'streamActor',
        input: ({ context }) => ({
          token: context.token!,
          after: context.cursorSeq!,
          connectStream: context.connectStream,
          onEvent: context.onEvent,
          onDelta: context.onDelta,
        }),
      },
      on: {
        STREAM_OPENED: {
          actions: assign({
            connected: true,
            retryCount: 0,
            error: null,
          }),
        },
        EVENT_RECEIVED: {
          actions: assign({
            cursorSeq: ({ context, event }) =>
              context.cursorSeq !== null && context.cursorSeq > event.seq
                ? context.cursorSeq
                : event.seq,
          }),
        },
        CURSOR_EXPIRED: {
          target: 'resyncRequired',
          actions: assign({
            connected: false,
            error: ({ event }) => event.message,
          }),
        },
        UNAUTHORIZED: {
          target: 'needsToken',
          actions: assign({
            token: null,
            cursorSeq: null,
            connected: false,
            retryCount: 0,
            resyncPending: false,
            error: ({ event }) => event.message,
          }),
        },
        STREAM_DISCONNECTED: {
          target: 'reconnecting',
          actions: assign({
            connected: false,
            error: ({ event }) => event.message,
          }),
        },
        FORCE_RESYNC: {
          target: 'resyncRequired',
          actions: assign({
            connected: false,
            error: null,
          }),
        },
      },
    },
    reconnecting: {
      entry: assign({
        retryCount: ({ context }) => context.retryCount + 1,
      }),
      after: {
        reconnectDelay: [
          { guard: 'hasPendingResync', target: 'resyncRequired' },
          { guard: 'hasCursor', target: 'streaming' },
          { target: 'bootstrapping' },
        ],
      },
      on: {
        RETRY_NOW: [
          { guard: 'hasPendingResync', target: 'resyncRequired' },
          { guard: 'hasCursor', target: 'streaming' },
          { target: 'bootstrapping' },
        ],
        FORCE_RESYNC: {
          target: 'resyncRequired',
          actions: assign({
            connected: false,
            error: null,
          }),
        },
      },
    },
    resyncRequired: {
      entry: assign({ resyncPending: true }),
      invoke: {
        src: 'bootstrapActor',
        input: ({ context }) => ({
          token: context.token!,
          loadBootstrap: context.loadBootstrap,
        }),
        onDone: {
          target: 'streaming',
          actions: [
            ({ context, event }) => {
              context.onBootstrap?.(event.output, { resync: true })
            },
            assign({
              cursorSeq: ({ event }) => event.output.cursorSeq,
              retryCount: 0,
              resyncCount: ({ context }) => context.resyncCount + 1,
              resyncPending: false,
              connected: false,
              error: null,
            }),
          ],
        },
        onError: [
          {
            guard: 'isUnauthorizedError',
            target: 'needsToken',
            actions: assign({
              token: null,
              cursorSeq: null,
              connected: false,
              retryCount: 0,
              resyncPending: false,
              error: ({ event }) => formatApiError(event.error),
            }),
          },
          {
            target: 'reconnecting',
            actions: assign({
              connected: false,
              error: ({ event }) => formatApiError(event.error),
            }),
          },
        ],
      },
    },
  },
})
