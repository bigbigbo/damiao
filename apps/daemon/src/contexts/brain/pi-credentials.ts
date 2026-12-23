import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent'
import type { AgentHomeLock } from '../../platform/agent-home-lock.js'

type Store = NonNullable<CreateModelRuntimeOptions['credentials']>
type Credential = NonNullable<Awaited<ReturnType<Store['read']>>>

function resolveStoredKey(key: string, env: Record<string, string> | undefined): string | undefined {
  // The SDK expects an app-owned store to resolve templates before returning the key.
  // Never run shell commands from credentials; keep Pi's non-command template semantics.
  if (key.startsWith('!')) return undefined
  let missing = false
  const resolved = key.replace(/\$\$|\$!|\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, bare) => {
    if (whole === '$$' || whole === '$!') return whole[1]!
    const name = braced ?? bare
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return whole
    const value = env?.[name] || process.env[name]
    if (!value) missing = true
    return value ?? ''
  })
  return missing ? undefined : resolved
}

export function makePiCredentials(path: string, fence: AgentHomeLock['Service']): Store {
  let pending = Promise.resolve<unknown>(undefined)
  const snapshot = () => {
    try {
      const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Pi credential file')
      return new Map(Object.entries(data) as [string, Credential][])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, Credential>()
      throw error
    }
  }
  const serialize = <A>(write: () => Promise<A>): Promise<A> => {
    const result = pending.then(write)
    pending = result.catch(() => {})
    return result
  }
  const save = (data: Map<string, Credential>) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(data), null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      renameSync(tmp, path)
    } finally { rmSync(tmp, { force: true }) }
  }
  return {
    async read(providerId, options) {
      options?.signal?.throwIfAborted()
      const credential = snapshot().get(providerId)
      return credential?.type === 'api_key' && typeof credential.key === 'string'
        ? { ...credential, key: resolveStoredKey(credential.key, credential.env) }
        : credential
    },
    async list(options) {
      options?.signal?.throwIfAborted()
      return [...snapshot()].flatMap(([providerId, value]) => value?.type === 'api_key' || value?.type === 'oauth'
        ? [{ providerId, type: value.type }] : [])
    },
    modify: (providerId, modify, options) => serialize(async () => {
      fence.assertOwner()
      options?.signal?.throwIfAborted()
      const previous = snapshot().get(providerId)
      const value = await modify(previous)
      if (!value) return previous
      return fence.commit(() => {
        options?.signal?.throwIfAborted()
        const latest = snapshot()
        if (JSON.stringify(latest.get(providerId)) !== JSON.stringify(previous)) {
          throw new Error('Pi credential changed during the operation')
        }
        latest.set(providerId, value)
        save(latest)
        return value
      })
    }),
    delete: (providerId, options) => serialize(async () => fence.commit(() => {
      options?.signal?.throwIfAborted()
      const data = snapshot()
      if (data.delete(providerId)) save(data)
    })),
  }
}
