import type { JsonValue, MessageId, ThreadId } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import { HerdrCommandFailure, type HerdrGateway } from '../../platform/herdr-gateway.js'
import type { Connection, SqliteStore } from '../../platform/sqlite-store.js'
import type { BrainTool } from './domain.js'
import { activeHerdrSession, clearHerdrQuestion, getSessionWorker, recordHerdrCompletion, recordHerdrEvent, resumeHerdrSession } from './herdr-session.js'
import {
  authorizedHerdrDirectory, dispatchWithFence, herdrInput, herdrPromptState, matchesHerdrWorker, nonblankHerdrText,
  promptHerdrWorker, sendHerdrInput, verifyHerdrWorker,
} from './herdr-worker-io.js'

const strict = { onExcessProperty: 'error' } as const
const worker = nonblankHerdrText
const replySchema = Schema.Union([
  Schema.Struct({ sessionId: nonblankHerdrText, continue: Schema.Literal(true) }),
  Schema.Struct({ worker, prompt: nonblankHerdrText }),
  Schema.Struct({ worker, ...herdrInput[0].fields }),
  Schema.Struct({ worker, ...herdrInput[1].fields }),
])
const refuse = (message: string) => { throw new HerdrCommandFailure('rejected', message) }

export function herdrReplyTool(options: {
  gateway: HerdrGateway['Service']; store: SqliteStore['Service']; directory: string
  messageId: MessageId; threadId: ThreadId | null; isAccepting(): boolean; wake(): void
}): BrainTool {
  const { store, gateway } = options
  return {
    name: 'herdr_reply', parameters: replySchema,
    description: 'Send the current user’s answer to a parked worker in this chat. Select its worker ID, then provide keys, text, or prompt. To resume a paused session after the user confirms, pass sessionId and continue: true.',
    execute: async (raw, signal) => gateway.withEndpoint(async (): Promise<JsonValue> => {
      try {
        signal?.throwIfAborted()
        const input = Schema.decodeUnknownSync(replySchema, strict)(raw)
        if ('sessionId' in input) {
          const resumed = await Effect.runPromise(store.write(({ db }) => options.isAccepting()
            && resumeHerdrSession(db, input.sessionId, options.threadId, options.messageId)))
          if (!resumed) return refuse('当前消息没有可恢复的协调会话。')
          options.wake()
          return { status: 'resumed' }
        }
        const selected = await Effect.runPromise(store.write(({ db }) => {
          const row = getSessionWorker(db, input.worker)
          if (!options.isAccepting() || !row?.questionMessageId || row.threadId !== options.threadId
            || (row.control !== 'drive' && row.state !== 'exited')) return
          if (!db.prepare(`SELECT 1 FROM messages u JOIN messages q ON q.id = ? WHERE u.id = ?
            AND u.role = 'user' AND u.thread_id IS ? AND u.thread_id IS q.thread_id AND u.seq > q.seq`)
            .get(row.questionMessageId, options.messageId, options.threadId)) return
          const session = activeHerdrSession(db, row.sessionId!)
          if (session && row.state === 'exited') return clearHerdrQuestion(db, row, options.messageId) && 'acknowledged' as const
          return session && { row, session }
        }))
        if (!selected) return refuse('当前消息没有可答复的停靠工位。')
        if (selected === 'acknowledged') {
          options.wake()
          return { status: selected }
        }
        const { row, session } = selected
        const live = await verifyHerdrWorker(gateway, row, signal)
        if (!(await authorizedHerdrDirectory(options.directory, session.roots, live.cwd ?? row.cwd))) return refuse('工位目录未经授权。')
        const replyFence = (db: Connection) => {
          signal?.throwIfAborted()
          const current = getSessionWorker(db, row.id)
          if (!options.isAccepting() || activeHerdrSession(db, session.id)?.epoch !== session.epoch
            || !current || current.questionMessageId !== row.questionMessageId || current.state === 'exited'
            || current.paneId !== row.paneId || current.terminalId !== row.terminalId) refuse('协调会话已变更。')
        }
        const seq = await Effect.runPromise(store.write(({ db }) => {
          replyFence(db)
          return recordHerdrEvent(db, row, 'action', `reply:${options.messageId}:${row.questionMessageId}`, { action: 'herdr_reply', outcome: 'pending' })
        }))
        if (!seq) return refuse('这条答复可能已经送达。')
        let activation: Awaited<ReturnType<typeof promptHerdrWorker>>
        try {
          if ('prompt' in input) {
            activation = await promptHerdrWorker(gateway, live, input.prompt, signal, (send) => dispatchWithFence(store, replyFence, send))
              ?? await verifyHerdrWorker(gateway, row, signal).catch(() => undefined)
          } else await dispatchWithFence(store, replyFence, () => sendHerdrInput(gateway, live.paneId, input, signal))
        } catch (error) {
          if (error instanceof HerdrCommandFailure && error.code === 'agent_blocked') {
            await Effect.runPromise(store.write(({ db }) => db.prepare('DELETE FROM herdr_events WHERE seq = ?').run(seq)))
          }
          throw error
        }
        await Effect.runPromise(store.write(({ db }) => {
          db.prepare(`UPDATE herdr_events SET detail_json = json_set(detail_json, '$.outcome', 'sent') WHERE seq = ?`).run(seq)
          const previousState = clearHerdrQuestion(db, row, options.messageId)
          if (previousState && previousState !== 'exited' && 'prompt' in input) {
            const confirmed = activation && matchesHerdrWorker(row, activation) ? activation : null
            const state = confirmed ? herdrPromptState(live, confirmed) ?? 'needs_input' : 'needs_input'
            db.prepare('UPDATE herdr_workers SET state = ?, seen_state_seq = ?, seen_completion_seq = ? WHERE id = ?')
              .run(state, confirmed?.stateChangeSeq ?? row.seenStateSeq, confirmed?.completionSeq ?? row.seenCompletionSeq, row.id)
            if (state === 'completed') recordHerdrCompletion(db, row, confirmed?.completionSeq ?? null, confirmed?.stateChangeSeq ?? null)
          }
        }))
        options.wake()
        return { status: 'sent' }
      } catch (error) {
        return { status: 'rejected', reason: error instanceof HerdrCommandFailure ? error.message : '无法确认答复是否送达，请核对现场。' }
      }
    }),
  }
}
