import { DecisionExecutionView, type Decision, type DecisionId } from '@damiao/contracts'
import { Schema } from 'effect'
import type { Connection } from '../../platform/sqlite-store.js'
import { required } from './domain.js'

const columns = `
  d.id, d.thread_id AS threadId, d.kind, d.proposal_json AS proposal, d.answer_json AS answer,
  d.status, d.expires_at AS expiresAt, d.version, d.created_at AS createdAt,
  e.execution_version AS executionVersion, e.phase, e.steps_summary_json AS steps,
  e.last_error AS lastError, e.updated_at AS updatedAt
`
type DecisionRow = Omit<Decision, 'proposal' | 'answer' | 'execution'> & {
  proposal: string; answer: string; executionVersion: number | null
  phase: string | null; steps: string | null; lastError: string | null; updatedAt: string | null
}

function decodeDecision({ executionVersion, phase, steps, lastError, updatedAt, ...row }: DecisionRow): Decision {
  return {
    ...row, proposal: JSON.parse(row.proposal), answer: JSON.parse(row.answer),
    ...(steps === null ? {} : { execution: Schema.decodeUnknownSync(DecisionExecutionView)({
      executionVersion, phase, steps: JSON.parse(steps), lastError, updatedAt,
    }) }),
  }
}

const decisions = `SELECT ${columns} FROM decisions d LEFT JOIN decision_executions e ON e.decision_id = d.id`

export function getDecision(db: Connection, id: DecisionId): Decision {
  return decodeDecision(required(db.prepare<[DecisionId], DecisionRow>(
    `${decisions} WHERE d.id = ?`,
  ).get(id), 'Decision'))
}

export function pendingDecisions(db: Connection): Decision[] {
  return db.prepare<[], DecisionRow>(`${decisions} WHERE d.status = 'pending' ORDER BY d.created_at, d.id`)
    .all().map(decodeDecision)
}
