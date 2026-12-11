import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { migrate, openDatabase } from '../src/memory/database.ts';
import { MIGRATIONS } from '../src/memory/migrations.ts';
import { retrieveContext } from '../src/memory/retrieval.ts';
import { buildFtsQuery } from '../src/memory/search.ts';
import { Store } from '../src/memory/store.ts';

describe('memory, bilingual search & selective retrieval', () => {
  it('runs migrations idempotently and deduplicates by (chat_id, wa_id)', () => {
    const db = openDatabase(':memory:');
    assert.equal(migrate(db), 5);
    assert.equal(migrate(db), 5);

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
    assert.deepEqual(store.search('g1@g.us', q1, 10).map((h) => h.message.id), [mMoney.id]);

    // 2-char Chinese term: 合同 (strictly isolated to g1)
    const q2 = buildFtsQuery(['合同']);
    assert.ok(q2);
    assert.deepEqual(store.search('g1@g.us', q2, 10).map((h) => h.message.id), [mContract.id]);

    // 2-char Chinese term inside audio transcript: 发票
    const q3 = buildFtsQuery(['发票']);
    assert.ok(q3);
    assert.deepEqual(store.search('g1@g.us', q3, 10).map((h) => h.message.id), [mAudio.id]);

    // Sender + audio marker search finds transcribed voice notes even without topic words
    const qAudio = buildFtsQuery(['Wei', 'audio']);
    assert.ok(qAudio);
    assert.equal(store.search('g1@g.us', qAudio, 10)[0]?.message.id, mAudio.id);

    // Portuguese accent & plural variants: "fornecedores" & "reunioes"
    const q4 = buildFtsQuery(['fornecedores', 'reunioes']);
    assert.ok(q4);
    assert.deepEqual(store.search('g1@g.us', q4, 10).map((h) => h.message.id), [mSupplier.id]);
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
      { recentMessages: 3, maxRetrieved: 5, contextTokenBudget: 500 },
      {
        chatId: 'g1@g.us',
        triggerMessage: store.getMessage(trigger.id)!,
        intent: 'ask',
        instruction: 'o que falaram sobre o contrato?',
        target: null,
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
      { recentMessages: 4, maxRetrieved: 10, contextTokenBudget: 120 },
      {
        chatId: 'g1@g.us',
        triggerMessage: store.getMessage(trigger.id)!,
        intent: 'ask',
        instruction: 'qual é o valor do contrato?',
        target: null,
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
    assert.equal(hits[0]?.message.id, newTie.id);
    assert.equal(hits[1]?.message.id, oldTie.id);
    db.close();
  });

  it('migration v4 removes historical simulated shadow replies while preserving real messages, requests, ledger and FK integrity', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    // Apply migrations v1..v3 only to simulate an existing DB from before shadow isolation.
    for (const m of MIGRATIONS.filter((x) => x.version <= 3)) {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
    }

    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'Grupo Real', 1000);
    const realMsg = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'wa_real_1', senderId: 'u1', senderName: 'Wei', timestamp: 1000, kind: 'text',
        text: 'Mensagem real do grupo', lang: 'pt', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      1000,
    );
    const realBot = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'wa_sent_bot_1', senderId: 'bot', senderName: 'SinoBridge', timestamp: 1500, kind: 'text',
        text: 'Resposta real enviada', lang: 'pt', quotedWaId: 'wa_real_1', quotedText: null, isBot: true, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      1500,
    );
    const shadow1 = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'shadow_1', senderId: 'bot', senderName: 'SinoBridge', timestamp: 2000, kind: 'text',
        text: 'Resposta simulada antiga 1', lang: 'pt', quotedWaId: 'wa_real_1', quotedText: null, isBot: true, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      2000,
    );
    const shadow2 = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'shadow_1700000000_2', senderId: 'bot', senderName: 'SinoBridge', timestamp: 2500, kind: 'text',
        text: 'Resposta simulada antiga 2', lang: 'pt', quotedWaId: 'wa_real_1', quotedText: null, isBot: true, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      2500,
    );
    // Ensure LIKE underscore is escaped properly: 'shadowX1' must NOT be deleted.
    const notShadow = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'shadowX1', senderId: 'bot', senderName: 'SinoBridge', timestamp: 2600, kind: 'text',
        text: 'Não é shadow_', lang: 'pt', quotedWaId: null, quotedText: null, isBot: true, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      2600,
    );
    const trigger2 = store.insertMessage(
      {
        chatId: 'g1@g.us', waId: 'wa_real_2', senderId: 'u1', senderName: 'Wei', timestamp: 3000, kind: 'text',
        text: '@SinoBridge', lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      },
      3000,
    );

    // Request 1 pointed to shadow_1; Request 2 pointed to real sent bot message.
    const reqShadow = store.insertRequest(
      { chatId: 'g1@g.us', triggerMessageId: realMsg.id, requesterId: 'u1', intent: 'explain', instruction: '', targetKind: 'self' },
      2000,
    );
    store.finishRequest(
      reqShadow.id,
      { status: 'done', responseMessageId: shadow1.id, sources: [realMsg.id], model: 'gemini-4-hydrogen', costMicros: 1234 },
      2000,
    );
    const reqReal = store.insertRequest(
      { chatId: 'g1@g.us', triggerMessageId: trigger2.id, requesterId: 'u1', intent: 'explain', instruction: '', targetKind: 'previous' },
      3000,
    );
    store.finishRequest(
      reqReal.id,
      { status: 'done', responseMessageId: realBot.id, sources: [realMsg.id], model: 'gemini-4-hydrogen', costMicros: 5678 },
      3000,
    );

    // Budget ledger entry must remain untouched.
    db.prepare(
      `INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, actual_micros, settled_at)
       VALUES (2000, '2026-12-09', '2026-12', 'respond', 'gemini-4-hydrogen', 0, 'settled', 2000, 1234, 2001)`,
    ).run();

    // Run migration v4!
    assert.equal(migrate(db), 5);
    assert.equal(store.getMessage(shadow1.id), null, 'shadow_1 must be deleted');
    assert.equal(store.getMessage(shadow2.id), null, 'shadow_* must be deleted');
    assert.ok(store.getMessage(realMsg.id), 'real user message must be preserved');
    assert.ok(store.getMessage(trigger2.id), 'second real user message must be preserved');
    assert.ok(store.getMessage(realBot.id), 'real bot reply must be preserved');
    assert.ok(store.getMessage(notShadow.id), 'escaped underscore must not match shadowX1');

    // Requests and budget ledger preserved; shadow response_message_id unlinked cleanly.
    const rShadowAfter = store.getRequest(reqShadow.id)!;
    assert.equal(rShadowAfter.responseMessageId, null);
    assert.equal(rShadowAfter.costMicros, 1234);
    assert.deepEqual(rShadowAfter.sources, [realMsg.id]);
    assert.equal(store.getRequest(reqReal.id)?.responseMessageId, realBot.id);

    const ledgerCount = db.prepare('SELECT COUNT(*) AS c, SUM(actual_micros) AS s FROM budget_ledger').get() as { c: number; s: number };
    assert.equal(ledgerCount.c, 1);
    assert.equal(ledgerCount.s, 1234);

    // Foreign key integrity check must return 0 violations.
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkErrors.length, 0);
    db.close();
  });
});
