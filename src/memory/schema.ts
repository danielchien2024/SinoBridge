// Current conversation schema. Existing v5 databases already have these tables and triggers.
export const SCHEMA_VERSION = 5;

export const SCHEMA = `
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
  ice_member TEXT,
  ice_since INTEGER,
  memory_scope TEXT,
  memory_through INTEGER NOT NULL DEFAULT 0,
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
  ice_audience TEXT,
  audio_seconds INTEGER,
  media_ref TEXT,
  media_mime TEXT,
  media_name TEXT,
  media_bytes INTEGER,
  media_status TEXT DEFAULT 'none',
  media_extract TEXT,
  media_sha256 TEXT,
  media_model TEXT,
  transcript TEXT,
  transcript_lang TEXT,
  transcript_status TEXT NOT NULL DEFAULT 'none'
    CHECK (transcript_status IN ('none', 'pending', 'processing', 'done', 'failed', 'skipped')),
  transcript_attempts INTEGER NOT NULL DEFAULT 0,
  transcript_model TEXT,
  transcript_next_retry_at INTEGER,
  audio_sha256 TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (chat_id, wa_id)
);
CREATE INDEX idx_messages_chat_ts ON messages (chat_id, ts, id);
CREATE INDEX idx_messages_transcript_queue ON messages (transcript_status, id)
  WHERE transcript_status IN ('pending', 'processing');

CREATE INDEX idx_messages_audio_sha256 ON messages (audio_sha256)
  WHERE audio_sha256 IS NOT NULL AND transcript_status = 'done';

CREATE INDEX idx_messages_media_sha256 ON messages (media_sha256)
  WHERE media_sha256 IS NOT NULL AND media_status = 'done';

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
CREATE INDEX idx_requests_response ON requests (response_message_id);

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
`;
