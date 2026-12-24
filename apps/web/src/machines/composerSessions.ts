import { createActor } from 'xstate'
import { readConversationStorage, writeConversationStorage, type ConversationKey } from '../services/conversationStorage.js'
import { hasProtectedComposerInput } from '../tea/providerAuth.js'
import { composerMachine } from './composerMachine.js'

const draftStorageKey = (key: ConversationKey) => `damiao.composer-draft.v1:${key}`

export function createComposerSession(key?: ConversationKey) {
  const storageKey = key && draftStorageKey(key)
  let text = (storageKey && readConversationStorage(storageKey)) ?? ''
  const actor = createActor(composerMachine, { input: text })
  const uploads = new AbortController()
  if (storageKey) {
    actor.subscribe(({ context }) => {
      if (context.draft === text) return
      text = context.draft
      writeConversationStorage(storageKey, text || null)
    })
  }
  return {
    actor,
    uploadSignal: uploads.signal,
    dispose() {
      uploads.abort()
      actor.stop()
    },
  }
}

export type ComposerSession = ReturnType<typeof createComposerSession>

export function prefillEmptyComposer(session: ComposerSession, prompt: string) {
  const snapshot = session.actor.getSnapshot()
  if (snapshot.matches('submitting') || hasProtectedComposerInput(snapshot.context)) return
  session.actor.start()
  session.actor.send({ type: 'CHANGE_DRAFT', value: prompt })
}

export function createComposerSessions() {
  const sessions = new Map<ConversationKey, ComposerSession>()
  return {
    get(key: ConversationKey) {
      let session = sessions.get(key)
      if (!session) {
        session = createComposerSession(key)
        sessions.set(key, session)
      }
      return session
    },
    dispose() {
      for (const session of sessions.values()) session.dispose()
      sessions.clear()
    },
    discard(key: ConversationKey) {
      sessions.get(key)?.dispose()
      sessions.delete(key)
      writeConversationStorage(draftStorageKey(key), null)
    },
  }
}
