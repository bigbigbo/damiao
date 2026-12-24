import { dirname, join } from 'node:path'
import type { CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent'
import type { AgentHomeLock } from '../../platform/agent-home-lock.js'
import { makeModelsTransaction } from './models-json-transaction.js'
import { configJson, lockPiConfig, parseAuth, parseModels, readConfig, writeSecureText } from './pi-config-files.js'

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

export function makePiCredentials(
  path: string, fence: AgentHomeLock['Service'],
  onWrite: (before: string, after: string, refreshedProvider?: string) => void,
): Store {
  let pending = Promise.resolve<unknown>(undefined)
  const snapshot = () => {
    const { data, revision } = readConfig(path, 'auth.json', parseAuth)
    return { entries: new Map<string, Credential>(Object.entries(data)), revision }
  }
  const serialize = <A>(write: () => Promise<A>): Promise<A> => {
    const result = pending.then(write)
    pending = result.catch(() => {})
    return result
  }
  const commit = <A>(write: () => A) => {
    const directory = dirname(path)
    const modelPath = join(directory, 'models.json')
    const modelsLock = lockPiConfig(modelPath, fence)
    let authLock: ReturnType<typeof lockPiConfig> | undefined
    try {
      authLock = lockPiConfig(path, fence)
      return fence.commit(() => {
        modelsLock.check()
        authLock!.check()
        makeModelsTransaction(directory, fence).assertNoPending()
        readConfig(modelPath, 'models.json', parseModels)
        return write()
      })
    } finally {
      try { authLock?.release() } finally { modelsLock.release() }
    }
  }
  const save = ({ entries, revision }: ReturnType<typeof snapshot>, refreshedProvider?: string) => {
    const after = writeSecureText(path, configJson(Object.fromEntries(entries)))
    onWrite(revision, after, refreshedProvider)
  }
  return {
    async read(providerId, options) {
      options?.signal?.throwIfAborted()
      const credential = snapshot().entries.get(providerId)
      return credential?.type === 'api_key' && typeof credential.key === 'string'
        ? { ...credential, key: resolveStoredKey(credential.key, credential.env) }
        : credential
    },
    async list(options) {
      options?.signal?.throwIfAborted()
      return [...snapshot().entries].flatMap(([providerId, value]) => value?.type === 'api_key' || value?.type === 'oauth'
        ? [{ providerId, type: value.type }] : [])
    },
    modify: (providerId, modify, options) => serialize(async () => {
      fence.assertOwner()
      options?.signal?.throwIfAborted()
      const previous = snapshot().entries.get(providerId)
      const value = await modify(previous)
      if (!value) return previous
      return commit(() => {
        options?.signal?.throwIfAborted()
        const latest = snapshot()
        if (JSON.stringify(latest.entries.get(providerId)) !== JSON.stringify(previous)) {
          throw new Error('Pi credential changed during the operation')
        }
        latest.entries.set(providerId, value)
        const sameOAuthAccount = previous?.type === 'oauth' && value.type === 'oauth'
          && previous.accountId === value.accountId && previous.enterpriseUrl === value.enterpriseUrl
        save(latest, sameOAuthAccount ? providerId : undefined)
        return value
      })
    }),
    delete: (providerId, options) => serialize(async () => commit(() => {
      options?.signal?.throwIfAborted()
      const data = snapshot()
      if (data.entries.delete(providerId)) save(data)
    })),
  }
}
