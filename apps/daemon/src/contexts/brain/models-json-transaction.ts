import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Schema } from 'effect'
import type { AgentHomeLock } from '../../platform/agent-home-lock.js'
import { configConflict, configJson, lockPiConfig, parseAuth, parseModelsForDisplay, readSecureText, writeSecureText } from './pi-config-files.js'

const Entry = Schema.Struct({
  before: Schema.NullOr(Schema.String),
  after: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
})
const Journal = Schema.Struct({ models: Entry, auth: Schema.optionalKey(Entry) })
const decodeJournal = Schema.decodeUnknownSync(Schema.fromJsonString(Journal), { onExcessProperty: 'error' })
const digest = (contents: string | null) => createHash('sha256').update(contents === null ? '\0' : `\x01${contents}`).digest('hex')

export function makeModelsTransaction(directory: string, fence: AgentHomeLock['Service']) {
  const modelsPath = join(directory, 'models.json')
  const authPath = join(directory, 'auth.json')
  const journalPath = join(directory, 'pending-relay-tx.json')
  const loadJournal = () => {
    try {
      const contents = readSecureText(journalPath)
      if (contents === null) return undefined
      const journal = decodeJournal(contents)
      // Old journals may restore original JSONC bytes, but no new edit may rewrite them.
      parseModelsForDisplay(journal.models.before)
      if (journal.auth) parseAuth(journal.auth.before)
      return journal
    } catch { throw configConflict('pending-relay-tx.json') }
  }
  const withLock = async <A>(work: (holdAuth: () => void, commit: <T>(write: () => T) => T) => Promise<A>) => {
    const modelsLock = lockPiConfig(modelsPath, fence)
    let authLock: ReturnType<typeof lockPiConfig> | undefined
    try {
      return await work(() => { authLock ??= lockPiConfig(authPath, fence) }, (write) => fence.commit(() => {
        modelsLock.check()
        authLock?.check()
        return write()
      }))
    } finally {
      try { authLock?.release() } finally { modelsLock.release() }
    }
  }
  const restore = (journal: typeof Journal.Type) => {
    const files = [
      { path: modelsPath, entry: journal.models },
      ...(journal.auth ? [{ path: authPath, entry: journal.auth }] : []),
    ].map(({ path, entry }) => ({ path, entry, current: readSecureText(path) }))
    // Never roll back edits made by another process or replace files we cannot identify.
    for (const { entry, current } of files) {
      if (current !== entry.before && digest(current) !== entry.after) throw configConflict('pending-relay-tx.json')
    }
    for (const { path, entry, current } of files) {
      if (current !== entry.before) writeSecureText(path, entry.before)
    }
    writeSecureText(journalPath, null)
  }
  return {
    modelsPath, authPath,
    assertNoPending() {
      if (loadJournal()) throw configConflict('pending-relay-tx.json')
    },
    async recover() {
      if (!loadJournal()) return
      await withLock(async (holdAuth, commit) => {
        const journal = loadJournal()
        if (!journal) return
        if (journal.auth) holdAuth()
        commit(() => restore(journal))
      })
    },
    withLockedFiles: <A>(work: (files: {
      holdAuth: () => void
      publish: <T>(changes: {
        models: { before: string | null; after: string }
        auth?: { before: string | null; after: string }
      }, verify: () => Promise<T>, syncRollback: () => Promise<unknown>) => Promise<T>
    }) => Promise<A>) => withLock(async (holdAuth, commit) => {
      if (loadJournal()) throw configConflict('pending-relay-tx.json')
      return work({
        holdAuth,
        async publish({ models, auth }, verify, syncRollback) {
          const journal = {
            models: { before: models.before, after: digest(models.after) },
            ...(auth && { auth: { before: auth.before, after: digest(auth.after) } }),
          }
          let prepared = false
          try {
            commit(() => {
              if (readSecureText(modelsPath) !== models.before || (auth && readSecureText(authPath) !== auth.before)) {
                throw configConflict('pending-relay-tx.json')
              }
              prepared = true
              writeSecureText(journalPath, configJson(journal))
              if (auth) writeSecureText(authPath, auth.after)
              writeSecureText(modelsPath, models.after)
            })
            const result = await verify()
            commit(() => {
              if (readSecureText(modelsPath) !== models.after || (auth && readSecureText(authPath) !== auth.after)) {
                throw configConflict('pending-relay-tx.json')
              }
              writeSecureText(journalPath, null)
            })
            return result
          } catch (error) {
            if (prepared) {
              commit(() => restore(journal))
              await syncRollback()
            }
            throw error
          }
        },
      })
    }),
  }
}
