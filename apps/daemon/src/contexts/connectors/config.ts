import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NonBlank, Timestamp } from '@damiao/contracts'
import { Schema } from 'effect'
import { GITHUB_REPO_PATTERN } from './github-pr-read.js'
import { createDirectoryAsyncLock } from './store-utils.js'

export { REDACTED_SECRET_PLACEHOLDER } from './store-utils.js'

const withLock = createDirectoryAsyncLock()

export function withConnectorsConfigLock<Value>(directory: string, fn: () => Promise<Value>): Promise<Value> {
  return withLock(directory, fn)
}

export function connectorsConfigLockPendingCount(directory: string): number {
  return withLock.pendingCount(directory)
}

export function connectorsConfigPath(directory: string): string {
  return join(directory, 'connectors', 'config.json')
}

const interval = (minimum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum: 86_400 }))
const common = { enabled: Schema.Boolean, pollIntervalSec: interval(10) }
const strings = Schema.Array(NonBlank)

const LegacyConnectorsConfig = Schema.Struct({
  maxFragments: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100_000 })),
  slack: Schema.Struct({
    enabled: Schema.Boolean,
    pollIntervalSec: interval(5),
    endpointUrl: Schema.NullOr(NonBlank),
    token: Schema.NullOr(NonBlank),
    channelAllowlist: strings,
    mentionHandles: strings,
  }),
  jira: Schema.Struct({
    ...common,
    baseUrl: Schema.NullOr(NonBlank),
    email: Schema.NullOr(NonBlank),
    apiToken: Schema.NullOr(NonBlank),
    jql: NonBlank,
    projectAllowlist: strings,
  }),
  github: Schema.optionalKey(Schema.Struct({
    ...common,
    repositories: Schema.Array(NonBlank.check(Schema.isPattern(GITHUB_REPO_PATTERN))),
  })),
  updatedAt: Schema.NullOr(Timestamp),
})

export const decodeLegacyConnectorsConfig = Schema.decodeUnknownOption(LegacyConnectorsConfig)

export async function readRawConnectorsConfig(directory: string) {
  const raw = await readFile(connectorsConfigPath(directory), 'utf8')
  return Schema.decodeUnknownSync(LegacyConnectorsConfig)(JSON.parse(raw))
}
