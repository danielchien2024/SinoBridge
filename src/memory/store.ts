import type { MemoryNote } from '../app/ports.ts';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { Db } from './database.ts';
import { transaction } from './database.ts';
import { toIndexText } from './search.ts';
import { phoneJid, refIds } from '../domain/identity.ts';
import type { ChatType, DetectedLang, Intent, MessageKind, PersonRef, StoredMessage, TranscriptStatus } from '../domain/types.ts';

export type ChatStatus = 'unknown' | 'active' | 'suspended' | 'pending_leave' | 'unauthorized' | 'left';

export interface ChatRow {
  id: string;
  type: ChatType;
  name: string | null;
  status: ChatStatus;
  statusReason: string | null;
  leaveAfter: number | null;
  evaluatedAt: number | null;
  memoryScope: string | null;
}

export interface NewMessage {
  chatId: string;
  waId: string;
  senderId: string;
  senderName: string | null;
  timestamp: number;
  kind: MessageKind;
  text: string | null;
  lang: DetectedLang;
  quotedWaId: string | null;
  quotedText: string | null;
  isBot: boolean;
  isForwarded: boolean;
  audioSeconds: number | null;
  mediaRef: string | null;
  transcriptStatus: TranscriptStatus;
}

export type RequestStatus = 'pending' | 'done' | 'denied' | 'failed' | 'expired';

export interface RequestRow {
  id: number;
  chatId: string;
  triggerMessageId: number;
  requesterId: string;
  intent: Intent;
  instruction: string;
  targetKind: string;
  targetMessageId: number | null;
  responseLang: string | null;
  status: RequestStatus;
  statusReason: string | null;
  responseMessageId: number | null;
  sources: number[];
  model: string | null;
  costMicros: number;
  createdAt: number;
}

export interface ResolvedIdentity {
  /** Stable person id: phone JID when known, otherwise the (LID) JID. */
  personId: string;
  phone: string | null;
  jid: string;
}

type Row = Record<string, unknown>;

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toMessage(r: Row): StoredMessage {
  return {
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    waId: String(r['wa_id']),
    senderId: String(r['sender_id']),
    senderName: s(r['sender_name']),
    timestamp: Number(r['ts']),
    kind: String(r['kind']) as MessageKind,
    text: s(r['text']),
    lang: String(r['lang']) as DetectedLang,
    quotedWaId: s(r['quoted_wa_id']),
    quotedText: s(r['quoted_text']),
    isBot: Number(r['is_bot']) === 1,
    isForwarded: Number(r['is_forwarded']) === 1,
    audioSeconds: n(r['audio_seconds']),
    mediaRef: s(r['media_ref']),
    transcript: s(r['transcript']),
    transcriptLang: s(r['transcript_lang']) as DetectedLang | null,
    transcriptStatus: String(r['transcript_status']) as TranscriptStatus,
    transcriptAttempts: Number(r['transcript_attempts']),
  };
}

function toChat(r: Row): ChatRow {
  return {
    id: String(r['id']),
    type: String(r['type']) as ChatType,
    name: s(r['name']),
    status: String(r['status']) as ChatStatus,
    statusReason: s(r['status_reason']),
    leaveAfter: n(r['leave_after']),
    evaluatedAt: n(r['evaluated_at']),
    memoryScope: s(r['memory_scope']),
  };
}

function toRequest(r: Row): RequestRow {
  const sources = s(r['sources']);
  return {
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    triggerMessageId: Number(r['trigger_message_id']),
    requesterId: String(r['requester_id']),
    intent: String(r['intent']) as Intent,
    instruction: String(r['instruction']),
    targetKind: String(r['target_kind']),
    targetMessageId: n(r['target_message_id']),
    responseLang: s(r['response_lang']),
    status: String(r['status']) as RequestStatus,
    statusReason: s(r['status_reason']),
    responseMessageId: n(r['response_message_id']),
    sources: sources ? (JSON.parse(sources) as number[]) : [],
    model: s(r['model']),
    costMicros: Number(r['cost_micros']),
    createdAt: Number(r['created_at']),
  };
}

export interface StoredNote extends MemoryNote {
  /** Which principal could read the evidence used to generate this version. Local metadata only. */
  audience?: string;
}

/** Repository over the SQLite database. All queries are scoped by chat (isolation). */
export class Store {
  readonly db: Db;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: Db) {
    this.db = db;
  }

  private q(sql: string): StatementSync {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.q(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.q(sql).all(...params) as Row[];
  }

  private run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.q(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  setIcePresence(chatId: string, principal: string | null, now: number): void {
    this.run(`UPDATE chats SET ice_member=?, ice_since=CASE WHEN ice_member IS ? THEN ice_since ELSE ? END
      WHERE id=?`, principal, principal, now, chatId);
  }

  hasIcePresence(chatId: string, principal: string): boolean {
    return !!this.get("SELECT 1 FROM chats WHERE id=? AND ice_member=? AND status='active' AND evaluated_at IS NOT NULL", chatId, principal);
  }

  wasVisible(id: number, principal: string): boolean {
    return !!this.get('SELECT 1 FROM messages WHERE id=? AND ice_audience=?', id, principal);
  }

  memory(scope: string): { notes: StoredNote[]; cursor: number; wanted: number; chatId: string } | null {
    const row = this.get('SELECT * FROM memories WHERE scope=?', scope);
    return row ? { notes: JSON.parse(String(row.notes)), cursor: Number(row.cursor), wanted: Number(row.wanted), chatId: String(row.chat_id) } : null;
  }

  /** Called in the transaction that completes the interaction. Ordinary traffic stays in messages. */
  activateMemory(scope: string, chatId: string, recent: number, sources: readonly number[]): void {
    const previous = this.get('SELECT memory_through FROM chats WHERE id=? AND memory_scope=?', chatId, scope);
    const through = Number(previous?.memory_through ?? 0);
    this.run(`INSERT OR IGNORE INTO memory_changes(scope,message_id)
      SELECT ?,id FROM (SELECT id FROM messages WHERE chat_id=? AND is_bot=0 AND id>?
        AND (text IS NOT NULL OR transcript IS NOT NULL) ORDER BY id DESC LIMIT ?) ORDER BY id`,
      scope, chatId, through, previous ? -1 : recent);
    if (!previous) {
      this.run(`INSERT OR IGNORE INTO memory_changes(scope,message_id)
        SELECT ?, id FROM messages WHERE chat_id=? AND is_bot=0 AND id IN (SELECT value FROM json_each(?))
          AND (text IS NOT NULL OR transcript IS NOT NULL) ORDER BY id`, scope, chatId, JSON.stringify(sources));
    }
    this.run(`UPDATE chats SET memory_scope=?,memory_through=(SELECT COALESCE(MAX(id),0) FROM messages WHERE chat_id=?)
      WHERE id=?`, scope, chatId, chatId);
    this.run(`INSERT INTO memories(scope,chat_id,cursor,wanted)
      VALUES(?,?,0,(SELECT COALESCE(MAX(seq),0) FROM memory_changes WHERE scope=?))
      ON CONFLICT(scope) DO UPDATE SET wanted=MAX(memories.wanted,excluded.wanted), chat_id=excluded.chat_id`,
      scope, chatId, scope);
  }

  pendingMemories(): string[] {
    return this.all('SELECT scope FROM memories WHERE wanted>cursor ORDER BY wanted').map(row => String(row.scope));
  }

  memoryDelta(scope: string, cursor: number, wanted: number, limit: number): { seq: number; message: StoredMessage }[] {
    return this.all(`SELECT m.*, d.seq FROM memory_changes d JOIN messages m ON m.id=d.message_id
      WHERE d.scope=? AND d.seq>? AND d.seq<=? ORDER BY d.seq LIMIT ?`, scope, cursor, wanted, limit)
      .map(row => ({ seq: Number(row.seq), message: toMessage(row) }));
  }

  saveMemory(scope: string, cursor: number, next: number, notes: StoredNote[]): boolean {
    return transaction(this.db, () => {
      const saved = this.run('UPDATE memories SET cursor=?,notes=? WHERE scope=? AND cursor=?',
        next, JSON.stringify(notes), scope, cursor).changes === 1;
      if (saved) this.run('DELETE FROM memory_changes WHERE scope=? AND seq<=?', scope, next);
      return saved;
    });
  }

  // ---------------------------------------------------------------- kv
  getKv(key: string): string | null {
    return s(this.get('SELECT value FROM kv WHERE key = ?', key)?.['value']);
  }

  setKv(key: string, value: string, now: number): void {
    this.run(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      key, value, now,
    );
  }

  /** Sets the key only if absent. Returns true when this call created it. */
  setKvOnce(key: string, value: string, now: number): boolean {
    return this.run('INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)', key, value, now).changes === 1;
  }

  deleteKv(key: string): void {
    this.run('DELETE FROM kv WHERE key = ?', key);
  }

  // ---------------------------------------------------------------- chats
  getChat(id: string): ChatRow | null {
    const r = this.get('SELECT * FROM chats WHERE id = ?', id);
    return r ? toChat(r) : null;
  }

  ensureChat(id: string, type: ChatType, name: string | null, now: number): ChatRow {
    this.run(
      `INSERT INTO chats (id, type, name, status, created_at, updated_at) VALUES (?, ?, ?, 'unknown', ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = COALESCE(excluded.name, chats.name), updated_at = excluded.updated_at`,
      id, type, name, now, now,
    );
    return this.getChat(id) as ChatRow;
  }

  setChatStatus(id: string, status: ChatStatus, reason: string | null, leaveAfter: number | null, now: number): void {
    this.run(
      'UPDATE chats SET status = ?, status_reason = ?, leave_after = ?, evaluated_at = ?, updated_at = ? WHERE id = ?',
      status, reason, leaveAfter, now, now, id,
    );
  }

  /** Clears cached evaluation freshness on active groups (all groups, or a specific group). */
  invalidateActiveGroups(chatId?: string): void {
    if (chatId) {
      this.run("UPDATE chats SET evaluated_at = NULL WHERE id = ? AND type = 'group' AND status = 'active'", chatId);
    } else {
      this.run("UPDATE chats SET evaluated_at = NULL WHERE type = 'group' AND status = 'active'");
    }
  }

  listChats(statuses: readonly ChatStatus[], type: ChatType = 'group'): ChatRow[] {
    const placeholders = statuses.map(() => '?').join(',');
    return this.all(`SELECT * FROM chats WHERE type = ? AND status IN (${placeholders}) ORDER BY id`, type, ...statuses).map(toChat);
  }

  // ---------------------------------------------------------------- identity
  /** Resolves a person reference, learning LID↔phone links when both are present. */
  resolve(ref: PersonRef, now: number): ResolvedIdentity {
    const ids = refIds(ref);
    if (ids.lid && ids.phone) {
      this.run(
        'INSERT INTO identity_links (lid, phone, updated_at) VALUES (?, ?, ?) ON CONFLICT (lid) DO UPDATE SET phone = excluded.phone, updated_at = excluded.updated_at',
        ids.lid, ids.phone, now,
      );
    }
    const phone = ids.phone ?? (ids.lid ? s(this.get('SELECT phone FROM identity_links WHERE lid = ?', ids.lid)?.['phone']) : null);
    return { personId: phone ? phoneJid(phone) : ids.jid, phone, jid: ids.jid };
  }

  // ---------------------------------------------------------------- profiles
  bumpLang(personId: string, displayName: string | null, lang: DetectedLang, now: number): void {
    const pt = lang === 'pt' ? 1 : 0;
    const zh = lang === 'zh' ? 1 : 0;
    this.run(
      `INSERT INTO participant_profiles (person_id, display_name, pt_count, zh_count, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET display_name = COALESCE(excluded.display_name, display_name),
         pt_count = pt_count + excluded.pt_count, zh_count = zh_count + excluded.zh_count, updated_at = excluded.updated_at`,
      personId, displayName, pt, zh, now,
    );
  }

  getProfile(personId: string): { displayName: string | null; pt: number; zh: number } | null {
    const r = this.get('SELECT display_name, pt_count, zh_count FROM participant_profiles WHERE person_id = ?', personId);
    return r ? { displayName: s(r['display_name']), pt: Number(r['pt_count']), zh: Number(r['zh_count']) } : null;
  }

  // ---------------------------------------------------------------- messages
  /** Inserts a message; duplicates (same chat + WhatsApp id) are ignored. */
  insertMessage(m: NewMessage, now: number): { id: number; inserted: boolean } {
    return transaction(this.db, () => {
      const r = this.run(
        `INSERT OR IGNORE INTO messages (chat_id, wa_id, sender_id, sender_name, ts, kind, text, lang, quoted_wa_id, quoted_text,
           is_bot, is_forwarded, audio_seconds, media_ref, transcript_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.chatId, m.waId, m.senderId, m.senderName, m.timestamp, m.kind, m.text, m.lang, m.quotedWaId, m.quotedText,
        m.isBot ? 1 : 0, m.isForwarded ? 1 : 0, m.audioSeconds, m.mediaRef, m.transcriptStatus, now,
      );
      if (r.changes === 0) {
        const existing = this.get('SELECT id FROM messages WHERE chat_id = ? AND wa_id = ?', m.chatId, m.waId);
        return { id: Number(existing?.['id']), inserted: false };
      }
      const id = r.lastInsertRowid;
      this.reindex(id);
      return { id, inserted: true };
    });
  }

  getMessage(id: number): StoredMessage | null {
    const r = this.get('SELECT * FROM messages WHERE id = ?', id);
    return r ? toMessage(r) : null;
  }

  getMessageByWaId(chatId: string, waId: string): StoredMessage | null {
    const r = this.get('SELECT * FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId);
    return r ? toMessage(r) : null;
  }

  /** Last `limit` messages strictly before `beforeId`, in chronological order. */
  recentBefore(chatId: string, beforeId: number, limit: number): StoredMessage[] {
    if (limit <= 0) return [];
    return this.all('SELECT * FROM messages WHERE chat_id = ? AND id < ? ORDER BY ts DESC, id DESC LIMIT ?', chatId, beforeId, limit)
      .map(toMessage)
      .reverse();
  }

  /** The message a lone mention most likely refers to: last non-bot message by someone else. */
  findPreviousRelevant(chatId: string, beforeId: number, excludeSenderId: string): StoredMessage | null {
    const r =
      this.get(
        'SELECT * FROM messages WHERE chat_id = ? AND id < ? AND is_bot = 0 AND sender_id <> ? ORDER BY ts DESC, id DESC LIMIT 1',
        chatId, beforeId, excludeSenderId,
      ) ?? this.get('SELECT * FROM messages WHERE chat_id = ? AND id < ? AND is_bot = 0 ORDER BY ts DESC, id DESC LIMIT 1', chatId, beforeId);
    return r ? toMessage(r) : null;
  }

  /** Messages immediately around `id` (same chat), excluding it. */
  neighbors(chatId: string, id: number, radius: number): StoredMessage[] {
    if (radius <= 0) return [];
    const before = this.all('SELECT * FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?', chatId, id, radius);
    const after = this.all('SELECT * FROM messages WHERE chat_id = ? AND id > ? ORDER BY id ASC LIMIT ?', chatId, id, radius);
    return [...before.reverse(), ...after].map(toMessage);
  }

  /** Full-text search scoped to one chat. Lower rank = better (bm25). */
  search(chats: string | readonly string[], ftsQuery: string, limit: number,
    options?: { audience: string; terms: string[]; since: number }): Array<{ message: StoredMessage; rank: number }> {
    if (limit <= 0) return [];
    return this.all(
      `SELECT m.*, bm25(message_fts) AS rank FROM message_fts
       JOIN messages m ON m.id = message_fts.rowid
       WHERE message_fts MATCH ? AND m.chat_id IN (SELECT value FROM json_each(?))
         AND (? IS NULL OR m.ice_audience=?)
       ORDER BY (m.is_forwarded=0 AND EXISTS (
         SELECT 1 FROM json_each(?) WHERE instr(lower(m.sender_name),value)>0)) DESC,
         (SELECT COUNT(*) FROM json_each(?) WHERE instr(lower(COALESCE(m.text,'') || ' ' || COALESCE(m.transcript,'')),value)>0) DESC,
         (m.ts>=?) DESC, rank, m.ts DESC, m.id DESC LIMIT ?`,
      ftsQuery, JSON.stringify(typeof chats === 'string' ? [chats] : chats),
      options?.audience ?? null, options?.audience ?? null,
      JSON.stringify(options?.terms ?? []), JSON.stringify(options?.terms ?? []), options?.since ?? 0, limit,
    ).map((r) => ({ message: toMessage(r), rank: Number(r['rank']) }));
  }

  /** Rebuilds the FTS entry of a message from its sender name, media kind, original text and transcript. */
  private reindex(id: number): void {
    this.run('DELETE FROM message_fts WHERE rowid = ?', id);
    const r = this.get('SELECT sender_name, kind, text, transcript, is_bot FROM messages WHERE id = ?', id);
    if (!r || Number(r['is_bot']) === 1) return;
    const text = s(r['text']);
    const transcript = s(r['transcript']);
    // Only index messages that have searchable text or transcript content.
    if (!text?.trim() && !transcript?.trim()) return;
    const kindMarker = String(r['kind']) === 'audio' ? 'audio voz 语音' : null;
    const body = [s(r['sender_name']), kindMarker, text, transcript].filter(Boolean).join('\n');
    if (body.trim()) this.run('INSERT INTO message_fts (rowid, body) VALUES (?, ?)', id, toIndexText(body));
  }

  // ---------------------------------------------------------------- transcripts
  /** Atomically claims a specific message for transcription. */
  claimTranscript(id: number, now: number, maxAttempts: number): boolean {
    return (
      this.run(
        `UPDATE messages SET transcript_status = 'processing', transcript_claimed_at = ?
         WHERE id = ? AND transcript_status IN ('pending', 'none', 'failed') AND transcript_attempts < ? AND media_ref IS NOT NULL`,
        now, id, maxAttempts,
      ).changes === 1
    );
  }

  /** Claims the oldest ready pending transcription from a freshly active chat, respecting retry backoff and cursor. */
  claimNextTranscript(now: number, maxAttempts: number, afterId = 0): StoredMessage | null {
    const r = this.get(
      `UPDATE messages SET transcript_status = 'processing', transcript_claimed_at = ?
       WHERE id = (
         SELECT m.id FROM messages m
         JOIN chats c ON c.id = m.chat_id
         WHERE c.status = 'active'
           AND (c.type = 'direct' OR c.evaluated_at IS NOT NULL)
           AND m.transcript_status = 'pending'
           AND m.transcript_attempts < ?
           AND m.media_ref IS NOT NULL
           AND (m.transcript_next_retry_at IS NULL OR m.transcript_next_retry_at <= ?)
           AND m.id > ?
         ORDER BY m.id LIMIT 1
       )
       RETURNING *`,
      now, maxAttempts, now, afterId,
    );
    return r ? toMessage(r) : null;
  }

  /** Total non-bot + bot messages persisted in a chat (used to skip redundant FTS expansion). */
  countMessages(chatId: string): number {
    return Number(this.get('SELECT COUNT(*) AS c FROM messages WHERE chat_id = ?', chatId)?.['c'] ?? 0);
  }

  /** Looks up an already-completed transcript for an identical audio content hash (SHA-256). */
  findTranscriptByAudioHash(sha256: string): { transcript: string; lang: DetectedLang; model: string } | null {
    const r = this.get(
      `SELECT transcript, transcript_lang, transcript_model FROM messages
       WHERE audio_sha256 = ? AND transcript_status = 'done' AND transcript IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
      sha256,
    );
    if (!r) return null;
    return {
      transcript: String(r['transcript']),
      lang: (s(r['transcript_lang']) as DetectedLang | null) ?? 'und',
      model: s(r['transcript_model']) ?? 'reused',
    };
  }

  /** Stores the transcript, optional audio content hash, drops media_ref, and reindexes. */
  completeTranscript(id: number, transcript: string, lang: DetectedLang, model: string, audioSha256?: string): void {
    transaction(this.db, () => {
      this.run(
        `UPDATE messages SET transcript = ?, transcript_lang = ?, transcript_model = ?, audio_sha256 = COALESCE(?, audio_sha256),
           transcript_status = 'done', transcript_claimed_at = NULL, transcript_next_retry_at = NULL, media_ref = NULL WHERE id = ?`,
        transcript, lang, model, audioSha256 ?? null, id,
      );
      this.reindex(id);
    });
  }

  /** Records a failed attempt; returns to pending with optional retry backoff until attempts are exhausted. */
  failTranscript(id: number, maxAttempts: number, terminal = false, nextRetryAt: number | null = null): TranscriptStatus {
    const t = terminal ? 1 : 0;
    this.run(
      `UPDATE messages SET transcript_attempts = transcript_attempts + 1, transcript_claimed_at = NULL,
         transcript_status = CASE WHEN ? = 1 OR transcript_attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
         transcript_next_retry_at = CASE WHEN ? = 1 OR transcript_attempts + 1 >= ? THEN NULL ELSE ? END,
         media_ref = CASE WHEN ? = 1 OR transcript_attempts + 1 >= ? THEN NULL ELSE media_ref END
       WHERE id = ?`,
      t, maxAttempts, t, maxAttempts, nextRetryAt, t, maxAttempts, id,
    );
    return (this.getMessage(id)?.transcriptStatus ?? 'failed');
  }

  /** Returns a claimed message to the queue without counting an attempt (e.g. budget deferral). */
  releaseTranscript(id: number, status: TranscriptStatus = 'pending'): void {
    this.run("UPDATE messages SET transcript_status = ?, transcript_claimed_at = NULL WHERE id = ? AND transcript_status = 'processing'", status, id);
  }

  /** Startup recovery (single-instance): immediately recovers all interrupted 'processing' transcriptions. */
  recoverStaleTranscripts(targetStatus: TranscriptStatus = 'pending'): number {
    return this.run(
      `UPDATE messages
       SET transcript_status = CASE WHEN media_ref IS NULL THEN 'failed' ELSE ? END,
           transcript_claimed_at = NULL,
           transcript_next_retry_at = NULL
       WHERE transcript_status = 'processing'`,
      targetStatus,
    ).changes;
  }

  countTranscripts(status: TranscriptStatus): number {
    return Number(this.get('SELECT COUNT(*) AS c FROM messages WHERE transcript_status = ?', status)?.['c'] ?? 0);
  }

  // ---------------------------------------------------------------- requests
  insertRequest(
    r: { chatId: string; triggerMessageId: number; requesterId: string; intent: Intent; instruction: string; targetKind: string },
    now: number,
  ): { id: number; inserted: boolean } {
    const res = this.run(
      `INSERT OR IGNORE INTO requests (chat_id, trigger_message_id, requester_id, intent, instruction, target_kind, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      r.chatId, r.triggerMessageId, r.requesterId, r.intent, r.instruction, r.targetKind, now, now,
    );
    if (res.changes === 1) return { id: res.lastInsertRowid, inserted: true };
    const existing = this.get('SELECT id FROM requests WHERE trigger_message_id = ?', r.triggerMessageId);
    return { id: Number(existing?.['id']), inserted: false };
  }

  getRequest(id: number): RequestRow | null {
    const r = this.get('SELECT * FROM requests WHERE id = ?', id);
    return r ? toRequest(r) : null;
  }

  requestByResponseMessage(messageId: number): RequestRow | null {
    const r = this.get('SELECT * FROM requests WHERE response_message_id = ?', messageId);
    return r ? toRequest(r) : null;
  }

  /** Startup recovery (single-instance): immediately expires all interrupted pending requests. */
  expirePendingRequests(now: number, reason: string): number {
    return this.run(
      "UPDATE requests SET status = 'expired', status_reason = ?, updated_at = ? WHERE status = 'pending'",
      reason, now,
    ).changes;
  }

  finishRequest(
    id: number,
    patch: {
      status: RequestStatus;
      reason?: string | null;
      targetMessageId?: number | null;
      responseLang?: string | null;
      responseMessageId?: number | null;
      sources?: number[];
      model?: string | null;
      costMicros?: number;
    },
    now: number,
  ): void {
    this.run(
      `UPDATE requests SET status = ?, status_reason = ?, target_message_id = COALESCE(?, target_message_id),
         response_lang = COALESCE(?, response_lang), response_message_id = COALESCE(?, response_message_id),
         sources = COALESCE(?, sources), model = COALESCE(?, model), cost_micros = cost_micros + ?, updated_at = ?
       WHERE id = ?`,
      patch.status, patch.reason ?? null, patch.targetMessageId ?? null, patch.responseLang ?? null, patch.responseMessageId ?? null,
      patch.sources ? JSON.stringify(patch.sources) : null, patch.model ?? null, patch.costMicros ?? 0, now, id,
    );
  }
}
