/** The complete version 5 schema, as the daemon created it before the delegation path was removed. */
export const schemaV5Sql = `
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
    anchor_message_id TEXT REFERENCES messages(id),
    title TEXT,
    summary TEXT,
    rolling_summary_json TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
    thread_id TEXT REFERENCES threads(id),
    anchor_message_id TEXT REFERENCES messages(id),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    refs_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_thread_seq ON messages(thread_id, seq);

  CREATE TABLE commitments (
    id TEXT PRIMARY KEY,
    thread_id TEXT REFERENCES threads(id),
    goal TEXT NOT NULL,
    workspace_ids_json TEXT NOT NULL DEFAULT '[]',
    playbook_snapshot_md TEXT,
    allowed_internal_actions_json TEXT NOT NULL DEFAULT '[]',
    completion_criteria TEXT,
    stage TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    next_check_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    commitment_id TEXT REFERENCES commitments(id),
    thread_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL CHECK (kind IN ('plan_card', 'product_choice', 'external_write', 'app_enable', 'trust_prompt')),
    proposal_json TEXT NOT NULL,
    answer_json TEXT NOT NULL DEFAULT 'null',
    target_version INTEGER,
    scope TEXT NOT NULL CHECK (scope IN ('once', 'workspace', 'global')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'rejected', 'superseded', 'expired')),
    expires_at TEXT,
    superseded_by TEXT REFERENCES decisions(id),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE INDEX decisions_status_created ON decisions(status, created_at, id);

  CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    commitment_id TEXT NOT NULL REFERENCES commitments(id),
    topic TEXT NOT NULL,
    asker_role TEXT NOT NULL,
    depends_on_role TEXT,
    waiting_roles_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    answer_json TEXT,
    evidence_version INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE action_outbox (
    id TEXT PRIMARY KEY,
    commitment_id TEXT REFERENCES commitments(id),
    decision_id TEXT REFERENCES decisions(id),
    idempotency_key TEXT NOT NULL UNIQUE,
    plugin TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'leased', 'succeeded', 'uncertain', 'failed')),
    lease_until TEXT,
    receipt_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE client_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_last_seen_seq INTEGER NOT NULL DEFAULT 0,
    reflection_cursor_seq INTEGER NOT NULL DEFAULT 0,
    main_rolling_summary_json TEXT,
    version INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO client_state (id) VALUES (1);

  CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    commitment_id TEXT REFERENCES commitments(id),
    summary TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE client_requests (
    id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    request_json TEXT NOT NULL,
    response_json TEXT NOT NULL
  );

  CREATE TABLE proactive_candidates (
    id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'system',
    priority TEXT NOT NULL CHECK (priority IN ('regular', 'high')),
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'sent', 'downgraded_briefing', 'expired_dropped', 'suppressed')),
    has_deadline INTEGER NOT NULL DEFAULT 0 CHECK (has_deadline IN (0, 1)),
    urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
    allow_outside_window INTEGER NOT NULL DEFAULT 1 CHECK (allow_outside_window IN (0, 1)),
    attach_proactive_meta INTEGER NOT NULL DEFAULT 1 CHECK (attach_proactive_meta IN (0, 1)),
    superseded_count INTEGER NOT NULL DEFAULT 0,
    commitment_id TEXT REFERENCES commitments(id),
    thread_id TEXT REFERENCES threads(id),
    headline TEXT NOT NULL,
    content TEXT NOT NULL,
    briefing_summary TEXT,
    options_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    refs_json TEXT NOT NULL DEFAULT '[]',
    verifier_key TEXT,
    decision_reason TEXT,
    sent_message_id TEXT REFERENCES messages(id),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE UNIQUE INDEX proactive_candidates_queued_dedupe
    ON proactive_candidates(dedupe_key) WHERE status = 'queued';
  CREATE INDEX proactive_candidates_status_priority
    ON proactive_candidates(status, priority, created_at, id);
  CREATE INDEX proactive_candidates_topic_status
    ON proactive_candidates(topic_key, status, decided_at);

  CREATE TABLE ambient_fragments (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL CHECK (source IN ('archived', 'slack', 'jira', 'github', 'manual')),
    thread_id TEXT NOT NULL,
    thread_title TEXT,
    sender TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    search_text TEXT NOT NULL,
    ticket_keys_json TEXT NOT NULL DEFAULT '[]',
    workspace_hint TEXT,
    revision_signal INTEGER NOT NULL DEFAULT 0 CHECK (revision_signal IN (0, 1)),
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

  CREATE TABLE jira_issue_snapshots (
    issue_key TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    assignee TEXT,
    reporter TEXT,
    description_excerpt TEXT,
    latest_comment TEXT,
    url TEXT,
    is_open INTEGER NOT NULL DEFAULT 1 CHECK (is_open IN (0, 1)),
    raw_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    synced_at TEXT NOT NULL
  );
  CREATE INDEX jira_issue_snapshots_open_updated
    ON jira_issue_snapshots(is_open, updated_at DESC, issue_key ASC);

  CREATE TABLE connector_sync_state (
    connector TEXT PRIMARY KEY CHECK (connector IN ('archived', 'slack', 'jira', 'github')),
    cursor_json TEXT NOT NULL DEFAULT '{}',
    last_synced_at TEXT,
    last_error TEXT,
    ingested_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_entries (
    rowid INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    content, content = 'memory_entries', content_rowid = 'rowid', tokenize = 'trigram'
  );
  CREATE TRIGGER IF NOT EXISTS memory_entries_insert AFTER INSERT ON memory_entries BEGIN
    INSERT INTO memory_fts(rowid, content) VALUES (new.rowid, new.content);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_entries_delete AFTER DELETE ON memory_entries BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_entries_update AFTER UPDATE OF content ON memory_entries BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    INSERT INTO memory_fts(rowid, content) VALUES (new.rowid, new.content);
  END;
  PRAGMA user_version = 5;
`
