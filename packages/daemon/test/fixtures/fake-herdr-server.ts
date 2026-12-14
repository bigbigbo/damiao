import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import type { HerdrSubscription } from '../../src/platform/herdr-socket-client.js'

type FakeRequest = { id: string; method: string; params: Record<string, unknown> }
type Frame = Record<string, unknown>
export const wireLine = (frame: Frame) => JSON.stringify(frame) + '\n'
const errorFrame = (id: string, code: string) => ({ id, error: { code, message: code } })

export async function startFakeHerdrServer(options: {
  panes?: Set<string>
  handle?: (request: FakeRequest, socket: Socket) => boolean | void
} = {}) {
  // Keep the path under the Unix socket length limit, including on macOS.
  const directory = await mkdtemp('/tmp/herdr-fake-')
  const path = join(directory, 'h.sock')
  const panes = options.panes ?? new Set(['w1:p1'])
  const requests: FakeRequest[] = []
  const sockets = new Set<Socket>()
  const streams = new Map<Socket, { id: string; subscriptions: HerdrSubscription[] }>()
  let connections = 0
  const server = createServer((socket) => {
    connections++
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => { sockets.delete(socket); streams.delete(socket) })
    socket.setEncoding('utf8')
    let buffer = ''
    function read(chunk: string) {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      socket.off('data', read)
      const request = JSON.parse(buffer.slice(0, end)) as FakeRequest
      requests.push(request)
      if (options.handle?.(request, socket)) return
      const { id, method, params } = request
      if (method === 'events.subscribe') {
        const subscriptions = params.subscriptions as HerdrSubscription[]
        if (subscriptions.some((entry) => entry.type === 'pane.agent_status_changed' && !panes.has(entry.pane_id))) {
          socket.end(wireLine(errorFrame(id, 'pane_not_found')))
          return
        }
        streams.set(socket, { id, subscriptions })
        socket.write(wireLine({ id, result: { type: 'subscription_started' } }))
      } else if (method === 'ping') {
        socket.end(wireLine({ id, result: { type: 'pong', version: '0.9.5', protocol: 22 } }))
      } else if (method === 'pane.read') {
        if (!panes.has(String(params.pane_id))) {
          socket.end(wireLine(errorFrame(id, 'pane_not_found')))
          return
        }
        socket.end(wireLine({ id, result: { type: 'pane_read', read: {
          text: '终端 🐱\n', source: params.source, revision: params.source === 'visible' ? 0 : 5,
          truncated: false, format: 'text', pane_id: params.pane_id,
        } } }))
      } else {
        socket.end(wireLine(errorFrame(id, 'unknown_method')))
      }
    }
    socket.on('data', read)
  })
  try {
    server.listen(path)
    await once(server, 'listening')
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }

  let closing: Promise<void> | undefined
  return {
    path, requests,
    get connections() { return connections },
    get activeConnections() { return sockets.size },
    get activeSubscriptions() { return streams.size },
    push(event: 'pane_exited' | 'pane_closed' | 'pane.agent_status_changed', paneId: string, status = 'working') {
      const method = event === 'pane.agent_status_changed' ? event : event.replace('_', '.')
      const data = { pane_id: paneId, workspace_id: paneId.split(':')[0], ...(event === 'pane.agent_status_changed'
        ? { agent_status: status } : { type: event }) }
      for (const [socket, { subscriptions }] of streams) {
        if (subscriptions.some((entry) => entry.type === method && (!('pane_id' in entry) || entry.pane_id === paneId))) {
          socket.write(wireLine({ event, data }))
        }
      }
    },
    loseEvents() {
      for (const [socket, { id }] of streams) socket.end(wireLine(errorFrame(id, 'events_lost')))
    },
    disconnect() {
      for (const socket of sockets) socket.destroy()
    },
    close() {
      return closing ??= (async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await rm(directory, { recursive: true, force: true })
      })()
    },
  }
}
