import { isLoopbackHostname, isLoopbackPeer } from '@damiao/contracts'
import { Agent, buildConnector, fetch as undiciFetch } from 'undici'

export function makeModelTransport(signal: AbortSignal) {
  const connector = buildConnector({
    autoSelectFamily: true,
    lookup(hostname, options, callback) {
      if (hostname !== 'localhost') return callback(new Error('Unexpected non-loopback DNS lookup'), '', 0)
      const addresses = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]
      const allowed = options.family ? addresses.filter(({ family }) => options.family === family) : addresses
      if (options.all) return callback(null, allowed)
      const first = allowed[0]
      return first ? callback(null, first.address, first.family) : callback(new Error('Invalid loopback address family'), '', 0)
    },
  })
  const direct = new Agent({
    connect(options, callback) {
      return connector(options, (error, socket) => {
        if (error || !socket) return callback(error ?? new Error('Loopback connection failed'), null)
        if (!('remoteAddress' in socket) || !isLoopbackPeer(socket.remoteAddress)) {
          socket.destroy()
          return callback(new Error('Refusing non-loopback model peer'), null)
        }
        callback(null, socket)
      })
    },
  })
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const cancellation = init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : undefined)
    const requestSignal = cancellation ? AbortSignal.any([signal, cancellation]) : signal
    requestSignal.throwIfAborted()
    if (!isLoopbackHostname(url.hostname)) return globalThis.fetch(input, { ...init, signal: requestSignal })
    // Undici's public fetch options carry the dispatcher; DOM Request types omit it.
    return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...init as Parameters<typeof undiciFetch>[1],
      dispatcher: direct, redirect: 'error', signal: requestSignal,
    }) as unknown as Promise<Response>
  }
  return { fetch, close: () => direct.destroy() }
}
