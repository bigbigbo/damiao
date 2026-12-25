import { withoutExecutionLedger, withoutWorldFactCandidates } from './schema-v28.js'

// Synthetic fixture only: real v25 rollback restores the pre-upgrade backup.
export const legacySchemaFixtureSql = withoutWorldFactCandidates + withoutExecutionLedger + `
  DROP TABLE deliveries;
  DROP TABLE decision_runs;
  DROP TABLE focus;
  DROP TABLE todos;
  DROP TABLE proactive_checkpoint;
  DROP TABLE proactive_preferences;
  DROP TABLE background_token_usage;
  ALTER TABLE ambient_fragments DROP COLUMN expires_at;
  ALTER TABLE ambient_fragments DROP COLUMN baseline;
  ALTER TABLE ambient_fragments DROP COLUMN sensor_id;
  ALTER TABLE ambient_fragments DROP COLUMN connector_id;
  ALTER TABLE world_facts DROP COLUMN version;
  PRAGMA user_version = 24;
`
