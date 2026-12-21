import type { WriteTransaction } from '../../platform/sqlite-store.js'
import { changed } from './service.js'
import { DAY_MS } from './state.js'

export function fadeEligibleTodos(tx: WriteTransaction, now: Date) {
  const iso = now.toISOString()
  const { changes } = tx.db.prepare(`UPDATE todos SET state = 'faded', closed_at = ?, close_reason = 'expired_inference',
    updated_at = ?, version = version + 1
    WHERE state = 'open' AND origin = 'inferred' AND report_required = 0 AND fade_at <= ?
      AND (due_at IS NULL OR due_at <= ?) AND (snoozed_until IS NULL OR snoozed_until <= ?)
      AND NOT EXISTS (SELECT 1 FROM focus WHERE ended_at IS NULL AND (todo_id = todos.id OR subject = todos.subject))
  `).run(iso, iso, iso, new Date(now.getTime() - DAY_MS).toISOString(), iso)
  if (changes) changed(tx, 'todos')
  return changes
}
