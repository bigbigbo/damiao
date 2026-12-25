import { randomUUID } from 'node:crypto'
import type { Message, WorldFactCandidateRef } from '@damiao/contracts'
import { Effect } from 'effect'
import { postAssistantMessage } from '../conversation/infra.js'
import { notifyDesktop } from '../../platform/desktop-notification.js'
import type { SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
import { fingerprint } from './context.js'

export type PiDelivery = Pick<Message, 'id' | 'content' | 'createdAt'>
export type SyncProactivePi = (message: PiDelivery) => Promise<boolean>

export function commitDelivery(tx: WriteTransaction, now: Date, runId: string,
  content: string, mode: 'quiet' | 'ring', hasStreams: () => boolean, refs: readonly WorldFactCandidateRef[] = []) {
  const material = fingerprint(content.replace(/\s+/gu, ' '))
  if (tx.db.prepare(`SELECT 1 FROM deliveries WHERE subject = 'proactive' AND intent_key = 'review' AND material_key = ?`).get(material)) return null
  const notifyVia = mode === 'ring' ? hasStreams() ? 'web' : 'daemon' : undefined
  const message = postAssistantMessage(tx, null, content, refs, { quiet: mode === 'quiet', notifyVia })
  tx.db.prepare(`INSERT INTO deliveries (id,run_id,message_id,subject,intent_key,material_key,mode,sent_at)
    VALUES (?,?,?,'proactive','review',?,?,?)`).run(randomUUID(), runId, message.id, material, mode, now.toISOString())
  return { message, notifyVia }
}

export async function notifyDelivery(delivery: NonNullable<ReturnType<typeof commitDelivery>>, title: string) {
  if (delivery.notifyVia === 'daemon') {
    await notifyDesktop({ title, body: delivery.message.content }).catch(() => undefined)
  }
}

export async function syncPendingDeliveries(store: SqliteStore['Service'], sync: SyncProactivePi) {
  const pending = await Effect.runPromise(store.read((db) => db.prepare<[], PiDelivery>(`
    SELECT m.id, m.content, m.created_at AS createdAt FROM deliveries d JOIN messages m ON m.id = d.message_id
    WHERE d.pi_synced_at IS NULL ORDER BY m.seq`).all()))
  for (const message of pending) {
    // A missing session is seeded from SQLite on the first foreground turn.
    if (!await sync(message)) break
    await Effect.runPromise(store.write(({ db }) => {
      db.prepare('UPDATE deliveries SET pi_synced_at = ? WHERE message_id = ? AND pi_synced_at IS NULL')
        .run(new Date().toISOString(), message.id)
    }))
  }
}
