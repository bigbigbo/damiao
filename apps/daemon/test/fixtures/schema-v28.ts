import { decisionExecutionsV29, initialSchema } from '../../src/platform/schema.js'

export const withoutExecutionLedger = `
  DROP TABLE IF EXISTS decision_execution_requests;
  DROP TABLE IF EXISTS decision_executions;
`

export const initialSchemaBeforeV29 = initialSchema.replace(decisionExecutionsV29, '')

export const restoreV28Decisions = withoutExecutionLedger + `
  CREATE TABLE decisions_v28 (
    id TEXT PRIMARY KEY,
    thread_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL CHECK (kind IN ('external_write', 'app_enable')),
    proposal_json TEXT NOT NULL,
    answer_json TEXT NOT NULL DEFAULT 'null',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    expires_at TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  INSERT INTO decisions_v28 SELECT * FROM decisions;
  DROP TABLE decisions;
  ALTER TABLE decisions_v28 RENAME TO decisions;
  CREATE INDEX decisions_status_created ON decisions(status, created_at, id);
`
