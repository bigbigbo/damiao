const messagesSearchV22Sql = `
  CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='seq', tokenize='trigram');
  INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
  END;
  CREATE TRIGGER messages_fts_update AFTER UPDATE OF seq, content ON messages
  WHEN old.seq IS NOT new.seq OR old.content IS NOT new.content BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
    INSERT INTO messages_fts(rowid, content) VALUES (new.seq, new.content);
  END;
`

const threadsSearchSql = `
  CREATE VIRTUAL TABLE threads_fts USING fts5(thread_id UNINDEXED, title, summary, tokenize='trigram');
  INSERT INTO threads_fts(thread_id, title, summary) SELECT id, title, summary FROM threads;
  CREATE TRIGGER threads_fts_insert AFTER INSERT ON threads BEGIN
    INSERT INTO threads_fts(thread_id, title, summary) VALUES (new.id, new.title, new.summary);
  END;
  CREATE TRIGGER threads_fts_delete AFTER DELETE ON threads BEGIN
    DELETE FROM threads_fts WHERE thread_id = old.id;
  END;
  CREATE TRIGGER threads_fts_update AFTER UPDATE OF id, title, summary ON threads
  WHEN old.id IS NOT new.id OR old.title IS NOT new.title OR old.summary IS NOT new.summary BEGIN
    DELETE FROM threads_fts WHERE thread_id = old.id;
    INSERT INTO threads_fts(thread_id, title, summary) VALUES (new.id, new.title, new.summary);
  END;
`

export const migrateV21ToV22Sql = messagesSearchV22Sql + threadsSearchSql

const dropMessageSearchSql = `
  DROP TRIGGER messages_fts_insert;
  DROP TRIGGER messages_fts_delete;
  DROP TRIGGER messages_fts_update;
  DROP TABLE messages_fts;
`

const scope = (threadId: string) => `CASE WHEN ${threadId} IS NULL THEN '!m!' ELSE '!' || hex(${threadId}) || '!' END`
const scopedMessageSearchSql = `
  CREATE INDEX messages_nul_seq ON messages(seq) WHERE instr(content, char(0)) > 0;
  CREATE VIEW messages_search_content AS SELECT seq, content, ${scope('thread_id')} AS scope FROM messages;
  CREATE VIRTUAL TABLE messages_fts USING fts5(
    content, scope, content='messages_search_content', content_rowid='seq', tokenize='trigram'
  );
  INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, scope) VALUES (new.seq, new.content, ${scope('new.thread_id')});
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, scope)
      VALUES ('delete', old.seq, old.content, ${scope('old.thread_id')});
  END;
  CREATE TRIGGER messages_fts_update AFTER UPDATE OF seq, content, thread_id ON messages
  WHEN old.seq IS NOT new.seq OR old.content IS NOT new.content OR old.thread_id IS NOT new.thread_id BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, scope)
      VALUES ('delete', old.seq, old.content, ${scope('old.thread_id')});
    INSERT INTO messages_fts(rowid, content, scope) VALUES (new.seq, new.content, ${scope('new.thread_id')});
  END;
`

export const migrateV21ToV23Sql = scopedMessageSearchSql + threadsSearchSql
export const migrateV22ToV23Sql = dropMessageSearchSql + scopedMessageSearchSql

export const rollbackV23ToV21Sql = `
  BEGIN IMMEDIATE;
  ${dropMessageSearchSql}
  DROP INDEX messages_nul_seq;
  DROP VIEW messages_search_content;
  DROP TRIGGER threads_fts_insert;
  DROP TRIGGER threads_fts_delete;
  DROP TRIGGER threads_fts_update;
  DROP TABLE threads_fts;
  PRAGMA user_version = 21;
  COMMIT;
`

export const migrateV20ToV21Sql = `
  CREATE TABLE IF NOT EXISTS loop_continuations (
    loop_id TEXT PRIMARY KEY REFERENCES loops(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('armed', 'running', 'waiting', 'done', 'escalated', 'cancelled')),
    hops_used INTEGER NOT NULL DEFAULT 0,
    max_hops INTEGER NOT NULL CHECK (max_hops BETWEEN 1 AND 8),
    max_duration_minutes INTEGER NOT NULL CHECK (max_duration_minutes BETWEEN 10 AND 360),
    started_at TEXT,
    deadline_at TEXT,
    stage_note TEXT,
    last_summary TEXT,
    next_run_at TEXT,
    pending_digest TEXT,
    pending_summary TEXT,
    run_id TEXT,
    resume_touch_id TEXT,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    CHECK ((status = 'running') = (run_id IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS loop_continuations_status ON loop_continuations(status, next_run_at);
`

export const rollbackV21ToV20Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS loop_continuations;
  PRAGMA user_version = 20;
  COMMIT;
`

// Backfill after adding source_url and registering the migration helpers in sqlite-store.
export const backfillV20LoopSourceUrlsSql = `
  UPDATE loops
  SET source_url = (
    SELECT safe_http_url(json_extract(meta, '$.url'))
    FROM (
      SELECT af.*, CASE WHEN json_valid(af.metadata_json) THEN af.metadata_json ELSE '{}' END AS meta
      FROM ambient_fragments af
    ) AS af
    WHERE safe_http_url(json_extract(meta, '$.url')) IS NOT NULL AND (
      lower(sensor_thread_key(af.source, af.thread_id)) = lower(loops.source_key)
      OR lower('sensor:' || af.source || ':' || af.thread_id) = lower(loops.source_key)
      OR EXISTS (
        SELECT 1 FROM loop_objects obj WHERE obj.loop_id = loops.id AND (
          obj.object_key IN (lower(af.thread_id), source_object_key(af.thread_id))
          OR obj.object_key IN (
            SELECT source_object_key(json_extract(CASE WHEN fact.type = 'object' THEN fact.value ELSE '{}' END, '$.object'))
            FROM json_each(af.meta, '$.facts') fact
          )
        )
      )
    )
    ORDER BY af.timestamp DESC, af.rowid DESC LIMIT 1
  )
  WHERE source_url IS NULL AND state IN ('open', 'presumed_done', 'someday');
`

export const rollbackV20ToV19Sql = `
  BEGIN IMMEDIATE;
  ALTER TABLE loops DROP COLUMN source_url;
  PRAGMA user_version = 19;
  COMMIT;
`

export const proactiveTablesSql = `
  CREATE TABLE proactive_facts (
    id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL,
    focus_id TEXT,
    source TEXT NOT NULL,
    observation TEXT NOT NULL,
    prior_observation TEXT,
    fold_count INTEGER NOT NULL DEFAULT 1,
    has_deadline INTEGER NOT NULL DEFAULT 0 CHECK (has_deadline IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'coarse_held', 'filtered_out', 'waking', 'notified', 'when_back', 'shelved', 'discarded', 'expired')),
    shelved_note TEXT,
    missed_message_id TEXT REFERENCES messages(id),
    missed_status TEXT,
    missed_at TEXT,
    observed_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX proactive_facts_status_observed
    ON proactive_facts(status, observed_at DESC, id);
  CREATE INDEX proactive_facts_object_status
    ON proactive_facts(object_id, status, observed_at DESC);

  CREATE TABLE proactive_notifications (
    id TEXT PRIMARY KEY,
    focus_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('say', 'ask')),
    known_summary TEXT NOT NULL,
    fact_ids_json TEXT NOT NULL DEFAULT '[]',
    latest_fact_at TEXT,
    message_id TEXT REFERENCES messages(id),
    user_reaction TEXT NOT NULL DEFAULT 'pending'
      CHECK (user_reaction IN ('pending', 'replied', 'acted', 'dismissed', 'no_response')),
    sent_at TEXT NOT NULL,
    reacted_at TEXT
  );
  CREATE INDEX proactive_notifications_focus_sent
    ON proactive_notifications(focus_id, sent_at DESC, id);
  CREATE INDEX proactive_notifications_sent_at
    ON proactive_notifications(sent_at DESC, id);

  CREATE TABLE proactive_deferred (
    id TEXT PRIMARY KEY,
    focus_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('say', 'ask')),
    draft_content TEXT NOT NULL,
    known_summary TEXT NOT NULL,
    fact_ids_json TEXT NOT NULL DEFAULT '[]',
    options_json TEXT NOT NULL DEFAULT '[]',
    requires_user_decision INTEGER NOT NULL DEFAULT 0 CHECK (requires_user_decision IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'invalidated')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX proactive_deferred_status_created
    ON proactive_deferred(status, created_at ASC, id);

  CREATE TABLE proactive_rechecks (
    id TEXT PRIMARY KEY,
    focus_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    label TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    interval_sec INTEGER NOT NULL,
    timeout_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped', 'expired')),
    last_output_hash TEXT,
    last_output_excerpt TEXT,
    last_run_at TEXT,
    last_error TEXT,
    next_run_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX proactive_rechecks_status_next
    ON proactive_rechecks(status, next_run_at ASC, id);
  CREATE INDEX proactive_rechecks_focus
    ON proactive_rechecks(focus_id, status);

  CREATE TABLE proactive_decision_logs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('coarse_filter', 'wakeup')),
    wake_reason TEXT NOT NULL,
    presence_state TEXT NOT NULL CHECK (presence_state IN ('chatting', 'present', 'away', 'resting')),
    focus_ids_json TEXT NOT NULL DEFAULT '[]',
    input_facts_json TEXT NOT NULL DEFAULT '[]',
    decision_json TEXT NOT NULL DEFAULT 'null',
    retry_decision_json TEXT,
    gate_verdict TEXT NOT NULL,
    gate_reason TEXT,
    urgent_while_away INTEGER NOT NULL DEFAULT 0 CHECK (urgent_while_away IN (0, 1)),
    tokens_input INTEGER NOT NULL DEFAULT 0,
    tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0,
    tokens_total INTEGER NOT NULL DEFAULT 0,
    sent_message_id TEXT REFERENCES messages(id),
    user_outcome TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX proactive_decision_logs_created
    ON proactive_decision_logs(created_at DESC, id);

  CREATE TABLE proactive_presence (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    visible INTEGER NOT NULL DEFAULT 0 CHECK (visible IN (0, 1)),
    last_interaction_at TEXT,
    current_state TEXT NOT NULL DEFAULT 'away' CHECK (current_state IN ('chatting', 'present', 'away', 'resting')),
    away_since TEXT,
    last_batch_review_at TEXT,
    last_pre_arrival_recheck_date TEXT,
    updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'
  );
  INSERT INTO proactive_presence (id) VALUES (1);

  CREATE TABLE proactive_activity_days (
    logical_date TEXT PRIMARY KEY,
    first_minute INTEGER NOT NULL,
    last_minute INTEGER NOT NULL,
    sample_count INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`

export const ambientColdIndexSql = `
  CREATE TABLE ambient_fragments (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL CHECK (length(trim(source)) > 0),
    thread_id TEXT NOT NULL,
    thread_title TEXT,
    sender TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    search_text TEXT NOT NULL,
    workspace_hint TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    ingested_at TEXT NOT NULL,
    UNIQUE (source, thread_id, sender, timestamp, content_hash)
  );
  CREATE INDEX ambient_fragments_timestamp
    ON ambient_fragments(timestamp DESC, rowid DESC);
  CREATE INDEX ambient_fragments_source_ts
    ON ambient_fragments(source, timestamp DESC, rowid DESC);

  CREATE VIRTUAL TABLE ambient_fragments_fts USING fts5(
    search_text, content = 'ambient_fragments', content_rowid = 'rowid', tokenize = 'trigram'
  );
  CREATE TRIGGER ambient_fragments_insert AFTER INSERT ON ambient_fragments BEGIN
    INSERT INTO ambient_fragments_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
  CREATE TRIGGER ambient_fragments_delete AFTER DELETE ON ambient_fragments BEGIN
    INSERT INTO ambient_fragments_fts(ambient_fragments_fts, rowid, search_text)
      VALUES ('delete', old.rowid, old.search_text);
  END;
  CREATE TRIGGER ambient_fragments_update AFTER UPDATE OF search_text ON ambient_fragments BEGIN
    INSERT INTO ambient_fragments_fts(ambient_fragments_fts, rowid, search_text)
      VALUES ('delete', old.rowid, old.search_text);
    INSERT INTO ambient_fragments_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
`

export const migrateV7ToV8Sql = `
  CREATE TABLE IF NOT EXISTS herdr_watches (
    id TEXT PRIMARY KEY,
    origin_message_id TEXT NOT NULL,
    thread_id TEXT,
    goal TEXT NOT NULL,
    follow_up_instructions TEXT,
    targets_json TEXT NOT NULL,
    snapshots_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK (status IN ('watching', 'relay_pending', 'running', 'done', 'needs_attention', 'cancelled')),
    lease_owner TEXT,
    lease_expires_at INTEGER,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    delivered_message_id TEXT REFERENCES messages(id),
    delivered_thread_id TEXT REFERENCES threads(id),
    pi_synced_at TEXT,
    pi_sync_error TEXT,
    parent_watch_id TEXT REFERENCES herdr_watches(id),
    stage INTEGER NOT NULL DEFAULT 0,
    handoff_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE (parent_watch_id, stage)
  );
  CREATE INDEX IF NOT EXISTS herdr_watches_status ON herdr_watches(status, next_retry_at, lease_expires_at);
`

export const migrateV8ToV9Sql = `
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('reminder', 'readonly_query')),
    title TEXT NOT NULL,
    message_text TEXT,
    query_prompt TEXT,
    report_mode TEXT NOT NULL CHECK (report_mode IN ('always', 'on_change')),
    origin_message_id TEXT NOT NULL REFERENCES messages(id),
    thread_id TEXT REFERENCES threads(id),
    focus_id TEXT,
    timezone TEXT NOT NULL,
    rule_kind TEXT NOT NULL CHECK (rule_kind IN ('once', 'daily', 'weekdays', 'weekly')),
    rule_json TEXT NOT NULL,
    next_fire_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'cancelled', 'needs_attention')),
    baseline_digest TEXT,
    last_state_json TEXT,
    max_runs_or_budget INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_fired_at TEXT,
    last_error TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((kind = 'reminder' AND message_text IS NOT NULL AND query_prompt IS NULL AND report_mode = 'always')
      OR (kind = 'readonly_query' AND query_prompt IS NOT NULL AND message_text IS NULL)),
    CHECK (rule_kind <> 'once' OR report_mode = 'always')
  );
  CREATE INDEX schedules_due ON schedules(status, next_fire_at);

  CREATE TABLE schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(id),
    scheduled_at TEXT NOT NULL,
    actual_started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'delivered', 'no_change', 'failed', 'missed_skipped')),
    missed_count INTEGER NOT NULL DEFAULT 0,
    delivered_message_id TEXT REFERENCES messages(id),
    delivered_thread_id TEXT REFERENCES threads(id),
    tokens_used INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    error TEXT,
    pi_synced_at TEXT,
    UNIQUE (schedule_id, scheduled_at)
  );
  CREATE INDEX schedule_runs_unsynced ON schedule_runs(actual_started_at) WHERE delivered_message_id IS NOT NULL AND pi_synced_at IS NULL;

  CREATE TABLE legacy_focus_reminders (
    id INTEGER PRIMARY KEY,
    focus_key TEXT NOT NULL,
    title TEXT NOT NULL,
    remind_at TEXT NOT NULL,
    object_id TEXT NOT NULL,
    fact_ids_json TEXT NOT NULL,
    delivered_message_id TEXT REFERENCES messages(id),
    schedule_id TEXT REFERENCES schedules(id),
    status TEXT NOT NULL CHECK (status IN ('migrated', 'already_delivered', 'needs_review')),
    reason TEXT NOT NULL
  );
`

export const migrateV9ToV10Sql = `ALTER TABLE schedules ADD COLUMN query_scope_json TEXT;`

/**
 * v10 -> v11: removes the hardcoded 5-source CHECK constraint on ambient_fragments.source
 * so arbitrary Connector / Sensor SourceIds can be indexed without losing existing rows or FTS5 state.
 */
export const migrateV10ToV11Sql = `
  DROP TRIGGER IF EXISTS ambient_fragments_insert;
  DROP TRIGGER IF EXISTS ambient_fragments_delete;
  DROP TRIGGER IF EXISTS ambient_fragments_update;
  DROP TABLE IF EXISTS ambient_fragments_fts;
  DROP INDEX IF EXISTS ambient_fragments_timestamp;
  DROP INDEX IF EXISTS ambient_fragments_source_ts;

  ALTER TABLE ambient_fragments RENAME TO ambient_fragments_legacy_v10;

  ${ambientColdIndexSql}

  INSERT INTO ambient_fragments (
    rowid, id, source, thread_id, thread_title, sender, timestamp,
    content, content_hash, search_text, workspace_hint, metadata_json, ingested_at
  )
  SELECT
    rowid, id, source, thread_id, thread_title, sender, timestamp,
    content, content_hash, search_text, workspace_hint, metadata_json, ingested_at
  FROM ambient_fragments_legacy_v10;

  DROP TABLE ambient_fragments_legacy_v10;
`

export const migrateV27ToV28Sql = `
  CREATE TABLE IF NOT EXISTS onboarding_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'icebreaker_generating', 'icebreaker_failed',
      'icebreaker_sent', 'completed', 'completed_legacy', 'skipped')),
    state_version INTEGER NOT NULL DEFAULT 1,
    icebreaker_claim_id TEXT,
    icebreaker_owner_id TEXT,
    icebreaker_attempt INTEGER NOT NULL DEFAULT 0 CHECK (icebreaker_attempt >= 0),
    icebreaker_model_version TEXT,
    icebreaker_started_at TEXT,
    icebreaker_request_dispatched_at TEXT,
    icebreaker_deadline_at TEXT,
    icebreaker_error_code TEXT,
    icebreaker_error_message TEXT,
    icebreaker_message_id TEXT REFERENCES messages(id),
    icebreaker_sent_at TEXT,
    icebreaker_pi_synced_at TEXT,
    first_model_ready_at TEXT,
    completed_at TEXT,
    main_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (main_turn_count >= 0),
    counted_user_message_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(counted_user_message_ids_json)),
    rail_dismissed INTEGER NOT NULL DEFAULT 0 CHECK (rail_dismissed IN (0, 1)),
    persona_configured INTEGER NOT NULL DEFAULT 0 CHECK (persona_configured IN (0, 1)),
    orchestration_configured INTEGER NOT NULL DEFAULT 0 CHECK (orchestration_configured IN (0, 1)),
    declined_capabilities_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(declined_capabilities_json)),
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS turn_action_receipts (
    id TEXT PRIMARY KEY,
    origin_message_id TEXT NOT NULL REFERENCES messages(id),
    thread_id TEXT REFERENCES threads(id),
    action_dedupe_key TEXT NOT NULL,
    action_kind TEXT NOT NULL CHECK (action_kind IN ('todo_created', 'focus_set', 'schedule_created')),
    entity_id TEXT NOT NULL,
    title TEXT NOT NULL,
    next_fire_at TEXT,
    seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    created_at TEXT NOT NULL,
    UNIQUE(origin_message_id, action_dedupe_key)
  );
  CREATE INDEX IF NOT EXISTS turn_action_receipts_origin ON turn_action_receipts(origin_message_id, seq);
`

const decisionsV29 = (table: 'decisions' | 'decisions_v29') => `
  CREATE TABLE ${table} (
    id TEXT PRIMARY KEY,
    thread_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL CHECK (kind IN ('external_write', 'app_enable', 'profile_update', 'orchestration_setup')),
    proposal_json TEXT NOT NULL CHECK (json_valid(proposal_json)),
    answer_json TEXT NOT NULL DEFAULT 'null' CHECK (json_valid(answer_json)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    expires_at TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
`
export const rebuildDecisionsV29 = decisionsV29('decisions_v29') + `
  INSERT INTO decisions_v29 (id, thread_id, kind, proposal_json, answer_json, status, expires_at, version, created_at)
    SELECT id, thread_id, kind, proposal_json, answer_json, status, expires_at, version, created_at FROM decisions;
`

const decisionIndex = 'CREATE INDEX decisions_status_created ON decisions(status, created_at, id);'
export const replaceDecisionsV29 = `
  DROP TABLE decisions;
  ALTER TABLE decisions_v29 RENAME TO decisions;
  ${decisionIndex}
`
export const decisionExecutionsV29 = `
  CREATE TABLE decision_executions (
    decision_id TEXT PRIMARY KEY REFERENCES decisions(id),
    decision_version INTEGER NOT NULL,
    execution_version INTEGER NOT NULL DEFAULT 1,
    active_request_id TEXT NOT NULL REFERENCES client_requests(id),
    kind TEXT NOT NULL CHECK (kind IN ('profile_update', 'orchestration_setup')),
    phase TEXT NOT NULL CHECK (phase IN ('applying', 'partially_failed', 'completed', 'resolved_manual')),
    frozen_answer_json TEXT NOT NULL CHECK (json_valid(frozen_answer_json)),
    targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
    steps_summary_json TEXT NOT NULL CHECK (json_valid(steps_summary_json)),
    authorized_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE decision_execution_requests (
    client_request_id TEXT PRIMARY KEY REFERENCES client_requests(id),
    decision_id TEXT NOT NULL REFERENCES decisions(id)
  );
  CREATE INDEX decision_execution_requests_decision ON decision_execution_requests(decision_id);
`

export const migrateV29ToV30Sql = `
  CREATE TABLE IF NOT EXISTS world_fact_candidates (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES decision_runs(id) ON DELETE SET NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    fact_key TEXT NOT NULL CHECK (length(fact_key) BETWEEN 1 AND 80 AND length(CAST(fact_key AS BLOB)) = length(fact_key)
      AND fact_key GLOB '[a-z0-9]*' AND fact_key NOT GLOB '*[^a-z0-9._:-]*'),
    summary TEXT NOT NULL CHECK (length(trim(summary)) > 0),
    impact TEXT NOT NULL DEFAULT 'normal' CHECK (impact = 'normal'),
    scope_tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scope_tags_json)),
    deadline_at TEXT,
    fact_expires_at TEXT NOT NULL,
    candidate_expires_at TEXT NOT NULL,
    source_ref TEXT NOT NULL CHECK (source_ref LIKE 'feed:%' OR source_ref LIKE 'review:%'),
    source_label TEXT NOT NULL CHECK (length(trim(source_label)) > 0),
    evidence_feed_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_feed_ids_json)),
    observed_at TEXT NOT NULL,
    existing_fact_id TEXT REFERENCES world_facts(id) ON DELETE SET NULL,
    existing_summary TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'confirmed', 'dismissed', 'expired', 'superseded')),
    promoted_fact_id TEXT REFERENCES world_facts(id) ON DELETE RESTRICT,
    day_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    resolved_at TEXT,
    CHECK ((status = 'pending') = (resolved_at IS NULL)),
    CHECK (status <> 'confirmed' OR promoted_fact_id IS NOT NULL)
  );
  CREATE INDEX IF NOT EXISTS world_fact_candidates_message
    ON world_fact_candidates(message_id, created_at, id);
  CREATE INDEX IF NOT EXISTS world_fact_candidates_pending
    ON world_fact_candidates(status, candidate_expires_at, created_at);
  CREATE INDEX IF NOT EXISTS world_fact_candidates_key_status
    ON world_fact_candidates(fact_key, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS world_fact_candidates_day
    ON world_fact_candidates(day_key, created_at);
  CREATE INDEX IF NOT EXISTS world_fact_candidates_run
    ON world_fact_candidates(run_id);
  CREATE UNIQUE INDEX IF NOT EXISTS world_fact_candidates_pending_key
    ON world_fact_candidates(fact_key) WHERE status = 'pending';
`

export const initialSchema = `
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    summary_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    title TEXT,
    summary TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    thread_id TEXT REFERENCES threads(id),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    refs_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_thread_seq ON messages(thread_id, seq);

  ${decisionsV29('decisions')}
  ${decisionIndex}

  CREATE TABLE client_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_last_seen_seq INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO client_state (id) VALUES (1);

  CREATE TABLE client_requests (
    id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    request_json TEXT NOT NULL,
    response_json TEXT NOT NULL
  );
  ${decisionExecutionsV29}

  ${proactiveTablesSql}
  ${ambientColdIndexSql}
  ${migrateV7ToV8Sql}
  ${migrateV8ToV9Sql}
  ${migrateV27ToV28Sql}
  ${migrateV29ToV30Sql}
`

/** v5 -> v6: drops the delegation-era tables and columns, keeping conversation, decision, proactive and connector data. */
export const migrateV5ToV6Sql = `
  DROP TABLE IF EXISTS questions;
  DROP TABLE IF EXISTS action_outbox;
  DROP TABLE IF EXISTS episodes;
  DROP TABLE IF EXISTS commitments;
  DROP TABLE IF EXISTS memory_fts;
  DROP TABLE IF EXISTS memory_entries;

  CREATE TABLE threads_v6 (
    id TEXT PRIMARY KEY,
    title TEXT,
    summary TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
  INSERT INTO threads_v6 (id, title, summary, status, version, updated_at)
    SELECT id, title, summary, CASE WHEN anchor_message_id IS NULL THEN status ELSE 'closed' END, version, updated_at
    FROM threads;
  DROP TABLE threads;
  ALTER TABLE threads_v6 RENAME TO threads;

  CREATE TABLE messages_v6 (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    thread_id TEXT REFERENCES threads(id),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    refs_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  INSERT INTO messages_v6 (id, seq, thread_id, role, content, refs_json, version, created_at)
    SELECT id, seq, thread_id, role, content, refs_json, version, created_at FROM messages;
  DROP TABLE messages;
  ALTER TABLE messages_v6 RENAME TO messages;
  CREATE INDEX messages_thread_seq ON messages(thread_id, seq);

  CREATE TABLE decisions_v6 (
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
  INSERT INTO decisions_v6 (id, thread_id, kind, proposal_json, answer_json, status, expires_at, version, created_at)
    SELECT id, thread_id, kind, proposal_json, answer_json, status, expires_at, version, created_at
    FROM decisions
    WHERE kind IN ('external_write', 'app_enable') AND status IN ('pending', 'approved', 'rejected');
  DROP TABLE decisions;
  ALTER TABLE decisions_v6 RENAME TO decisions;
  CREATE INDEX decisions_status_created ON decisions(status, created_at, id);

  CREATE TABLE client_state_v6 (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_last_seen_seq INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO client_state_v6 (id, user_last_seen_seq, version)
    SELECT id, user_last_seen_seq, version FROM client_state;
  DROP TABLE client_state;
  ALTER TABLE client_state_v6 RENAME TO client_state;
`

/**
 * v6 -> v7: replaces legacy pre-written proactive_candidates and kernel-coupled connector tables
 * (jira_issue_snapshots, connector_sync_state, ticket_keys_json, revision_signal) with the
 * connector-agnostic proactivity tables and pure cold index.
 */
export const migrateV6ToV7Sql = `
  DROP TABLE IF EXISTS proactive_candidates;
  DROP TABLE IF EXISTS jira_issue_snapshots;
  DROP TABLE IF EXISTS connector_sync_state;

  DROP TRIGGER IF EXISTS ambient_fragments_insert;
  DROP TRIGGER IF EXISTS ambient_fragments_delete;
  DROP TRIGGER IF EXISTS ambient_fragments_update;
  DROP TABLE IF EXISTS ambient_fragments_fts;
  DROP INDEX IF EXISTS ambient_fragments_timestamp;
  DROP INDEX IF EXISTS ambient_fragments_source_ts;

  ALTER TABLE ambient_fragments RENAME TO ambient_fragments_legacy_v6;

  ${proactiveTablesSql}
  ${ambientColdIndexSql}

  INSERT INTO ambient_fragments (
    rowid, id, source, thread_id, thread_title, sender, timestamp,
    content, content_hash, search_text, workspace_hint, metadata_json, ingested_at
  )
  SELECT
    rowid, id, source, thread_id, thread_title, sender, timestamp,
    content, content_hash, search_text, workspace_hint, metadata_json, ingested_at
  FROM ambient_fragments_legacy_v6;

  DROP TABLE ambient_fragments_legacy_v6;
`

const herdrWorkersV12Schema = `
  CREATE TABLE IF NOT EXISTS herdr_workers (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL DEFAULT 'damiao' CHECK (origin = 'damiao'),
    origin_message_id TEXT NOT NULL,
    thread_id TEXT,
    watch_id TEXT REFERENCES herdr_watches(id),
    agent_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    workspace_id TEXT,
    pane_id TEXT,
    owns_workspace INTEGER NOT NULL CHECK (owns_workspace IN (0, 1)),
    cwd TEXT NOT NULL,
    repo_root TEXT,
    worktree_path TEXT,
    branch TEXT,
    base_ref TEXT,
    status TEXT NOT NULL CHECK (status IN ('starting', 'live', 'released')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    released_at TEXT
  );
`

const herdrWorkerIndexes = `
  CREATE INDEX IF NOT EXISTS herdr_workers_status ON herdr_workers(status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS herdr_workers_workspace ON herdr_workers(workspace_id, status);
  CREATE INDEX IF NOT EXISTS herdr_workers_origin ON herdr_workers(origin_message_id);
`

const herdrDispatchCountsV12Schema = `

  CREATE TABLE IF NOT EXISTS herdr_dispatch_counts (
    origin_message_id TEXT PRIMARY KEY,
    count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 6)
  );
`

export const migrateV11ToV12Sql = `
  ${herdrWorkersV12Schema}
  ${herdrWorkerIndexes}
  ${herdrDispatchCountsV12Schema}
`

/**
 * v12 -> v13: a qualified return survives an exhausted budget, a queued draft records when the model last saw it,
 * facts keep their real channel, and one ledger books every automatic proactive inference (seeded with the spend
 * already booked in decision logs).
 */
export const migrateV12ToV13Sql = `
  ALTER TABLE proactive_presence ADD COLUMN return_pending_since TEXT;
  ALTER TABLE proactive_deferred ADD COLUMN reviewed_at TEXT;
  ALTER TABLE proactive_facts ADD COLUMN channel TEXT;

  CREATE TABLE proactive_token_usage (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('wakeup', 'memory_consolidation', 'agent_patrol')),
    tokens_total INTEGER NOT NULL CHECK (tokens_total >= 0),
    created_at TEXT NOT NULL
  );
  CREATE INDEX proactive_token_usage_created ON proactive_token_usage(created_at);
  INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at)
    SELECT 'ptu_' || id, 'wakeup', tokens_total, created_at FROM proactive_decision_logs WHERE tokens_total > 0;
`

/**
 * v13 -> v14: the attention ledger (P1 shadow co-run). Purely additive; no legacy table changes. Shadow touches can
 * never book tokens, and the habit notebook stays at most 20 rows.
 */
export const migrateV13ToV14Sql = `
  CREATE TABLE loops (
    id TEXT PRIMARY KEY,
    source_key TEXT UNIQUE,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    court TEXT NOT NULL DEFAULT 'you' CHECK (court IN ('you', 'me', 'them', 'time')),
    close_by TEXT NOT NULL DEFAULT 'you' CHECK (close_by IN ('evidence', 'you')),
    probe_kind TEXT CHECK (probe_kind IN ('gh_pr', 'gh_ci', 'jira', 'git_ref', 'calendar', 'file', 'slack_thread', 'shell_ro')),
    probe_args_json TEXT NOT NULL DEFAULT '{}',
    probe_status TEXT NOT NULL DEFAULT 'none' CHECK (probe_status IN ('none', 'pending', 'ok', 'broken')),
    probe_failures INTEGER NOT NULL DEFAULT 0 CHECK (probe_failures >= 0),
    lane TEXT NOT NULL DEFAULT 'any' CHECK (lane IN ('work', 'personal', 'any')),
    project_key TEXT,
    trust TEXT NOT NULL DEFAULT 'explicit' CHECK (trust IN ('explicit', 'inferred')),
    engaged_at TEXT,
    fulfillment INTEGER NOT NULL DEFAULT 0 CHECK (fulfillment IN (0, 1)),
    blocking INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0, 1)),
    state TEXT NOT NULL DEFAULT 'open'
      CHECK (state IN ('open', 'presumed_done', 'someday', 'soft_closed', 'closed', 'dropped')),
    due_at TEXT,
    lead_hours REAL NOT NULL DEFAULT 12 CHECK (lead_hours >= 0),
    irreversible INTEGER NOT NULL DEFAULT 0 CHECK (irreversible IN (0, 1)),
    ask_line TEXT,
    options_json TEXT NOT NULL DEFAULT '[]',
    ask_digest TEXT,
    told_digest TEXT,
    last_touched_at TEXT,
    waited_work_units REAL NOT NULL DEFAULT 0 CHECK (waited_work_units >= 0),
    defer_count INTEGER NOT NULL DEFAULT 0 CHECK (defer_count >= 0),
    surface_after TEXT,
    next_verify_at TEXT,
    last_verified_at TEXT,
    unchanged_runs INTEGER NOT NULL DEFAULT 0 CHECK (unchanged_runs >= 0),
    pre_authorized TEXT,
    closed_by TEXT CHECK (closed_by IN ('evidence', 'self', 'you', 'import')),
    closed_at TEXT,
    close_note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (probe_kind IS NOT NULL OR (close_by = 'you' AND probe_status = 'none')),
    CHECK (state NOT IN ('soft_closed', 'closed') OR closed_at IS NOT NULL)
  );
  CREATE INDEX loops_state_verify ON loops(state, next_verify_at);

  CREATE TABLE loop_objects (
    loop_id TEXT NOT NULL REFERENCES loops(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL CHECK (length(object_key) > 0 AND object_key = lower(object_key)),
    PRIMARY KEY (loop_id, object_key)
  ) WITHOUT ROWID;
  CREATE INDEX loop_objects_key ON loop_objects(object_key, loop_id);

  CREATE TABLE evidence (
    id TEXT PRIMARY KEY,
    object_key TEXT NOT NULL CHECK (length(object_key) > 0),
    loop_id TEXT REFERENCES loops(id) ON DELETE CASCADE,
    probe TEXT NOT NULL,
    level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 3),
    verdict TEXT NOT NULL CHECK (verdict IN ('open', 'progressed', 'done', 'reopened', 'unknown')),
    actor_is_self INTEGER NOT NULL DEFAULT 0 CHECK (actor_is_self IN (0, 1)),
    summary TEXT NOT NULL,
    digest TEXT NOT NULL,
    observed_at TEXT NOT NULL
  );
  CREATE INDEX evidence_loop_observed ON evidence(loop_id, observed_at DESC);
  CREATE INDEX evidence_object_observed ON evidence(object_key, observed_at DESC);

  CREATE TABLE touches (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    loop_id TEXT REFERENCES loops(id) ON DELETE SET NULL,
    moment TEXT CHECK (moment IN ('arrival', 'shift', 'ps', 'wrap', 'fire')),
    lane TEXT NOT NULL CHECK (lane IN ('work', 'personal')),
    posture TEXT NOT NULL CHECK (posture IN ('card', 'tray', 'silent_close', 'quiet')),
    reason_codes_json TEXT NOT NULL DEFAULT '[]',
    candidates_json TEXT NOT NULL DEFAULT '[]',
    digest TEXT,
    rendered_by TEXT CHECK (rendered_by IN ('draft', 'template', 'llm')),
    tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0),
    shadow INTEGER NOT NULL DEFAULT 1 CHECK (shadow IN (0, 1)),
    exposed_at TEXT,
    reaction TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
    CHECK (shadow = 0 OR (tokens = 0 AND (rendered_by IS NULL OR rendered_by <> 'llm')))
  );
  CREATE INDEX touches_at ON touches(at DESC);
  CREATE INDEX touches_loop_at ON touches(loop_id, at DESC);

  CREATE TABLE habits (
    key TEXT PRIMARY KEY CHECK (length(trim(key)) > 0),
    sentence TEXT NOT NULL CHECK (length(trim(sentence)) > 0),
    stats_json TEXT NOT NULL DEFAULT '{}',
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    updated_at TEXT NOT NULL
  );
  CREATE TRIGGER habits_cap BEFORE INSERT ON habits WHEN (SELECT COUNT(*) FROM habits) >= 20
  BEGIN SELECT RAISE(ABORT, 'habits are capped at 20 rows'); END;
`

/** Manual v14 -> v13 rollback: drops only the attention ledger, run before reverting to code that only knows v13. */
export const rollbackV14ToV13Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS touches;
  DROP TABLE IF EXISTS evidence;
  DROP TABLE IF EXISTS loop_objects;
  DROP TABLE IF EXISTS habits;
  DROP TABLE IF EXISTS loops;
  PRAGMA user_version = 13;
  COMMIT;
`

/** Manual v13 -> v12 rollback, run before reverting to code that only knows v12. */
export const rollbackV13ToV12Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS proactive_token_usage;
  ALTER TABLE proactive_facts DROP COLUMN channel;
  ALTER TABLE proactive_deferred DROP COLUMN reviewed_at;
  ALTER TABLE proactive_presence DROP COLUMN return_pending_since;
  PRAGMA user_version = 12;
  COMMIT;
`

const herdrIncidentsV15Schema = `
  CREATE TABLE herdr_incidents (
    id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL REFERENCES herdr_workers(id),
    pane_id TEXT,
    agent_name TEXT NOT NULL,
    thread_id TEXT,
    terminal_id TEXT,
    watch_id TEXT REFERENCES herdr_watches(id),
    category TEXT NOT NULL CHECK (category IN ('workspace_trust', 'cli_update_prompt', 'quota_exhausted', 'network_error', 'permission_or_unknown')),
    summary TEXT NOT NULL,
    evidence_excerpt TEXT NOT NULL,
    options_json TEXT NOT NULL,
    suggested_actions_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX herdr_incidents_open_worker ON herdr_incidents(worker_id, category) WHERE status = 'open';
  CREATE INDEX herdr_incidents_open_recent ON herdr_incidents(updated_at DESC) WHERE status = 'open';
`

export const migrateV14ToV15Sql = `
  ALTER TABLE herdr_workers ADD COLUMN terminal_id TEXT;
  ALTER TABLE herdr_workers ADD COLUMN agent_session_id TEXT;

${herdrIncidentsV15Schema}
`

export const rollbackV15ToV14Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS herdr_incidents;
  ALTER TABLE herdr_workers DROP COLUMN agent_session_id;
  ALTER TABLE herdr_workers DROP COLUMN terminal_id;
  PRAGMA user_version = 14;
  COMMIT;
`

export const migrateV15ToV16Sql = `
  ALTER TABLE herdr_workers ADD COLUMN last_prompt TEXT;
`

export const rollbackV16ToV15Sql = `
  BEGIN IMMEDIATE;
  ALTER TABLE herdr_workers DROP COLUMN last_prompt;
  PRAGMA user_version = 15;
  COMMIT;
`

export const migrateV16ToV17Sql = `
  CREATE TABLE IF NOT EXISTS world_facts (
    id TEXT PRIMARY KEY,
    fact_key TEXT NOT NULL UNIQUE,
    summary TEXT NOT NULL,
    impact TEXT NOT NULL CHECK (impact IN ('normal', 'global')),
    scope_tags_json TEXT NOT NULL DEFAULT '[]',
    deadline_at TEXT,
    expires_at TEXT NOT NULL,
    source_ref TEXT,
    observed_at TEXT NOT NULL,
    last_announced_at TEXT,
    pending_notice TEXT CHECK (pending_notice IN ('changed', 'dismissed')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'expired', 'dismissed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_world_facts_active_exp ON world_facts (status, expires_at);
  UPDATE loops SET trust = 'explicit' WHERE trust = 'inferred'
    AND (COALESCE(source_key, '') NOT LIKE 'sensor:%' OR engaged_at IS NOT NULL);
`

export const rollbackV17ToV16Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS world_facts;
  PRAGMA user_version = 16;
  COMMIT;
`

const herdrWorkerCoordinationColumns = [
  'session_id TEXT',
  "control TEXT NOT NULL DEFAULT 'observe' CHECK (control IN ('drive', 'observe'))",
  "state TEXT NOT NULL DEFAULT 'starting' CHECK (state IN ('starting', 'working', 'needs_input', 'completed', 'exited'))",
  'seen_state_seq INTEGER',
  'seen_completion_seq INTEGER',
  'block_hash TEXT',
  'auto_streak INTEGER NOT NULL DEFAULT 0',
  'same_block_count INTEGER NOT NULL DEFAULT 0',
  'question_message_id TEXT',
] as const

export const migrateV17ToV18Sql = `
  CREATE TABLE herdr_sessions (
    id TEXT PRIMARY KEY,
    origin_message_id TEXT NOT NULL,
    thread_id TEXT,
    goal TEXT NOT NULL,
    context_files_json TEXT NOT NULL DEFAULT '[]',
    roots_json TEXT NOT NULL DEFAULT '[]',
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('active', 'delivered', 'cancelled')),
    needs_attention INTEGER NOT NULL DEFAULT 0 CHECK (needs_attention IN (0, 1)),
    epoch INTEGER NOT NULL DEFAULT 0,
    turn_count INTEGER NOT NULL DEFAULT 0,
    turn_limit INTEGER NOT NULL DEFAULT 40,
    spawn_count INTEGER NOT NULL DEFAULT 0,
    wake_at INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE TABLE herdr_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES herdr_sessions(id),
    worker_id TEXT REFERENCES herdr_workers(id),
    type TEXT NOT NULL CHECK (type IN ('completed', 'needs_input', 'exited', 'milestone', 'user_reply', 'action')),
    dedupe_key TEXT NOT NULL UNIQUE,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    handled_at TEXT
  );
  CREATE INDEX herdr_events_pending ON herdr_events(session_id, seq) WHERE handled_at IS NULL;
  ${herdrWorkerCoordinationColumns.map((column) => `ALTER TABLE herdr_workers ADD COLUMN ${column};`).join('\n  ')}
  DROP TABLE IF EXISTS herdr_incidents;
`

/** Drops the coordination queue and restores the v17 incident schema without its historical rows. */
export const rollbackV18ToV17Sql = `
  BEGIN IMMEDIATE;
  DROP TABLE IF EXISTS herdr_events;
  DROP TABLE IF EXISTS herdr_sessions;
  ${[...herdrWorkerCoordinationColumns].reverse().map((column) => `ALTER TABLE herdr_workers DROP COLUMN ${column.split(' ')[0]};`).join('\n  ')}
  ${herdrIncidentsV15Schema}
  PRAGMA user_version = 17;
  COMMIT;
`

const herdrWorkerV18Columns = ['terminal_id TEXT', 'agent_session_id TEXT', 'last_prompt TEXT', ...herdrWorkerCoordinationColumns]
const retiredAdoptedWorker = 'rollback_adopted_history'
const herdrWorkerData = `id, origin_message_id, thread_id, agent_name, kind, args_json, workspace_id, pane_id,
  owns_workspace, cwd, repo_root, worktree_path, branch, base_ref, status, last_error, created_at, updated_at, released_at,
  ${herdrWorkerV18Columns.map((column) => column.split(' ')[0]).join(', ')}`

// Run inside the upgrade transaction with foreign key enforcement disabled.
export const migrateV18ToV19Sql = `
  INSERT INTO herdr_sessions (id, origin_message_id, thread_id, goal, status, needs_attention, spawn_count, created_at, updated_at)
    SELECT id, origin_message_id, thread_id,
      goal || CASE WHEN trim(COALESCE(follow_up_instructions, '')) <> '' THEN char(10, 10) || follow_up_instructions ELSE '' END,
      'active', status = 'needs_attention' OR NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.id = w.origin_message_id AND m.thread_id IS w.thread_id AND m.role = 'user'),
      COALESCE((SELECT count FROM herdr_dispatch_counts WHERE origin_message_id = w.origin_message_id), 0),
      created_at, updated_at FROM herdr_watches w
    WHERE status IN ('watching', 'relay_pending', 'running', 'needs_attention')
    ON CONFLICT(id) DO UPDATE SET needs_attention = MAX(herdr_sessions.needs_attention, excluded.needs_attention),
      spawn_count = MAX(herdr_sessions.spawn_count, excluded.spawn_count)
    WHERE herdr_sessions.status = 'active';

  CREATE TEMP TABLE herdr_legacy_targets AS
    SELECT w.id AS session_id, target.key AS target_index, CASE WHEN target.type = 'text' THEN target.value ELSE target.value ->> '$.target' END AS name,
      CASE WHEN target.type = 'text' THEN CASE WHEN target.value GLOB 'w*:p*' THEN target.value END
        ELSE COALESCE(target.value ->> '$.paneId',
          CASE WHEN target.value ->> '$.target' GLOB 'w*:p*' THEN target.value ->> '$.target' END) END AS pane_id,
      CASE WHEN target.type = 'object' THEN target.value ->> '$.initialStatus' END AS initial_status,
      CASE WHEN target.type = 'object' THEN target.value ->> '$.initialCompletionSeq' END AS completion_seq,
      CASE WHEN target.type = 'object' THEN target.value ->> '$.sawWorking' END AS saw_working, CASE WHEN target.type = 'object' THEN target.value ->> '$.sawCompletion' END AS saw_completion
    FROM herdr_watches w JOIN herdr_sessions s ON s.id = w.id,
      json_each(CASE WHEN json_valid(w.targets_json) THEN
        CASE WHEN json_type(w.targets_json) = 'array' THEN w.targets_json END END) target
    WHERE w.status IN ('watching', 'relay_pending', 'running', 'needs_attention')
      AND s.status = 'active' AND CASE target.type WHEN 'text' THEN length(trim(target.value)) > 0
        WHEN 'object' THEN length(trim(target.value ->> '$.target')) > 0 ELSE 0 END;

  UPDATE herdr_workers SET session_id = CASE
    WHEN EXISTS (SELECT 1 FROM herdr_sessions s WHERE s.id = herdr_workers.session_id) THEN session_id
    ELSE (SELECT s.id FROM herdr_sessions s WHERE s.id = herdr_workers.watch_id AND s.status = 'active') END;

  UPDATE herdr_workers SET control = 'drive', state = COALESCE((
    SELECT CASE WHEN t.saw_completion THEN 'completed' WHEN t.saw_working THEN 'working'
                WHEN t.initial_status = 'blocked' THEN 'needs_input' ELSE 'starting' END
    FROM herdr_legacy_targets t WHERE t.session_id = herdr_workers.session_id
      AND (t.pane_id = herdr_workers.pane_id OR (t.pane_id IS NULL AND t.name = herdr_workers.agent_name))
  ), state)
  WHERE session_id = watch_id AND status <> 'released' AND control = 'observe';

  ${herdrWorkersV12Schema.replace('herdr_workers', 'herdr_workers_v19')
    .replace("origin = 'damiao'", "origin IN ('damiao', 'adopted')")
    .replace('    watch_id TEXT REFERENCES herdr_watches(id),\n', '')
    .replace('    released_at TEXT', `    released_at TEXT,
    ${herdrWorkerV18Columns.join(',\n    ').replace('\n    session_id TEXT,', '\n    session_id TEXT REFERENCES herdr_sessions(id),')},
    trusted_repository INTEGER NOT NULL DEFAULT 0 CHECK (trusted_repository IN (0, 1))`)}
  INSERT INTO herdr_workers_v19 (origin, ${herdrWorkerData})
    SELECT CASE WHEN status = 'released' AND watch_id IS NULL AND control = 'observe'
      AND last_error = '${retiredAdoptedWorker}' THEN 'adopted' ELSE origin END, ${herdrWorkerData} FROM herdr_workers;
  DROP TABLE herdr_workers;
  ALTER TABLE herdr_workers_v19 RENAME TO herdr_workers;
  ${herdrWorkerIndexes}

  INSERT INTO herdr_workers (id, origin, origin_message_id, thread_id, session_id, agent_name, kind, workspace_id, pane_id,
    owns_workspace, cwd, status, state, seen_completion_seq, created_at, updated_at)
    SELECT 'adopted:' || s.id || ':' || t.target_index || ':' || lower(hex(randomblob(8))), 'adopted', s.origin_message_id, s.thread_id, s.id, t.name, 'unknown',
      CASE WHEN t.pane_id IS NOT NULL THEN substr(t.pane_id, 1, instr(t.pane_id, ':') - 1) END, t.pane_id,
      0, '', 'live',
      CASE WHEN t.saw_completion THEN 'completed' WHEN t.saw_working THEN 'working'
           WHEN t.initial_status = 'blocked' THEN 'needs_input' ELSE 'starting' END,
      t.completion_seq, s.created_at, s.updated_at
    FROM herdr_legacy_targets t JOIN herdr_sessions s ON s.id = t.session_id
    WHERE NOT EXISTS (SELECT 1 FROM herdr_workers w WHERE w.status <> 'released'
      AND (w.pane_id = t.pane_id OR (t.pane_id IS NULL AND w.agent_name = t.name))
      AND (w.session_id = s.id OR w.session_id IN (SELECT id FROM herdr_sessions WHERE status = 'active')));
  DROP TABLE herdr_legacy_targets;

  UPDATE herdr_sessions SET roots_json = (
    SELECT json_group_array(DISTINCT root) FROM (
      SELECT value AS root FROM json_each(roots_json)
      UNION ALL SELECT cwd FROM herdr_workers WHERE session_id = herdr_sessions.id AND origin = 'damiao' AND cwd <> ''
      UNION ALL SELECT repo_root FROM herdr_workers WHERE session_id = herdr_sessions.id AND origin = 'damiao' AND repo_root IS NOT NULL
    )
  ) WHERE status = 'active' AND id IN (SELECT id FROM herdr_watches
    WHERE status IN ('watching', 'relay_pending', 'running', 'needs_attention'));

  INSERT INTO herdr_events (session_id, type, dedupe_key, detail_json, created_at)
    SELECT s.id, 'milestone', s.id || ':legacy_settled', '{"reason":"legacy_settled"}', s.updated_at
    FROM herdr_sessions s JOIN herdr_watches w ON w.id = s.id
    WHERE s.status = 'active' AND w.status IN ('relay_pending', 'running')
    ON CONFLICT(dedupe_key) DO NOTHING;

  DROP TABLE herdr_dispatch_counts;
  DROP TABLE herdr_watches;
`

/** Restores the v18 schema and reconstructs legacy watches from current sessions and workers. */
export const rollbackV19ToV18Sql = `
  PRAGMA foreign_keys = OFF;
  BEGIN IMMEDIATE;
  ${migrateV7ToV8Sql}
  ${herdrDispatchCountsV12Schema}

  INSERT INTO herdr_watches (id, origin_message_id, thread_id, goal, targets_json, status, created_at, updated_at, completed_at)
    SELECT s.id, s.origin_message_id, s.thread_id, s.goal,
      (SELECT json_group_array(json_object('target', w.agent_name, 'paneId', w.pane_id,
        'initialStatus', CASE w.state WHEN 'completed' THEN 'done' WHEN 'needs_input' THEN 'blocked'
                        WHEN 'working' THEN 'working' ELSE 'unknown' END,
        'initialCompletionSeq', w.seen_completion_seq,
        'sawWorking', json(CASE WHEN w.state = 'working' THEN 'true' ELSE 'false' END),
        'sawCompletion', json(CASE WHEN w.state = 'completed' THEN 'true' ELSE 'false' END)))
       FROM herdr_workers w WHERE w.session_id = s.id AND w.status <> 'released' AND w.state <> 'exited'),
      CASE s.status WHEN 'delivered' THEN 'done' WHEN 'cancelled' THEN 'cancelled'
        ELSE CASE WHEN s.needs_attention THEN 'needs_attention' ELSE 'watching' END END,
      s.created_at, s.updated_at, s.closed_at FROM herdr_sessions s;

  INSERT INTO herdr_dispatch_counts (origin_message_id, count)
    SELECT origin_message_id, MIN(6, SUM(spawn_count)) FROM herdr_sessions
    WHERE spawn_count > 0 GROUP BY origin_message_id;

  ${herdrWorkersV12Schema.replace('herdr_workers', 'herdr_workers_v18')}
  ${herdrWorkerV18Columns.map((column) => `ALTER TABLE herdr_workers_v18 ADD COLUMN ${column};`).join('\n  ')}
  INSERT INTO herdr_workers_v18 (origin, watch_id, ${herdrWorkerData})
    SELECT origin, CASE WHEN control = 'drive' THEN session_id END, ${herdrWorkerData}
    FROM herdr_workers WHERE origin = 'damiao';

  -- v18 can name an external target in a watch but cannot represent an adopted worker in its ledger.
  -- Keep historical foreign keys on a detached, released row. Re-upgrade rebuilds the live target separately.
  INSERT INTO herdr_workers_v18 (id, origin_message_id, thread_id, agent_name, kind, pane_id, terminal_id, agent_session_id,
    owns_workspace, cwd, status, control, state, last_error, created_at, updated_at, released_at)
    SELECT w.id, w.origin_message_id, w.thread_id, w.agent_name, w.kind, w.pane_id, w.terminal_id, w.agent_session_id,
      0, w.cwd, 'released', 'observe', 'exited', '${retiredAdoptedWorker}', w.created_at, w.updated_at, COALESCE(w.released_at, w.updated_at)
    FROM herdr_workers w WHERE w.origin = 'adopted' AND EXISTS (SELECT 1 FROM herdr_events e WHERE e.worker_id = w.id);
  DROP TABLE herdr_workers;
  ALTER TABLE herdr_workers_v18 RENAME TO herdr_workers;
  ${herdrWorkerIndexes}
  PRAGMA user_version = 18;
  COMMIT;
  PRAGMA foreign_keys = ON;
`
export const proactiveFeedWindowMs = 48 * 60 * 60 * 1000

function todoTableSql(table: string, legacy = false) {
  return `CREATE TABLE ${table} (
    id TEXT PRIMARY KEY, legacy_ref TEXT UNIQUE, title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    subject TEXT NOT NULL, intent_key TEXT NOT NULL, material_key TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('explicit', 'inferred')),
    state TEXT NOT NULL CHECK (state IN ('open', 'done', 'faded', 'dismissed')),
    owner TEXT NOT NULL CHECK (owner IN ('user', 'assistant', 'external')),
    completion TEXT NOT NULL CHECK (completion IN ('manual', 'verified')),
    report_required INTEGER NOT NULL DEFAULT 0 CHECK (report_required IN (0, 1)),
    due_at TEXT, snoozed_until TEXT, fade_at TEXT,
    binding_json TEXT CHECK (binding_json IS NULL OR json_valid(binding_json)),
    evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
    closed_at TEXT, close_reason TEXT, undo_until TEXT,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK ((state = 'open') = (closed_at IS NULL))${legacy ? `,
    CHECK (origin = 'inferred' OR fade_at IS NULL),
    CHECK (state <> 'faded' OR (origin = 'inferred' AND report_required = 0))` : ''}
  );`
}

const todoIndexesSql = `
  CREATE UNIQUE INDEX todo_one_open ON todos(subject, intent_key) WHERE state = 'open';
  CREATE INDEX todo_review ON todos(state, snoozed_until, fade_at, due_at);
`

export const migrateV24ToV25Sql = `
  ALTER TABLE ambient_fragments ADD COLUMN expires_at TEXT;
  ALTER TABLE ambient_fragments ADD COLUMN baseline INTEGER NOT NULL DEFAULT 0 CHECK (baseline IN (0, 1));
  ALTER TABLE ambient_fragments ADD COLUMN sensor_id TEXT;
  ALTER TABLE ambient_fragments ADD COLUMN connector_id TEXT;
  ALTER TABLE world_facts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

  ${todoTableSql('todos', true)}
  ${todoIndexesSql}

  CREATE TABLE focus (
    id TEXT PRIMARY KEY, todo_id TEXT REFERENCES todos(id) ON DELETE SET NULL,
    subject TEXT NOT NULL, label TEXT NOT NULL, source_ref TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT, version INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX focus_one_current ON focus((1)) WHERE ended_at IS NULL;

  CREATE TABLE decision_runs (
    id TEXT PRIMARY KEY, snapshot_key TEXT NOT NULL, day_key TEXT NOT NULL,
    watermarks_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(watermarks_json)),
    engine TEXT NOT NULL, rubric TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'quiet', 'applied', 'sent', 'failed', 'obsolete', 'blocked')),
    reason TEXT, result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    cost_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL, finished_at TEXT
  );
  CREATE INDEX run_budget ON decision_runs(day_key, status);

  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY, run_id TEXT UNIQUE REFERENCES decision_runs(id) ON DELETE SET NULL,
    message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    todo_id TEXT REFERENCES todos(id) ON DELETE SET NULL,
    subject TEXT NOT NULL, intent_key TEXT NOT NULL, material_key TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('quiet', 'ring')),
    sent_at TEXT NOT NULL, verified_at TEXT, pi_synced_at TEXT,
    UNIQUE(subject, intent_key, material_key)
  );
  CREATE INDEX delivery_cooldown ON deliveries(subject, sent_at DESC);
  CREATE INDEX delivery_sent ON deliveries(sent_at);

  CREATE TABLE proactive_checkpoint (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    feed_seq INTEGER NOT NULL DEFAULT 0, focus_rev INTEGER NOT NULL DEFAULT 0,
    facts_rev INTEGER NOT NULL DEFAULT 0, last_patrol_at TEXT, wake_at TEXT
  );
  INSERT INTO proactive_checkpoint (id, feed_seq)
    VALUES (1, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'ambient_fragments'), 0));

  CREATE TABLE proactive_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json))
  );
  INSERT INTO proactive_preferences (id) VALUES (1);

  CREATE TABLE background_token_usage (
    day_key TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0)
  );
`

export const migrateV25ToV26Sql = `
  ${todoTableSql('todos_v26')}
  INSERT INTO todos_v26 SELECT * FROM todos;
  DROP TABLE todos;
  ALTER TABLE todos_v26 RENAME TO todos;
  ${todoIndexesSql}
  ALTER TABLE proactive_checkpoint ADD COLUMN briefing_notes TEXT;
`

export const migrateV26ToV27Sql = `
  ALTER TABLE decision_runs ADD COLUMN effective_tokens INTEGER NOT NULL DEFAULT 0 CHECK (effective_tokens >= 0);
  -- Older runs did not keep the cache breakdown. Retain their previous budget charge.
  UPDATE decision_runs SET effective_tokens = MAX(0, input_tokens + output_tokens);
`
