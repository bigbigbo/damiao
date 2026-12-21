import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export class HerdrCommandFailure extends Error {
  constructor(readonly code: string, message = code) { super(message) }
}

/** The caller supplies the same stripped environment used for the CLI. */
export function resolveHerdrSocketPath(env: NodeJS.ProcessEnv, platform: string = process.platform): string {
  const roaming = platform === 'win32' && (env.APPDATA || (env.USERPROFILE && join(env.USERPROFILE, 'AppData', 'Roaming')))
  return env.HERDR_SOCKET_PATH || join(env.XDG_CONFIG_HOME || roaming || join(env.HOME || homedir(), '.config'), 'herdr', 'herdr.sock')
}

type JsonObject = Record<string, unknown>
type RequestOptions = { signal?: AbortSignal; timeoutMs?: number }
export type HerdrSubscription =
  | { type: 'pane.exited' | 'pane.closed' }
  | { type: 'pane.agent_status_changed'; pane_id: string }
export type HerdrPaneEvent = {
  event: 'pane_exited' | 'pane_closed' | 'pane.agent_status_changed'
  paneId: string
}
export type HerdrEventStream = { ready: Promise<void>; close(): void }

const maxFrameLength = 16 * 1024 * 1024
const invalidResponse = () => new HerdrCommandFailure('invalid_response')

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function responseResult(frame: JsonObject, id: string): JsonObject {
  if (frame.id !== id) throw invalidResponse()
  if ('error' in frame) {
    const code = isObject(frame.error) ? frame.error.code : undefined
    if ('result' in frame || typeof code !== 'string' || !/^[a-z][a-z0-9_]*$/.test(code)) throw invalidResponse()
    throw new HerdrCommandFailure(code)
  }
  if (!isObject(frame.result) || typeof frame.result.type !== 'string') throw invalidResponse()
  return frame.result
}

function paneEvent(frame: JsonObject): HerdrPaneEvent {
  const { event, data } = frame
  if (!isObject(data) || typeof data.pane_id !== 'string' || typeof data.workspace_id !== 'string') throw invalidResponse()
  if (event === 'pane_exited' || event === 'pane_closed') {
    if (data.type !== event) throw invalidResponse()
  } else if (event !== 'pane.agent_status_changed' || typeof data.agent_status !== 'string') {
    throw invalidResponse()
  }
  return { event, paneId: data.pane_id }
}

function open(
  path: string,
  request: string,
  options: RequestOptions,
  receive: (frame: JsonObject) => void,
  failed: (error: HerdrCommandFailure) => void,
) {
  const socket = createConnection(path).setEncoding('utf8')
  let frameParts: string[] = []
  let frameLength = 0
  let closed = false
  const abort = () => fail('aborted')
  const timer = setTimeout(() => fail('timeout'), options.timeoutMs ?? 10_000)
  timer.unref()

  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    socket.destroy()
  }

  function fail(code: string) {
    if (closed) return
    close()
    failed(new HerdrCommandFailure(code))
  }

  socket.on('error', ({ code }: NodeJS.ErrnoException) => {
    if (code === 'ENOENT' || code === 'ECONNREFUSED') fail('server_not_running')
    else if (code === 'EACCES' || code === 'EPERM') fail('socket_permission_denied')
    else fail('socket_error')
  })
  socket.once('close', () => {
    fail('unexpected_eof')
    socket.removeAllListeners()
  })
  socket.once('end', () => fail('unexpected_eof'))
  socket.once('connect', () => {
    if (!closed) socket.write(request)
  })
  socket.on('data', (chunk: string) => {
    try {
      let start = 0
      while (start < chunk.length && !closed) {
        const end = chunk.indexOf('\n', start)
        const part = chunk.slice(start, end < 0 ? chunk.length : end)
        frameLength += part.length
        if (frameLength > maxFrameLength) throw invalidResponse()
        frameParts.push(part)
        if (end < 0) break
        const frame: unknown = JSON.parse(frameParts.join(''))
        frameParts = []
        frameLength = 0
        start = end + 1
        if (!isObject(frame)) throw invalidResponse()
        receive(frame)
      }
    } catch (error) {
      fail(error instanceof HerdrCommandFailure ? error.code : 'invalid_response')
    }
  })
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()

  return { close, clearDeadline: () => clearTimeout(timer) }
}

export function makeHerdrSocketClient(socketPath: () => string, platform: string = process.platform) {
  const endpoint = () => platform === 'win32' ? `\\\\.\\pipe\\${socketPath()}` : socketPath()
  return {
    request(method: string, params: JsonObject, options: RequestOptions = {}): Promise<JsonObject> {
      if (options.signal?.aborted) return Promise.reject(new HerdrCommandFailure('aborted'))
      const id = randomUUID()
      const request = JSON.stringify({ id, method, params }) + '\n'
      return new Promise((resolve, reject) => {
        const connection = open(endpoint(), request, options, (frame) => {
          const result = responseResult(frame, id)
          connection.close()
          resolve(result)
        }, reject)
      })
    },

    subscribe(
      subscriptions: readonly HerdrSubscription[],
      handlers: { onEvent(event: HerdrPaneEvent): void; onStale(error: HerdrCommandFailure): void },
      options: RequestOptions = {},
    ): HerdrEventStream {
      const id = randomUUID()
      const request = JSON.stringify({ id, method: 'events.subscribe', params: { subscriptions } }) + '\n'
      let close = () => {}
      const ready = new Promise<void>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new HerdrCommandFailure('aborted'))
          return
        }
        let acknowledged = false
        const connection = open(endpoint(), request, options, (frame) => {
          if (!acknowledged) {
            if (responseResult(frame, id).type !== 'subscription_started') throw invalidResponse()
            acknowledged = true
            connection.clearDeadline()
            resolve()
            return
          }
          if ('error' in frame) responseResult(frame, id)
          handlers.onEvent(paneEvent(frame))
        }, (error) => {
          if (acknowledged) handlers.onStale(error)
          else reject(error)
        })
        close = () => {
          connection.close()
          if (!acknowledged) reject(new HerdrCommandFailure('aborted'))
        }
      })
      return { ready, close }
    },
  }
}

export type HerdrSocketClient = ReturnType<typeof makeHerdrSocketClient>
