import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { migrate, openDatabase } from '../src/memory/database.ts';
import { retrieveContext } from '../src/memory/retrieval.ts';
import { buildFtsQuery } from '../src/memory/search.ts';
import { Store } from '../src/memory/store.ts';

describe('memory, bilingual search & selective retrieval', () => {
  it('runs migrations idempotently and deduplicates by (chat_id, wa_id)', () => {
    const db = openDatabase(':memory:');
    assert.equal(migrate(db), 3);
    assert.equal(migrate(db), 3);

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
});
