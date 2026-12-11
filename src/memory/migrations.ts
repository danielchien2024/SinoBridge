/** The billing database uses the same ledger schema as legacy installations. */
export const BUDGET_SCHEMA = `
      CREATE TABLE budget_ledger (
        id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL,
        day TEXT NOT NULL,
        month TEXT NOT NULL,
        task TEXT NOT NULL,
        model TEXT NOT NULL,
        passive INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
        reserved_micros INTEGER NOT NULL,
        actual_micros INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        ref TEXT,
        settled_at INTEGER
      );
      CREATE INDEX idx_budget_day ON budget_ledger (day);
      CREATE INDEX idx_budget_month ON budget_ledger (month);
      CREATE INDEX idx_budget_reserved ON budget_ledger (status, created_at) WHERE status = 'reserved';
`;

/** Versioned schema migrations (PRAGMA user_version). Append only; never edit a released migration. */
export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE chats (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('group', 'direct')),
        name TEXT,
        status TEXT NOT NULL DEFAULT 'unknown'
          CHECK (status IN ('unknown', 'active', 'suspended', 'pending_leave', 'unauthorized', 'left')),
        status_reason TEXT,
        leave_after INTEGER,
        evaluated_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- LID <-> phone links learned from the transport (persisted across restarts).
      CREATE TABLE identity_links (
        lid TEXT PRIMARY KEY,
        phone TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Per-person language habit, used to pick the reply language.
      CREATE TABLE participant_profiles (
        person_id TEXT PRIMARY KEY,
        display_name TEXT,
        pt_count INTEGER NOT NULL DEFAULT 0,
        zh_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      -- Primary memory: original messages and transcripts.
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id),
        wa_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT,
        lang TEXT NOT NULL DEFAULT 'und',
        quoted_wa_id TEXT,
        quoted_text TEXT,
        is_bot INTEGER NOT NULL DEFAULT 0,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        audio_seconds INTEGER,
        media_ref TEXT,
        transcript TEXT,
        transcript_lang TEXT,
        transcript_status TEXT NOT NULL DEFAULT 'none'
          CHECK (transcript_status IN ('none', 'pending', 'processing', 'done', 'failed', 'skipped')),
        transcript_attempts INTEGER NOT NULL DEFAULT 0,
        transcript_claimed_at INTEGER,
        transcript_model TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (chat_id, wa_id)
      );
      CREATE INDEX idx_messages_chat_ts ON messages (chat_id, ts, id);
      CREATE INDEX idx_messages_transcript_queue ON messages (transcript_status, id)
        WHERE transcript_status IN ('pending', 'processing');

      -- Full-text index over original text + transcript (bot messages are not indexed).
      -- Han characters are space-separated before indexing, so any 1+ char Chinese term matches.
      CREATE VIRTUAL TABLE message_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2');

      -- Requests addressed to the bot, with traceability of the sources used.
      CREATE TABLE requests (
        id INTEGER PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id),
        trigger_message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
        requester_id TEXT NOT NULL,
        intent TEXT NOT NULL,
        instruction TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_message_id INTEGER REFERENCES messages(id),
        response_lang TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'denied', 'failed', 'expired')),
        status_reason TEXT,
        response_message_id INTEGER REFERENCES messages(id),
        sources TEXT,
        model TEXT,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_requests_requester ON requests (requester_id, created_at);
      CREATE INDEX idx_requests_chat ON requests (chat_id, created_at);
      CREATE INDEX idx_requests_response ON requests (response_message_id);

      -- Persistent spend ledger (micro-dollars). Reservations count as spent until settled.
${BUDGET_SCHEMA}
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE messages ADD COLUMN audio_sha256 TEXT;
      CREATE INDEX idx_messages_audio_sha256 ON messages (audio_sha256)
        WHERE audio_sha256 IS NOT NULL AND transcript_status = 'done';
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE messages ADD COLUMN transcript_next_retry_at INTEGER;
    `,
  },
  {
    version: 4,
    sql: `
      -- One-time cleanup of historical simulated shadow-mode replies stored prior to shadow isolation.
      -- Preserves all real messages, requests, and budget_ledger history while keeping FK integrity.
      UPDATE requests
      SET response_message_id = NULL
      WHERE response_message_id IN (
        SELECT id FROM messages WHERE is_bot = 1 AND wa_id LIKE 'shadow\\_%' ESCAPE '\\'
      );

      UPDATE requests
      SET target_message_id = NULL
      WHERE target_message_id IN (
        SELECT id FROM messages WHERE is_bot = 1 AND wa_id LIKE 'shadow\\_%' ESCAPE '\\'
      );

      DELETE FROM message_fts
      WHERE rowid IN (
        SELECT id FROM messages WHERE is_bot = 1 AND wa_id LIKE 'shadow\\_%' ESCAPE '\\'
      );

      DELETE FROM messages
      WHERE is_bot = 1
        AND wa_id LIKE 'shadow\\_%' ESCAPE '\\'
        AND id NOT IN (SELECT trigger_message_id FROM requests);
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE chats ADD COLUMN ice_member TEXT;
      ALTER TABLE chats ADD COLUMN ice_since INTEGER;
      ALTER TABLE chats ADD COLUMN memory_scope TEXT;
      ALTER TABLE chats ADD COLUMN memory_through INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN ice_audience TEXT;
      CREATE TABLE memory_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        message_id INTEGER UNIQUE NOT NULL REFERENCES messages(id)
      );
      CREATE INDEX idx_memory_changes_scope ON memory_changes(scope, seq);
      CREATE TABLE memories (
        scope TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id),
        cursor INTEGER NOT NULL, wanted INTEGER NOT NULL,
        notes TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TRIGGER memory_insert AFTER INSERT ON messages WHEN NEW.is_bot=0 BEGIN
        UPDATE messages SET ice_audience=(SELECT ice_member FROM chats
          WHERE id=NEW.chat_id AND status='active' AND evaluated_at IS NOT NULL AND NEW.ts >= ice_since)
          WHERE id=NEW.id;
      END;
      CREATE TRIGGER memory_transcript AFTER UPDATE OF transcript ON messages
      WHEN NEW.is_bot=0 AND NEW.transcript IS NOT NULL AND NEW.transcript IS NOT OLD.transcript BEGIN
        INSERT OR REPLACE INTO memory_changes(scope,message_id)
          SELECT memory_scope, NEW.id FROM chats WHERE id=NEW.chat_id
            AND memory_scope IS NOT NULL AND memory_through>=NEW.id;
        UPDATE memories SET wanted=(SELECT seq FROM memory_changes WHERE message_id=NEW.id)
          WHERE scope=(SELECT scope FROM memory_changes WHERE message_id=NEW.id);
      END;
    `,
  },
];
