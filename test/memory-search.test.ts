import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/memory/database.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { retrieveContext } from '../src/memory/retrieval.ts';
import { buildFtsQuery, extractTerms } from '../src/memory/search.ts';
import { Store } from '../src/memory/store.ts';

describe('memory, bilingual search & selective retrieval', () => {
  it('initializes a conversation-only database and deduplicates by (chat_id, wa_id)', () => {
    const db = openDatabase(':memory:');
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='budget_ledger'").get(), undefined);

    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'Amigos', 1000);
    const first = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'wa1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
        text: 'Olá!', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      1000,
    );
    const dup = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'wa1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
        text: 'Olá!', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      1001,
    );
    assert.equal(first.inserted, true);
    assert.equal(dup.inserted, false);
    assert.equal(dup.id, first.id);
  });

  it('finds 1-2 char Chinese terms, Portuguese accent/plural variants, transcripts, and isolates chats', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'G1', 1000);
    store.ensureChat('g2@g.us', 'group', 'G2', 1000);

    const add = (chatId: string, waId: string, text: string | null, ts: number, kind: 'text' | 'audio' = 'text') =>
      store.insertMessage(
        {
          chatId, waId, senderId: 'u1', senderName: 'Wei', timestamp: ts, kind, text, lang: 'und',
          quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
          audioSeconds: kind === 'audio' ? 20 : null, mediaRef: kind === 'audio' ? `ref_${waId}` : null,
          transcriptStatus: kind === 'audio' ? 'pending' : 'none',
        },
        ts,
      );

    const mMoney = add('g1@g.us', 'm1', '钱已经转过去了', 1000);
    const mContract = add('g1@g.us', 'm2', '合同明天上午签', 2000);
    const mSupplier = add('g1@g.us', 'm3', 'O fornecedor confirmou a reunião sobre as amostras.', 3000);
    const mAudio = add('g1@g.us', 'm4', null, 4000, 'audio');
    // Secret message in another group containing the exact same Chinese keyword.
    add('g2@g.us', 'x1', '合同在另一个群里谈', 5000);

    // Transcribe audio and verify mediaRef is cleared and transcript becomes searchable.
    store.completeTranscript(mAudio.id, '关于发票的事情我明天发给你们', 'zh', 'fast-model');
    assert.equal(store.getMessage(mAudio.id)?.mediaRef, null);

    // 1-char Chinese term: 钱
    const q1 = buildFtsQuery(['钱']);
    assert.ok(q1);
    assert.deepEqual(store.search('g1@g.us', q1, 10).map((m) => m.id), [mMoney.id]);

    // 2-char Chinese term: 合同 (strictly isolated to g1)
    const q2 = buildFtsQuery(['合同']);
    assert.ok(q2);
    assert.deepEqual(store.search('g1@g.us', q2, 10).map((m) => m.id), [mContract.id]);

    // 2-char Chinese term inside audio transcript: 发票
    const q3 = buildFtsQuery(['发票']);
    assert.ok(q3);
    assert.deepEqual(store.search('g1@g.us', q3, 10).map((m) => m.id), [mAudio.id]);

    // Sender + audio marker search finds transcribed voice notes even without topic words
    const qAudio = buildFtsQuery(['Wei', 'audio']);
    assert.ok(qAudio);
    assert.equal(store.search('g1@g.us', qAudio, 10)[0]?.id, mAudio.id);

    // Portuguese accent & plural variants: "fornecedores" & "reunioes"
    const q4 = buildFtsQuery(['fornecedores', 'reunioes']);
    assert.ok(q4);
    assert.deepEqual(store.search('g1@g.us', q4, 10).map((m) => m.id), [mSupplier.id]);
  });

  it('retrieves cross-language context via expandedTerms within token budget with traceability', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'G1', 1000);

    const mOld = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'old1', senderId: 'u2', senderName: 'Li', timestamp: 1000, kind: 'text',
        text: '合同已经签好了，下周一发货', lang: 'zh', quotedWaId: null, quotedText: null, isBot: false,
        isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      1000,
    );
    // Insert 15 filler messages so old1 falls outside recent window of 3.
    for (let i = 0; i < 15; i++) {
      store.insertMessage(
        {
          chatId: 'g1@g.us', waId: `fill_${i}`, senderId: 'u1', senderName: 'João', timestamp: 2000 + i * 100, kind: 'text',
          text: `Conversa aleatória número ${i}`, lang: 'pt', quotedWaId: null, quotedText: null, isBot: false,
          isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
        },
        2000 + i * 100,
      );
    }
    const trigger = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'trig', senderId: 'u1', senderName: 'João', timestamp: 9000, kind: 'text',
        text: '@SinoBridge o que falaram sobre o contrato?', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false,
        isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      9000,
    );

    const ctx = retrieveContext(
      store,
      { recentMessages: 3, contextTokenBudget: 500 },
      {
        triggerMessage: store.getMessage(trigger.id)!,
        intent: 'ask',
        terms: extractTerms('o que falaram sobre o contrato?'),
        expandedTerms: ['合同', '发货'],
      },
    );

    assert.ok(ctx.sourceIds.includes(mOld.id), 'should recover Chinese message from Portuguese question via expandedTerms');
    assert.ok(ctx.estimatedTokens <= 500);
    // Chronological order guaranteed.
    for (let i = 1; i < ctx.messages.length; i++) {
      assert.ok(ctx.messages[i - 1]!.timestamp <= ctx.messages[i]!.timestamp);
    }
  });

  it('prioritizes recent messages and updated decisions over older lexical FTS matches under a tight token budget', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'Comex', 1000);

    // Several long older messages repeating "contrato" with superseded prices.
    const oldIds: number[] = [];
    for (let i = 0; i < 6; i++) {
      const m = store.insertMessage(
        {
          chatId: 'g1@g.us', waId: `old_c_${i}`, senderId: 'u1', senderName: 'Ana', timestamp: 1000 + i * 100, kind: 'text',
          text: `Proposta antiga ${i} do contrato de frete com valor inicial de 12万 e embarque na sexta-feira segundo minuta preliminar ${'detalhe '.repeat(18)}`,
          lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
        },
        1000 + i * 100,
      );
      oldIds.push(m.id);
    }

    // Newer superseding decision that does NOT even repeat the word "contrato".
    const revised = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'rev_1', senderId: 'u2', senderName: 'Wei', timestamp: 50_000, kind: 'text',
        text: 'Atualização final: fechamos em 11.5万 e embarque mudou para terça-feira.',
        lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      50_000,
    );
    const trigger = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'ask_c', senderId: 'u1', senderName: 'Ana', timestamp: 60_000, kind: 'text',
        text: '@ICEstente qual é o valor do contrato?', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false,
        isForwarded: false, audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      60_000,
    );

    // Tight budget (120 tokens) cannot hold all 6 long older FTS matches + recent decision -> recent decision MUST win!
    const ctx = retrieveContext(
      store,
      { recentMessages: 4, contextTokenBudget: 120 },
      {
        triggerMessage: store.getMessage(trigger.id)!,
        intent: 'ask',
        terms: extractTerms('qual é o valor do contrato?'),
      },
    );

    assert.ok(ctx.sourceIds.includes(revised.id), 'recent updated decision must survive tight budget ahead of older lexical hits');
    assert.ok(ctx.estimatedTokens <= 120);

    // Tied BM25 FTS matches must prefer the newer message first.
    const oldTie = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'tie_old', senderId: 'u1', senderName: 'Ana', timestamp: 70_000, kind: 'text',
        text: 'prazo canal verde', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      70_000,
    );
    const newTie = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'tie_new', senderId: 'u1', senderName: 'Ana', timestamp: 80_000, kind: 'text',
        text: 'prazo canal verde', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      80_000,
    );
    const hits = store.search('g1@g.us', buildFtsQuery(['prazo', 'verde'])!, 2);
    assert.equal(hits[0]?.id, newTie.id);
    assert.equal(hits[1]?.id, oldTie.id);
    db.close();
  });

  it('opens existing v5 chats in place without touching historical financial records', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-v5-'));
    try {
      const file = path.join(dir, 'sinobridge.db');
      const db = openDatabase(file);
      new Store(db).ensureChat('group@g.us', 'group', 'Maré', 1000);
      db.exec(`ALTER TABLE messages ADD COLUMN transcript_claimed_at INTEGER;
        CREATE TABLE budget_ledger(actual_micros INTEGER);
        INSERT INTO budget_ledger VALUES (9123);`);
      db.close();

      const reopened = openDatabase(file);
      try {
        assert.equal(reopened.prepare('PRAGMA user_version').get()!.user_version, 5);
        assert.equal(new Store(reopened).getChat('group@g.us')?.name, 'Maré');
        assert.equal(reopened.prepare('SELECT actual_micros FROM budget_ledger').get()!.actual_micros, 9123);
        assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { reopened.close(); }

      // Legacy v5 database created without Stage 1 media columns opens in place and gains nullable columns idempotently.
      const legacyFile = path.join(dir, 'legacy-v5.db');
      const legacy = new DatabaseSync(legacyFile);
      legacy.exec(`
        CREATE TABLE chats (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, status TEXT NOT NULL DEFAULT 'unknown',
          status_reason TEXT, leave_after INTEGER, ice_member TEXT, ice_since INTEGER, memory_scope TEXT,
          memory_through INTEGER NOT NULL DEFAULT 0, evaluated_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), wa_id TEXT NOT NULL,
          sender_id TEXT NOT NULL, sender_name TEXT, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT,
          lang TEXT NOT NULL DEFAULT 'und', quoted_wa_id TEXT, quoted_text TEXT, is_bot INTEGER NOT NULL DEFAULT 0,
          is_forwarded INTEGER NOT NULL DEFAULT 0, ice_audience TEXT, audio_seconds INTEGER, media_ref TEXT,
          transcript TEXT, transcript_lang TEXT, transcript_status TEXT NOT NULL DEFAULT 'none',
          transcript_attempts INTEGER NOT NULL DEFAULT 0, transcript_model TEXT, transcript_next_retry_at INTEGER,
          audio_sha256 TEXT, created_at INTEGER NOT NULL, UNIQUE (chat_id, wa_id));
        CREATE VIRTUAL TABLE message_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2');
        PRAGMA user_version=5;
      `);
      legacy.close();
      const migrated = openDatabase(legacyFile);
      try {
        assert.equal(migrated.prepare('PRAGMA user_version').get()!.user_version, 5);
        const cols = new Set((migrated.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name));
        for (const col of ['media_mime', 'media_name', 'media_bytes', 'media_status', 'media_extract', 'media_sha256', 'media_model']) {
          assert.ok(cols.has(col), `missing additive column ${col}`);
        }
      } finally { migrated.close(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsupported schemas without rewriting data or applying old migrations', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-schema-'));
    try {
      const file = path.join(dir, 'history.db');
      const old = new DatabaseSync(file);
      old.exec('CREATE TABLE history (value TEXT); INSERT INTO history VALUES (123); PRAGMA user_version=4');
      old.close();
      assert.throws(() => openDatabase(file), /Unsupported conversation schema/);
      const check = new DatabaseSync(file, { readOnly: true });
      assert.equal(check.prepare('SELECT value FROM history').get()!.value, '123');
      assert.equal(check.prepare('PRAGMA user_version').get()!.user_version, 4);
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
