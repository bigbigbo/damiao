import { Schema } from 'effect'

export const PairCode = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/))
export const PairResult = Schema.Struct({ pairCode: PairCode })

export const isLoopbackHostname = (host: string) => /^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(host)
export const isLoopbackHostHeader = (host: string) => /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)
export const isLoopbackPeer = (address?: string) =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
export const isForwardingHeader = (name: string) => /^(?:forwarded$|x-forwarded-|x-real-ip$|via$|tailscale-)/i.test(name)
