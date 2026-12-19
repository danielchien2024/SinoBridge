import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import { LlmError } from '../src/app/ports.ts';
import { Transcriber } from '../src/app/transcriber.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, FakeLlm, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

function setup(envOverrides: Record<string, string | undefined> = {}, budget?: BudgetLedger) {
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const clock = new FakeClock('2026-12-09T15:00:00Z');
  const wa = new FakeWhatsApp();
  const llm = new FakeLlm();
  const config = makeTestConfig(envOverrides);
  const ledger = budget ?? new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const sink = new FakeLogSink({ logMessageContent: config.logMessageContent, clock });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget: ledger, config, clock, log: sink.logger });

  const groupId = '1203630100@g.us';
  wa.groups.set(groupId, [
    { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' }, // bot
    { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }, // authorizer
    { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' }, // friend (non-authorizer)
  ]);

  return { db, store, clock, wa, llm, config, sink, budget: ledger, engine, groupId };
}

function groupMsg(groupId: string, overrides: Partial<InboundMessage>): InboundMessage {
  return {
    chatId: groupId,
    chatType: 'group',
    chatName: 'Amigos BR-CN',
    messageId: `m_${Math.random().toString(36).slice(2, 8)}`,
    sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    senderName: 'Wei',
    timestamp: Date.parse('2026-12-09T15:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('SinoBridgeEngine (offline end-to-end)', () => {
  it('silently stores group messages without leaking content to logs, and explains on lone mention', async () => {
    const { engine, wa, llm, sink, groupId } = setup();

    const r1 = await engine.onMessage(groupMsg(groupId, { messageId: 'g1', text: '这个事儿差不多就行，别太较真' }));
    assert.equal(r1.status, 'stored_silent');
    assert.equal(wa.sent.length, 0);
    assert.equal(llm.respondCalls.length, 0);

    // Lone mention by non-authorizer friend (allowed because an authorizer is in the group!).
    const r2 = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'g2',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        senderName: 'Daniel',
        text: '@SinoBridge',
        mentions: ['999000111@lid'],
      }),
    );
    assert.equal(r2.status, 'replied');
    if (r2.status === 'replied') {
      assert.equal(r2.responseLang, 'pt');
      assert.ok(r2.sources.length >= 1);
    }
    assert.equal(llm.respondCalls.length, 1);
    assert.equal(llm.respondCalls[0]?.intent, 'explain');
    assert.equal(llm.respondCalls[0]?.targets[0]?.waId, 'g1');

    // Privacy check: message contents must NOT appear in logs when LOG_MESSAGE_CONTENT=false.
    const allLogs = sink.lines.join('\n');
    assert.equal(allLogs.includes('差不多'), false);
    assert.equal(allLogs.includes('Resposta simulada'), false);
  });

  it('transcribes passive audio once, deduplicates concurrent demand, reuses at 0 tokens, and skips inactive groups', async () => {
    const { engine, wa, llm, store, groupId } = setup();
    wa.audios.set('audio_ref_1', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });

    let releaseTranscribe!: () => void;
    const started = new Promise<void>((res) => {
      llm.onTranscribe = async () => {
        res();
        await new Promise<void>((r) => {
          releaseTranscribe = r;
        });
        return { text: '明天上午十点在公司楼下见', lang: 'zh', usage: { inputTokens: 500, audioInputTokens: 400, outputTokens: 50 } };
      };
    });

    // Passive audio arrives (no mention -> stored_silent).
    const rAudio = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'a1',
        kind: 'audio',
        audio: { seconds: 15, mimeType: 'audio/ogg', mediaRef: 'audio_ref_1' },
      }),
    );
    assert.equal(rAudio.status, 'stored_silent');

    // Start passive drain; while it is in flight, user mentions bot quoting that audio!
    const drainPromise = engine.drainTranscriptions();
    await started;

    const reqPromise = engine.onMessage(
      groupMsg(groupId, {
        messageId: 'q_tr',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge',
        quoted: { messageId: 'a1' },
      }),
    );

    releaseTranscribe();
    const [drained, trReply] = await Promise.all([drainPromise, reqPromise]);

    assert.equal(drained, 1);
    assert.equal(llm.transcribeCalls.length, 1, 'audio must be transcribed exactly once even under concurrent demand');
    assert.equal(llm.respondCalls.length, 1);
    assert.equal(llm.respondCalls[0]?.targets[0]?.transcript, '明天上午十点在公司楼下见');
    assert.equal(trReply.status, 'replied');
    assert.equal(store.getMessageByWaId(groupId, 'a1')?.mediaRef, null, 'mediaRef must be cleared after transcription');

    // Later cross-language question finds the transcribed audio in memory without re-transcribing.
    llm.onExpand = async () => ({ terms: ['公司', '明天'], usage: { inputTokens: 80, outputTokens: 20 } });
    const askReply = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_audio',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge onde combinamos de nos encontrar amanhã?',
        mentions: ['5511900000000@s.whatsapp.net'],
      }),
    );
    assert.equal(askReply.status, 'replied');
    assert.equal(llm.transcribeCalls.length, 1);
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'a1'));

    // If last authorizer leaves while another audio is pending, drainTranscriptions must NOT process it!
    wa.audios.set('audio_ref_2', { bytes: new Uint8Array([4, 5]), mimeType: 'audio/ogg' });
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'a2',
        kind: 'audio',
        audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'audio_ref_2' },
      }),
    );
    wa.groups.set(groupId, [{ jid: '8613800138000@s.whatsapp.net' }]);
    await engine.onParticipantsChanged(groupId);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(llm.transcribeCalls.length, 1);
  });

  it('continues conversation on reply to bot with prior sources and handles unavailable quoted targets', async () => {
    const { engine, llm, groupId } = setup();

    await engine.onMessage(groupMsg(groupId, { messageId: 'src1', text: '货下周三发，运费800美元' }));
    const first = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'm_ask1',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge',
        quoted: { messageId: 'src1' },
      }),
    );
    assert.equal(first.status, 'replied');
    const botWaId = first.status === 'replied' ? first.responseWaId : '';

    // Reply directly to bot's message without mentioning it -> continue.
    const second = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'm_cont',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: 'esse frete é aéreo ou marítimo?',
        quoted: { messageId: botWaId, sender: { jid: '999000111@lid' } },
      }),
    );
    assert.equal(second.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'continue');
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'src1'));

    // Quoting a message from before the bot joined sets targetUnavailable + quotedFallbackText.
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'm_old_quote',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge',
        quoted: { messageId: 'before_bot_joined', text: 'trecho antigo' },
      }),
    );
    assert.equal(llm.respondCalls.at(-1)?.targetUnavailable, true);
    assert.equal(llm.respondCalls.at(-1)?.quotedFallbackText, 'trecho antigo');
  });

  it('handles authorized DM forwards/audios in pt-BR and ignores unauthorized DMs completely', async () => {
    const { engine, wa, llm, store } = setup();
    wa.audios.set('dm_audio_1', { bytes: new Uint8Array([9, 8, 7]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '你那边方便的话下午给我回个电话', lang: 'zh', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    // Unauthorized DM -> ignored, NOT stored.
    const unauth = await engine.onMessage({
      chatId: '5511777770000@s.whatsapp.net',
      chatType: 'direct',
      messageId: 'dm_bad',
      sender: { jid: '5511777770000@s.whatsapp.net', phone: '5511777770000' },
      timestamp: Date.parse('2026-12-09T15:00:00Z'),
      kind: 'text',
      text: 'oi',
      mentions: [],
      isForwarded: false,
      fromMe: false,
    });
    assert.equal(unauth.status, 'ignored');
    assert.equal(store.getMessageByWaId('5511777770000@s.whatsapp.net', 'dm_bad'), null);
    assert.equal(wa.sent.length, 0);

    // Authorized DM forwarded audio -> transcribed & explained in pt-BR.
    const dmAudio = await engine.onMessage({
      chatId: '5511999991111@s.whatsapp.net',
      chatType: 'direct',
      messageId: 'dm_ok_1',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      timestamp: Date.parse('2026-12-09T15:01:00Z'),
      kind: 'audio',
      audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'dm_audio_1' },
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    assert.equal(dmAudio.status, 'replied');
    if (dmAudio.status === 'replied') assert.equal(dmAudio.responseLang, 'pt');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'explain');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.transcript, '你那边方便的话下午给我回个电话');
  });

  it('rejects 1:1, group and video calls when possible and ignores failures safely', async () => {
    const { engine, wa } = setup();
    assert.equal(await engine.onCall({ callId: 'c1', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '5511777770000@s.whatsapp.net', isGroup: false, isVideo: false }), true);
    assert.equal(await engine.onCall({ callId: 'c2', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '1203630100@g.us', isGroup: true, isVideo: true }), true);
    assert.equal(wa.rejectedCalls.length, 2);

    wa.rejectCallResult = 'throw';
    assert.equal(await engine.onCall({ callId: 'c3', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '1203630100@g.us', isGroup: true, isVideo: true }), false);
  });

  it('allows rapid legitimate requests without rate drops, enforces budget limits and crash recovery', async () => {
    const { engine, wa, llm, store, budget, clock, groupId } = setup({ MONTHLY_BUDGET_USD: '10' });

    // Rapid consecutive requests from the same user succeed with zero cooldown drops.
    const rapid1 = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'rapid_1',
        sender: { jid: '5511999992222@s.whatsapp.net' },
        text: '@SinoBridge primeira pergunta',
      }),
    );
    const rapid2 = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'rapid_2',
        sender: { jid: '5511999992222@s.whatsapp.net' },
        text: '@SinoBridge segunda pergunta imediata',
      }),
    );
    assert.equal(rapid1.status, 'replied');
    assert.equal(rapid2.status, 'replied');

    // First attempt throws retryable non-billed 429 -> releases budget and retries -> succeeds and crosses the monthly limit.
    let attempts = 0;
    llm.onRespond = async () => {
      attempts++;
      if (attempts === 1) throw new LlmError('rate_limited', { retryable: true, possiblyBilled: false });
      return { text: 'Explicação pronta', usage: { inputTokens: 2_000, outputTokens: 2_000_000 } };
    };

    const r1 = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'retry_1',
        sender: { jid: '5511999992222@s.whatsapp.net' },
        text: '@SinoBridge explica isso',
      }),
    );
    assert.equal(r1.status, 'replied');
    assert.equal(attempts, 2);
    const rCap = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'cap_1',
        sender: { jid: '5511999992222@s.whatsapp.net' },
        timestamp: clock.now(),
        text: '@SinoBridge terceira coisa',
      }),
    );
    assert.equal(rCap.status, 'denied');
    if (rCap.status === 'denied') assert.equal(rCap.reason, 'monthly_limit');
    const noticeCountBefore = wa.sent.filter((m) => m.chatId === groupId && m.text.includes('saldo mensal')).length;
    assert.equal(noticeCountBefore, 1);

    // Repeating doesn't spam budget notice.
    clock.advance(6000);
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'cap_2',
        sender: { jid: '5511999992222@s.whatsapp.net' },
        timestamp: clock.now(),
        text: '@SinoBridge quarta coisa',
      }),
    );
    const noticeCountAfter = wa.sent.filter((m) => m.chatId === groupId && m.text.includes('saldo mensal')).length;
    assert.equal(noticeCountAfter, 1);

    // Crash recovery: stale processing transcript & stale reservation & stale pending request.
    const stuckAudio = store.insertMessage(
      {
        chatId: groupId, waId: 'stuck_a', senderId: 'u1', senderName: 'Wei', timestamp: clock.now(), kind: 'audio',
        text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: 10, mediaRef: 'ref_stuck', transcriptStatus: 'pending',
      },
      clock.now(),
    );
    store.claimTranscript(stuckAudio.id);
    store.insertRequest(
      { chatId: groupId, triggerMessageId: stuckAudio.id, requesterId: 'u1', intent: 'ask', instruction: 'hi', targetKind: 'none' },
      clock.now(),
    );
    budget.reserve({ task: 'expand', model: GEMINI_MODEL, passive: false, continuation: true, estimate: { inputTokens: 100, outputTokens: 10 }, now: clock.now() });

    clock.advance(20 * 60_000);
    const rec = engine.recover();
    assert.equal(rec.staleTranscriptsRequeued, 1);
    assert.equal(rec.staleReservationsSettled, 1);
    assert.equal(rec.staleRequestsExpired, 1);
    assert.equal(store.getMessage(stuckAudio.id)?.transcriptStatus, 'pending');
  });

  it('skips oversized audio without downloading, blocks storage in unauthorized groups, and persists across disk DB reopen', async () => {
    const { engine, wa, llm, store, groupId } = setup({ AUDIO_MAX_SECONDS: '60' });

    // Oversized audio is marked skipped with null mediaRef and never downloaded.
    const bigAudio = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'big_a',
        kind: 'audio',
        audio: { seconds: 90, mimeType: 'audio/ogg', mediaRef: 'ref_big' },
      }),
    );
    assert.equal(bigAudio.status, 'stored_silent');
    assert.equal(store.getMessageByWaId(groupId, 'big_a')?.transcriptStatus, 'skipped');
    assert.equal(store.getMessageByWaId(groupId, 'big_a')?.mediaRef, null);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(wa.downloadCalls, 0);

    const askBig = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_big',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge',
        quoted: { messageId: 'big_a' },
      }),
    );
    assert.equal(askBig.status, 'replied');
    assert.equal(llm.transcribeCalls.length, 0);
    assert.equal(llm.respondCalls.length, 0);
    assert.ok(wa.sent.at(-1)?.text.includes('duração máxima'));

    // Unauthorized group message must NOT be stored at all.
    const badGroup = '1203639999@g.us';
    wa.groups.set(badGroup, [{ jid: '5511777770000@s.whatsapp.net' }]);
    const badRes = await engine.onMessage(groupMsg(badGroup, { messageId: 'bad_m1', text: 'segredo' }));
    assert.equal(badRes.status, 'ignored');
    assert.equal(store.getMessageByWaId(badGroup, 'bad_m1'), null);

    // Ambiguous timeout error (possiblyBilled: true) is settled conservatively and prevents runaway retries.
    llm.onRespond = async () => {
      throw new LlmError('timeout', { retryable: true, possiblyBilled: true });
    };
    const rTimeout = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'timeout_1',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge explica o contexto',
      }),
    );
    assert.equal(rTimeout.status, 'failed');
    const failedReq = rTimeout.status === 'failed' ? store.getRequest(rTimeout.requestId) : null;
    assert.ok(failedReq && failedReq.costMicros > 0, 'ambiguous timeouts must conservatively account for reserved spend');

    // Disk-backed SQLite persistence across close & reopen (WAL mode).
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sinobridge-test-'));
    const dbFile = path.join(tmpDir, 'sinobridge.db');
    try {
      const db1 = openDatabase(dbFile);
      const s1 = new Store(db1);
      s1.ensureChat('g_disk@g.us', 'group', 'Disk Test', 1000);
      s1.insertMessage(
        {
          chatId: 'g_disk@g.us', waId: 'd1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
          text: '发票已经开好了', lang: 'zh', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
          audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
        },
        1000,
      );
      s1.activateMemory('g_disk@g.us', 'g_disk@g.us', 10, []);
      db1.close();

      const db2 = openDatabase(dbFile);
      const s2 = new Store(db2);
      assert.equal(s2.getMessageByWaId('g_disk@g.us', 'd1')?.text, '发票已经开好了');
      assert.deepEqual(s2.pendingMemories(), ['g_disk@g.us']);
      const pending = s2.memory('g_disk@g.us')!;
      const delta = s2.memoryDelta('g_disk@g.us', pending.cursor, pending.wanted, 10);
      assert.deepEqual(delta.map(d => d.message.waId), ['d1']);
      s2.saveMemory('g_disk@g.us', pending.cursor, pending.wanted, [{ text: 'Fatura emitida', sources: [delta[0]!.message.id] }]);
      db2.close();
      const db3 = openDatabase(dbFile);
      const persisted = new Store(db3);
      assert.deepEqual(persisted.pendingMemories(), []);
      assert.equal(persisted.memory('g_disk@g.us')!.notes[0]?.text, 'Fatura emitida');
      db3.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents forwarded messages from skewing profile, flags ambiguous lone mentions, dedups audio by hash, and skips redundant expansion', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ HISTORY_WINDOW_MESSAGES: '4' });
    const sameBytes = new Uint8Array([42, 43, 44, 45]);
    wa.audios.set('hash_ref_1', { bytes: sameBytes, mimeType: 'audio/ogg' });
    wa.audios.set('hash_ref_2', { bytes: sameBytes, mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '明天下午三点开会', lang: 'zh', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    // 1. Forwarded Chinese messages & audio in DM must NOT bump zh_count on Daniel's profile.
    await engine.onMessage({
      chatId: '5511999991111@s.whatsapp.net',
      chatType: 'direct',
      messageId: 'fwd_zh_text',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      timestamp: clock.now(),
      kind: 'text',
      text: '这个合同明天一定要签完',
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    await engine.onMessage({
      chatId: '5511999991111@s.whatsapp.net',
      chatType: 'direct',
      messageId: 'fwd_zh_audio',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      timestamp: clock.now(),
      kind: 'audio',
      audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'hash_ref_1' },
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    assert.equal(store.getProfile('5511999991111@s.whatsapp.net'), null);
    assert.equal(llm.transcribeCalls.length, 1);

    // 2. Identical audio forwarded into group reuses transcript via SHA-256 with 0 extra LLM calls!
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'g_dup_audio',
        kind: 'audio',
        audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'hash_ref_2' },
        isForwarded: true,
      }),
    );
    assert.equal(await engine.drainTranscriptions(), 1);
    assert.equal(llm.transcribeCalls.length, 1, 'identical audio bytes must reuse transcript without re-calling LLM');
    assert.equal(store.getMessageByWaId(groupId, 'g_dup_audio')?.transcript, '明天下午三点开会');

    // 3. Unquoted lone mention after recent messages from multiple senders passes both in context to Gemini.
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'amb_1',
        sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
        senderName: 'Wei',
        timestamp: clock.now(),
        text: '你觉得这个方案怎么样？',
      }),
    );
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'amb_2',
        sender: { jid: '5511999992222@s.whatsapp.net', phone: '5511999992222' },
        senderName: 'Carla',
        timestamp: clock.now() + 10_000,
        text: 'Acho melhor esperar até sexta.',
      }),
    );
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'amb_mention',
        sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
        senderName: 'Daniel',
        timestamp: clock.now() + 20_000,
        text: '@SinoBridge',
        mentions: ['999000111@lid'],
      }),
    );
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'amb_1'));
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'amb_2'));
    // Total messages in group (4) <= recentMessages+1 (5) -> redundant expandQuery was skipped!
    assert.equal(llm.expandCalls.length, 0);

    // 4. Once history exceeds recent window, expandQuery runs for history questions.
    for (let i = 0; i < 4; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `more_${i}`, text: `Mensagem extra ${i}`, timestamp: clock.now() + 30_000 + i * 1000 }));
    }
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_hist',
        sender: { jid: '5511999991111@s.whatsapp.net' },
        timestamp: clock.now() + 40_000,
        text: '@SinoBridge qual foi o horário da reunião?',
        mentions: ['999000111@lid'],
      }),
    );
    assert.equal(llm.expandCalls.length, 1);
  });

  it('retries truncated Gemini responses with doubled maxOutputTokens and appends notice if still truncated', async () => {
    const { engine, wa, llm, store, groupId } = setup();

    // Case 1: first attempt truncated -> retries with doubled maxOutputTokens (2048 -> 4096) and succeeds cleanly.
    let call = 0;
    const seenCaps: number[] = [];
    llm.onRespond = async (input) => {
      call++;
      seenCaps.push(input.maxOutputTokens);
      if (call === 1) return { text: 'Trecho cortado...', truncated: true, usage: { inputTokens: 300, outputTokens: 2048 } };
      return { text: 'Resposta completa após retry.', truncated: false, usage: { inputTokens: 300, outputTokens: 600 } };
    };

    const r1 = await engine.onMessage(
      groupMsg(groupId, { messageId: 'tr_ok', sender: { jid: '5511999991111@s.whatsapp.net' }, text: '@SinoBridge explique tudo' }),
    );
    assert.equal(r1.status, 'replied');
    assert.deepEqual(seenCaps, [2048, 4096]);
    assert.equal(wa.sent.at(-1)?.text, 'Resposta completa após retry.');

    // Case 2: still truncated on final attempt -> appends localized notice so user knows it was cut off.
    llm.onRespond = async () => ({ text: 'Parcial ainda...', truncated: true, usage: { inputTokens: 300, outputTokens: 4096 } });
    const r2 = await engine.onMessage(
      groupMsg(groupId, { messageId: 'tr_warn', sender: { jid: '5511999991111@s.whatsapp.net' }, text: '@SinoBridge resuma tudo' }),
    );
    assert.equal(r2.status, 'replied');
    assert.ok(wa.sent.at(-1)?.text.includes('limite de tamanho'));
    if (r2.status === 'replied') assert.equal(store.getRequest(r2.requestId)?.statusReason, 'truncated');
  });

  it('batches simultaneous DM forwarded texts and audios into one cohesive call while keeping independent requests, chats and group silence separate', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ FORWARD_BATCH_WINDOW_MS: '40' });
    const dm1 = '5511999991111@s.whatsapp.net';
    const dm2 = '5511999992222@s.whatsapp.net';

    wa.audios.set('dm_aud_1', { bytes: new Uint8Array([11, 12]), mimeType: 'audio/ogg' });
    wa.audios.set('dm_aud_2', { bytes: new Uint8Array([13, 14]), mimeType: 'audio/ogg' });
    let trSeq = 0;
    llm.onTranscribe = async () => {
      trSeq++;
      return {
        text: trSeq === 1 ? '运费涨了200美元' : '周五前要确认提单',
        lang: 'zh',
        usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 },
      };
    };

    const dmMsg = (chatId: string, phone: string, id: string, overrides: Partial<InboundMessage>): InboundMessage => ({
      chatId,
      chatType: 'direct',
      messageId: id,
      sender: { jid: chatId, phone },
      senderName: 'Daniel',
      timestamp: clock.now(),
      kind: 'text',
      mentions: [],
      isForwarded: true,
      fromMe: false,
      ...overrides,
    });

    // 1. User forwards 2 texts + 2 audios simultaneously in dm1; another user forwards 1 text in dm2; group gets non-trigger text.
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'b1', { text: '这个柜子海关抽检了' }))).status, 'batched');
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'b2', { kind: 'audio', audio: { seconds: 9, mimeType: 'audio/ogg', mediaRef: 'dm_aud_1' } }))).status, 'batched');
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'b3', { text: '需要补充发票和装箱单' }))).status, 'batched');
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'b4', { kind: 'audio', audio: { seconds: 7, mimeType: 'audio/ogg', mediaRef: 'dm_aud_2' } }))).status, 'batched');
    assert.equal((await engine.onMessage(dmMsg(dm2, '5511999992222', 'other_dm', { text: '单独的私聊消息' }))).status, 'batched');
    assert.equal((await engine.onMessage(groupMsg(groupId, { messageId: 'g_silent', text: '群里普通消息', isForwarded: true }))).status, 'stored_silent');

    // Wait for debounce window to flush dm1 and dm2 independently.
    await new Promise((r) => setTimeout(r, 90));
    await engine.flushBatches();

    assert.equal(llm.transcribeCalls.length, 2, 'each audio in batch must be transcribed exactly once');
    assert.equal(llm.respondCalls.length, 2, '1 batched call for dm1 + 1 isolated call for dm2');

    const dm1Call = llm.respondCalls.find((c) => c.chatId === dm1)!;
    const dm2Call = llm.respondCalls.find((c) => c.chatId === dm2)!;
    assert.equal(dm1Call.intent, 'explain', 'multi-item forward batch uses integrated explain');
    assert.equal(dm1Call.targets.length, 4);
    assert.equal(dm1Call.responseLang, 'pt');
    assert.equal(dm1Call.context.every((m) => m.chatId === dm1), true);
    assert.equal(dm2Call.intent, 'translate', 'single forwarded text uses direct translate');
    assert.equal(dm2Call.targets.length, 1);
    assert.equal(dm2Call.targets[0]?.waId, 'other_dm');
    assert.equal(dm2Call.responseLang, 'pt');
    assert.equal(dm2Call.context.every((m) => m.chatId === dm2), true);
    // Forwarded Chinese bursts must never bump zh on sender's language profile.
    assert.equal(store.getProfile(dm1)?.zh ?? 0, 0);
    // Group remained 100% silent.
    assert.equal(wa.sent.some((s) => s.chatId === groupId), false);

    // 2. A non-forwarded request arriving during an open forward batch flushes the batch first and runs independently (never hijacked).
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'f1', { text: '合同价格改为12万人民币' }))).status, 'batched');
    assert.equal((await engine.onMessage(dmMsg(dm1, '5511999991111', 'f2', { text: '付款条件30%定金' }))).status, 'batched');
    const independent = await engine.onMessage(
      dmMsg(dm1, '5511999991111', 'indep_tr', { isForwarded: false, text: 'Bom dia, tudo certo? t' }),
    );
    assert.equal(independent.status, 'replied');
    const prevBatchCall = llm.respondCalls.at(-2)!;
    const indepCall = llm.respondCalls.at(-1)!;
    assert.equal(prevBatchCall.targets.length, 2, 'forwarded batch must flush as its own request');
    assert.equal(indepCall.intent, 'translate');
    assert.equal(indepCall.instruction, 'Bom dia, tudo certo?');
    assert.equal(indepCall.targets.length, 1, 'independent command must NOT be merged into the forward batch');
    assert.equal(indepCall.targets[0]?.text, 'Bom dia, tudo certo?', 'inline translation target strips trailing `t`');
  });

  it('aborts in-flight group requests upon authorization loss and serializes concurrent requests without drops', async () => {
    const { engine, wa, llm, clock, groupId } = setup();

    // 1. In-flight authorization revocation: authorizer leaves while LLM is generating -> reply MUST NOT be sent.
    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((res) => {
      llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => {
          releaseLlm = r;
        });
        return { text: 'Resposta que não deve ser enviada', usage: { inputTokens: 300, outputTokens: 50 } };
      };
    });

    const inflightReq = engine.onMessage(
      groupMsg(groupId, {
        messageId: 'inflight_1',
        sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
        text: '@SinoBridge explica',
      }),
    );
    await llmStarted;

    wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: '8613800138000@s.whatsapp.net' }]);
    await engine.onParticipantsChanged(groupId, {
      action: 'remove',
      participants: [{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }],
    });
    releaseLlm();

    const outcome = await inflightReq;
    assert.equal(outcome.status, 'denied');
    if (outcome.status === 'denied') assert.equal(outcome.reason, 'group_unauthorized');
    assert.equal(wa.sent.length, 0, 'must not send reply after group lost authorization mid-flight');

    // 2. Concurrent legitimate requests across same chat and another chat: all complete in order with 0 drops.
    wa.groups.set(groupId, [
      { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    ]);
    await engine.onParticipantsChanged(groupId, {
      action: 'add',
      participants: [{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }],
    });

    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    llm.onRespond = async (input) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      order.push(input.instruction);
      active--;
      return { text: `ok:${input.instruction}`, usage: { inputTokens: 200, outputTokens: 20 } };
    };

    const burst = await Promise.all([
      engine.onMessage(groupMsg(groupId, { messageId: 'c1', text: '@SinoBridge q1', timestamp: clock.now() })),
      engine.onMessage(groupMsg(groupId, { messageId: 'c2', text: '@SinoBridge q2', timestamp: clock.now() })),
      engine.onMessage(groupMsg(groupId, { messageId: 'c3', text: '@SinoBridge q3', timestamp: clock.now() })),
      engine.onMessage({
        chatId: '5511999991111@s.whatsapp.net',
        chatType: 'direct',
        messageId: 'd1',
        sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
        timestamp: clock.now(),
        kind: 'text',
        text: 'pergunta dm 1',
        mentions: [],
        isForwarded: false,
        fromMe: false,
      }),
    ]);
    assert.equal(burst.every((r) => r.status === 'replied'), true);
    assert.deepEqual(
      order.filter((x) => x.startsWith('q')),
      ['q1', 'q2', 'q3'],
      'same-chat requests must execute in strict FIFO order',
    );
    assert.ok(maxActive <= 3);
  });

  it('recovers pending audio transcriptions after transient Gemini HTTP 503 with backoff and terminates permanent cache misses', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setup();
    wa.audios.set('ref_503_1', { bytes: new Uint8Array([20, 21]), mimeType: 'audio/ogg' });
    wa.audios.set('ref_503_2', { bytes: new Uint8Array([22, 23]), mimeType: 'audio/ogg' });

    await engine.onMessage(groupMsg(groupId, { messageId: 'a20', kind: 'audio', audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'ref_503_1' } }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'a21', kind: 'audio', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'ref_503_2' } }));

    // Simulate transient Gemini HTTP 503 outage on both audios.
    let outage = true;
    llm.onTranscribe = async () => {
      if (outage) throw new LlmError('Gemini server error (503): Service Unavailable', { retryable: true, possiblyBilled: true });
      return { text: 'Áudio recuperado após 503', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 25 } };
    };

    assert.equal(await engine.drainTranscriptions(), 0);
    // Exactly 1 attempt each (no tight busy-loop exhausting all 3 attempts during the same 503!).
    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcriptStatus, 'pending');
    assert.equal(store.getMessageByWaId(groupId, 'a21')?.transcriptStatus, 'pending');
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.mediaRef, 'ref_503_1');
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcriptAttempts, 1);
    assert.equal(store.getMessageByWaId(groupId, 'a21')?.transcriptAttempts, 1);

    // Draining again before 30s backoff expires does nothing (0 extra calls).
    clock.advance(10_000);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(llm.transcribeCalls.length, 2);

    // Advance past 30s backoff and end outage -> both audios recover automatically!
    clock.advance(25_000);
    outage = false;
    assert.equal(await engine.drainTranscriptions(), 2);
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcriptStatus, 'done');
    assert.equal(store.getMessageByWaId(groupId, 'a21')?.transcriptStatus, 'done');
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcript, 'Áudio recuperado após 503');
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.mediaRef, null);
    assert.equal(store.getMessageByWaId(groupId, 'a21')?.mediaRef, null);
    assert.ok(sink.entries().some((e) => e['event'] === 'transcribe.done' && e['recovered'] === true));

    // Unrecoverable missing metadata terminates cleanly instead of staying pending forever.
    await engine.onMessage(groupMsg(groupId, { messageId: 'a_lost', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'missing_meta' } }));
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(store.getMessageByWaId(groupId, 'a_lost')?.transcriptStatus, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'a_lost')?.mediaRef, null);
  });

  it('stops after two delayed retries for the same audio and drops its media reference', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup();
    wa.audios.set('retry', { bytes: new Uint8Array([42]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => { throw new LlmError('outage', { retryable: true }); };
    await engine.onMessage(groupMsg(groupId, {
      messageId: 'retry', kind: 'audio', audio: { seconds: 600, mimeType: 'audio/ogg', mediaRef: 'retry' },
    }));
    await engine.drainTranscriptions();
    for (const delay of [30_000, 90_000]) {
      const count = llm.transcribeCalls.length;
      clock.advance(delay - 1);
      await engine.drainTranscriptions();
      assert.equal(llm.transcribeCalls.length, count);
      clock.advance(1);
      await engine.drainTranscriptions();
      assert.equal(llm.transcribeCalls.length, count + 1);
    }
    const audio = store.getMessageByWaId(groupId, 'retry')!;
    assert.equal(audio.transcriptStatus, 'failed');
    assert.equal(audio.mediaRef, null);
    assert.equal(store.claimTranscript(audio.id), null);
    assert.deepEqual(llm.transcribeCalls.map(c => c.maxOutputTokens), [8192, 8192, 8192]);
  });

  it('prevents transcription queue loops on invalidated groups, budget config errors, and inactive chats while processing other active chats', async () => {
    // 1. Invalidated active group (evaluated_at = NULL) is never claimed; another active group is processed cleanly.
    const { engine, wa, llm, store, groupId } = setup();
    const otherGroup = '1203630200@g.us';
    wa.groups.set(otherGroup, [
      { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
    ]);
    wa.audios.set('inv_ref_1', { bytes: new Uint8Array([1, 2]), mimeType: 'audio/ogg' });
    wa.audios.set('ok_ref_2', { bytes: new Uint8Array([3, 4]), mimeType: 'audio/ogg' });

    await engine.onMessage(groupMsg(groupId, { messageId: 'inv_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'inv_ref_1' } }));
    await engine.onMessage(groupMsg(otherGroup, { messageId: 'ok_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'ok_ref_2' } }));

    // Invalidate only groupId (simulating mid-reconnect or remove before re-eval).
    store.invalidateActiveGroups(groupId);
    assert.equal(await engine.drainTranscriptions(), 1);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(store.getMessageByWaId(groupId, 'inv_a1')?.transcriptStatus, 'pending');
    assert.equal(store.getMessageByWaId(otherGroup, 'ok_a2')?.transcriptStatus, 'done');

    // Draining again with only the invalidated group pending must NOT claim or loop.
    const downloadsBefore = wa.downloadCalls;
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(wa.downloadCalls, downloadsBefore);

    // 2. Custom inactive chat predicate (even while SQL still says active + evaluated) must never loop and still processes other active chats.
    const other2 = setup();
    const gA = other2.groupId;
    const gB = '1203630201@g.us';
    other2.wa.groups.set(gB, [
      { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
    ]);
    other2.wa.audios.set('pred_a', { bytes: new Uint8Array([9, 10]), mimeType: 'audio/ogg' });
    other2.wa.audios.set('pred_b', { bytes: new Uint8Array([11, 12]), mimeType: 'audio/ogg' });
    await other2.engine.onMessage(groupMsg(gA, { messageId: 'pred_m1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'pred_a' } }));
    await other2.engine.onMessage(groupMsg(gB, { messageId: 'pred_m2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'pred_b' } }));
    let checksForA = 0;
    const customTr = new Transcriber({
      store: other2.store,
      wa: other2.wa,
      llm: other2.llm,
      budget: other2.budget,
      config: other2.config,
      clock: other2.clock,
      log: other2.sink.logger,
      isPaused: () => false,
      isChatActive: async (chatId) => {
        if (chatId === gA) {
          checksForA++;
          return false;
        }
        return true;
      },
      onCompleted: async () => {},
    });
    assert.equal(await customTr.drainQueue(), 1);
    assert.equal(checksForA, 1, 'cursor must skip unprogressable chat after single check without looping');
    assert.equal(other2.store.getMessageByWaId(gA, 'pred_m1')?.transcriptStatus, 'pending');
    assert.equal(other2.store.getMessageByWaId(gB, 'pred_m2')?.transcriptStatus, 'done');

    // 3. Unpriced transcribe model (budget_config_error) must stop drainQueue immediately without looping.
    const bad = setup({}, new BudgetLedger(':memory:', { pricing: {} }));
    bad.wa.audios.set('bad_ref_1', { bytes: new Uint8Array([5, 6]), mimeType: 'audio/ogg' });
    bad.wa.audios.set('bad_ref_2', { bytes: new Uint8Array([7, 8]), mimeType: 'audio/ogg' });
    await bad.engine.onMessage(groupMsg(bad.groupId, { messageId: 'bad_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'bad_ref_1' } }));
    await bad.engine.onMessage(groupMsg(bad.groupId, { messageId: 'bad_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'bad_ref_2' } }));

    assert.equal(await bad.engine.drainTranscriptions(), 0);
    const configErrors = bad.sink.entries().filter((e) => e['event'] === 'transcribe.budget_config_error');
    assert.equal(configErrors.length, 1, 'drainQueue must abort on first budget_config_error instead of looping');
    assert.equal(bad.store.getMessageByWaId(bad.groupId, 'bad_a1')?.transcriptStatus, 'pending');
  });

  it('enforces centralized authorization across expandQuery, respond retries, budget/error notices, disconnects, and send failures', async () => {
    // 1. Revocation before expandQuery stops before calling expandQuery or respond.
    const s1 = setup({ HISTORY_WINDOW_MESSAGES: '1' });
    for (let i = 0; i < 4; i++) {
      await s1.engine.onMessage(groupMsg(s1.groupId, { messageId: `h_${i}`, text: `Histórico ${i}`, timestamp: s1.clock.now() + i * 1000 }));
    }
    // Revoke authorization inside expandQuery before respond runs -> respond must NOT be called.
    s1.llm.onExpand = async () => {
      s1.wa.groups.set(s1.groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: '8613800138000@s.whatsapp.net' }]);
      await s1.engine.onParticipantsChanged(s1.groupId, {
        action: 'remove',
        participants: [{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }],
      });
      return { terms: ['Histórico'], usage: { inputTokens: 50, outputTokens: 10 } };
    };
    const rExp = await s1.engine.onMessage(
      groupMsg(s1.groupId, { messageId: 'ask_exp', text: '@SinoBridge o que falaram?', mentions: ['999000111@lid'], timestamp: s1.clock.now() + 5000 }),
    );
    assert.equal(rExp.status, 'denied');
    assert.equal(s1.llm.expandCalls.length, 1);
    assert.equal(s1.llm.respondCalls.length, 0, 'respond must not run after revocation during expandQuery');
    assert.equal(s1.wa.sent.length, 0);

    // 2. Revocation during respond attempt 1 (truncation retry AND retryable error retry) must block attempt 2 & errorReply.
    const s2 = setup();
    s2.llm.onRespond = async () => {
      s2.wa.groups.set(s2.groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: '8613800138000@s.whatsapp.net' }]);
      await s2.engine.onParticipantsChanged(s2.groupId, {
        action: 'remove',
        participants: [{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }],
      });
      return { text: 'Cortado...', truncated: true, usage: { inputTokens: 100, outputTokens: 1024 } };
    };
    const rTrunc = await s2.engine.onMessage(groupMsg(s2.groupId, { messageId: 'ask_trunc', text: '@SinoBridge resume', mentions: ['999000111@lid'] }));
    assert.equal(rTrunc.status, 'denied');
    assert.equal(s2.llm.respondCalls.length, 1, 'truncation retry must not run after revocation');
    assert.equal(s2.wa.sent.length, 0);

    // Re-authorize and test retryable LLM error + disconnect during attempt 1 -> no attempt 2 and no errorReply.
    s2.wa.groups.set(s2.groupId, [
      { jid: '5511900000000@s.whatsapp.net' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      { jid: '8613800138000@s.whatsapp.net' },
    ]);
    await s2.engine.onParticipantsChanged(s2.groupId, {
      action: 'add',
      participants: [{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }],
    });
    s2.llm.onRespond = async () => {
      s2.wa.connected = false;
      s2.engine.onDisconnect();
      throw new LlmError('transient 503', { retryable: true, possiblyBilled: false });
    };
    const rErr = await s2.engine.onMessage(groupMsg(s2.groupId, { messageId: 'ask_err', text: '@SinoBridge tenta', mentions: ['999000111@lid'] }));
    assert.equal(rErr.status, 'denied');
    if (rErr.status === 'denied') assert.equal(rErr.reason, 'disconnected');
    assert.equal(s2.llm.respondCalls.length, 2, 'only attempt 1 of second request should run (no retry while disconnected)');
    assert.equal(s2.wa.sent.length, 0, 'errorReply must not be sent while disconnected');

    // 3. Budget notice must not burn its kv flag if sending fails or authorization/connection is lost.
    const s3 = setup({ MONTHLY_BUDGET_USD: '10' });
    // Exhaust monthly budget first via direct reservation.
    const rCap = s3.budget.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, estimate: { inputTokens: 100_000, outputTokens: 0 }, now: s3.clock.now() });
    assert.equal(rCap.ok, true);
    if (rCap.ok) s3.budget.settle(rCap.id, GEMINI_MODEL, { inputTokens: 20_000_000, outputTokens: 0 }, s3.clock.now());
    // First attempt fails to send notice (e.g. socket hiccup) -> 0 notices sent and kv flag NOT burned.
    s3.wa.sendError = new Error('transient_send_error');
    const rNoticeFail = await s3.engine.onMessage(
      groupMsg(s3.groupId, { messageId: 'cap_q0', text: '@SinoBridge explica', mentions: ['999000111@lid'] }),
    );
    assert.equal(rNoticeFail.status, 'denied');
    assert.equal(s3.wa.sent.length, 0);
    // Once transport recovers, the budget notice IS delivered once (and not repeated afterward).
    s3.wa.sendError = null;
    const rNotice = await s3.engine.onMessage(
      groupMsg(s3.groupId, { messageId: 'cap_q1', text: '@SinoBridge explica de novo', mentions: ['999000111@lid'] }),
    );
    assert.equal(rNotice.status, 'denied');
    assert.equal(s3.wa.sent.length, 1);
    const rNoticeDup = await s3.engine.onMessage(
      groupMsg(s3.groupId, { messageId: 'cap_q2', text: '@SinoBridge terceira vez', mentions: ['999000111@lid'] }),
    );
    assert.equal(rNoticeDup.status, 'denied');
    assert.equal(s3.wa.sent.length, 1);

    // 4. Transport sendMessage error after LLM succeeds must NOT trigger an LLM retry or double-count cost.
    const s4 = setup();
    s4.wa.sendError = new Error('socket closed mid-send');
    const rSendFail = await s4.engine.onMessage(
      groupMsg(s4.groupId, { messageId: 'send_fail_1', text: '@SinoBridge explica', mentions: ['999000111@lid'] }),
    );
    assert.equal(rSendFail.status, 'failed');
    if (rSendFail.status === 'failed') {
      assert.equal(rSendFail.reason, 'send_failed');
      const row = s4.store.getRequest(rSendFail.requestId)!;
      assert.equal(row.status, 'failed');
      assert.equal(row.statusReason, 'send_failed');
      assert.ok(row.costMicros > 0);
    }
    assert.equal(s4.llm.respondCalls.length, 1, 'send failure must never trigger an LLM retry');
  });

  it('recovers interrupted reservations, transcripts, pending requests, and invalidates groups immediately on fast restart', async () => {
    const { engine, store, budget, clock, groupId } = setup();
    // Activate group first.
    await engine.onMessage(groupMsg(groupId, { messageId: 'init_1', text: 'oi' }));
    assert.notEqual(store.getChat(groupId)?.evaluatedAt, null);

    // Create 1 processing audio WITH media_ref, 1 processing audio WITHOUT media_ref, 1 pending request, 1 reserved budget entry.
    const aWithRef = store.insertMessage(
      {
        chatId: groupId, waId: 'fast_a1', senderId: 'u1', senderName: 'Wei', timestamp: clock.now(), kind: 'audio',
        text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: 10, mediaRef: 'ref_fast', transcriptStatus: 'pending',
      },
      clock.now(),
    );
    store.claimTranscript(aWithRef.id);

    const aNoRef = store.insertMessage(
      {
        chatId: groupId, waId: 'fast_a2', senderId: 'u1', senderName: 'Wei', timestamp: clock.now(), kind: 'audio',
        text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: 10, mediaRef: null, transcriptStatus: 'processing',
      },
      clock.now(),
    );

    const req = store.insertRequest(
      { chatId: groupId, triggerMessageId: aWithRef.id, requesterId: 'u1', intent: 'ask', instruction: 'hi', targetKind: 'none' },
      clock.now(),
    );
    budget.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, estimate: { inputTokens: 1000, outputTokens: 100 }, now: clock.now() });

    // Restart just 1 second later (well below any 10-minute TTL): EVERYTHING orphaned must recover immediately!
    clock.advance(1_000);
    const rec = engine.recover();
    assert.equal(rec.staleReservationsSettled, 1);
    assert.equal(rec.staleTranscriptsRequeued, 2);
    assert.equal(rec.staleRequestsExpired, 1);
    assert.equal(store.getMessage(aWithRef.id)?.transcriptStatus, 'pending');
    assert.equal(store.getMessage(aNoRef.id)?.transcriptStatus, 'failed');
    assert.equal(store.getRequest(req.id)?.status, 'expired');
    assert.equal(store.getRequest(req.id)?.statusReason, 'interrupted_on_restart');
    assert.equal(budget.snapshot(clock.now()).activeReservations, 0);
    assert.equal(store.getChat(groupId)?.evaluatedAt, null, 'active group must require fresh verification after restart');
  });

  it('handles beginShutdown, pending batch flushes, and in-flight work cleanly without unhandled rejections', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ FORWARD_BATCH_WINDOW_MS: '50' });
    const dm = '5511999991111@s.whatsapp.net';

    // Queue a forwarded DM batch AND an in-flight transcription, then trigger shutdown.
    wa.audios.set('shut_aud_1', { bytes: new Uint8Array([1, 2]), mimeType: 'audio/ogg' });
    wa.audios.set('shut_aud_2', { bytes: new Uint8Array([3, 4]), mimeType: 'audio/ogg' });
    await engine.onMessage(groupMsg(groupId, { messageId: 'sh_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'shut_aud_1' } }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'sh_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'shut_aud_2' } }));

    let releaseFirstAudio!: () => void;
    const firstAudioStarted = new Promise<void>((res) => {
      llm.onTranscribe = async () => {
        res();
        await new Promise<void>((r) => {
          releaseFirstAudio = r;
        });
        return { text: 'Áudio 1 concluído antes do encerramento', lang: 'pt', usage: { inputTokens: 200, audioInputTokens: 150, outputTokens: 20 } };
      };
    });

    const drainPromise = engine.drainTranscriptions();
    await firstAudioStarted;

    // Buffer a forwarded DM message before shutdown starts.
    const batched = await engine.onMessage({
      chatId: dm,
      chatType: 'direct',
      messageId: 'sh_dm_1',
      sender: { jid: dm, phone: '5511999991111' },
      timestamp: clock.now(),
      kind: 'text',
      text: '这个明天确认',
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    assert.equal(batched.status, 'batched');

    // Begin shutdown: new messages are rejected immediately; drain stops after current audio; buffered batch still flushes!
    engine.beginShutdown();
    const rejectedNew = await engine.onMessage(groupMsg(groupId, { messageId: 'sh_new', text: '@SinoBridge oi', mentions: ['999000111@lid'] }));
    assert.equal(rejectedNew.status, 'ignored');
    if (rejectedNew.status === 'ignored') assert.equal(rejectedNew.reason, 'shutting_down');

    const flushPromise = engine.flushBatches();
    releaseFirstAudio();
    const [drainedCount, flushedOutcomes] = await Promise.all([drainPromise, flushPromise]);

    assert.equal(drainedCount, 1, 'drainQueue must finish in-flight audio 1 and NOT claim audio 2 after beginShutdown');
    assert.equal(store.getMessageByWaId(groupId, 'sh_a1')?.transcriptStatus, 'done');
    assert.equal(store.getMessageByWaId(groupId, 'sh_a2')?.transcriptStatus, 'pending');
    assert.equal(flushedOutcomes.length, 1);
    assert.equal(flushedOutcomes[0]?.status, 'replied');
    assert.ok(wa.sent.some((m) => m.chatId === dm));

    // Also verify a failing batch flush triggered ahead of a non-forwarded DM never leaks unhandled rejections.
    const sFail = setup({ FORWARD_BATCH_WINDOW_MS: '50' });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let firstCall = true;
      sFail.llm.onRespond = async (input) => {
        if (firstCall) {
          firstCall = false;
          throw new Error('boom_during_batch_flush');
        }
        return { text: `ok:${input.instruction}`, usage: { inputTokens: 100, outputTokens: 20 } };
      };
      const bRes = await sFail.engine.onMessage({
        chatId: dm,
        chatType: 'direct',
        messageId: 'uf_1',
        sender: { jid: dm, phone: '5511999991111' },
        timestamp: sFail.clock.now(),
        kind: 'text',
        text: '测试消息',
        mentions: [],
        isForwarded: true,
        fromMe: false,
      });
      assert.equal(bRes.status, 'batched');
      const indep = await sFail.engine.onMessage({
        chatId: dm,
        chatType: 'direct',
        messageId: 'uf_2',
        sender: { jid: dm, phone: '5511999991111' },
        timestamp: sFail.clock.now(),
        kind: 'text',
        text: 'Tudo bem? t',
        mentions: [],
        isForwarded: false,
        fromMe: false,
      });
      assert.equal(indep.status, 'replied');
      await sFail.engine.flushBatches();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, 'failed batch flush must never emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('prioritizes opposite language on group translate/lone-mention, passes natural directives to Gemini, and respects ICEstente identity', async () => {
    const { engine, wa, llm, clock, groupId } = setup({ BOT_NAME: 'ICEstente', DM_DEFAULT_LANG: 'zh' });
    wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };

    const daniel = { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' };
    const ice = { jid: '5511999992222@s.whatsapp.net', phone: '5511999992222' };

    // Build predominant language profiles: Daniel = pt, ICE = zh.
    for (let i = 0; i < 4; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `dp_${i}`, sender: daniel, senderName: 'Daniel', text: `Mensagem em português número ${i}`, timestamp: clock.now() + i * 1000 }));
      await engine.onMessage(groupMsg(groupId, { messageId: `ip_${i}`, sender: ice, senderName: 'ICE', text: `第${i}条中文消息，确认一下`, timestamp: clock.now() + 10_000 + i * 1000 }));
    }

    // 1. Daniel quotes a Portuguese message and calls `@ICEstente t` -> default responseLang is zh (opposite)!
    const ptMsg = 'O despachante confirmou que o contêiner foi liberado no Canal Verde.';
    await engine.onMessage(groupMsg(groupId, { messageId: 'pt_target', sender: daniel, senderName: 'Daniel', text: ptMsg, timestamp: clock.now() + 20_000 }));
    const rPtToZh = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_pt_to_zh',
        sender: daniel,
        senderName: 'Daniel',
        text: '@ICEstente t',
        quoted: { messageId: 'pt_target' },
        timestamp: clock.now() + 21_000,
      }),
    );
    assert.equal(rPtToZh.status, 'replied');
    if (rPtToZh.status === 'replied') assert.equal(rPtToZh.responseLang, 'zh');

    // 2. ICE quotes a Chinese message and calls bare @ICEstente -> default responseLang is pt (opposite)!
    await engine.onMessage(groupMsg(groupId, { messageId: 'zh_target', sender: ice, senderName: 'ICE', text: '这批货明天上午装柜，需要确认提单', timestamp: clock.now() + 22_000 }));
    const rZhToPt = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_zh_to_pt',
        sender: ice,
        senderName: 'ICE',
        text: '@ICEstente',
        quoted: { messageId: 'zh_target' },
        timestamp: clock.now() + 23_000,
      }),
    );
    assert.equal(rZhToPt.status, 'replied');
    if (rZhToPt.status === 'replied') assert.equal(rZhToPt.responseLang, 'pt');

    // 3. Inline `明天下午三点开会 @ICEstente t` strips suffix so target is pure zh -> replies in pt!
    const rInline = await engine.onMessage(
      groupMsg(groupId, { messageId: 'inline_tr', sender: daniel, senderName: 'Daniel', text: '明天下午三点开会 @ICEstente t', timestamp: clock.now() + 24_000 }),
    );
    assert.equal(rInline.status, 'replied');
    if (rInline.status === 'replied') assert.equal(rInline.responseLang, 'pt');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.text, '明天下午三点开会');

    // 4. Natural-language instruction ("@ICEstente traduza pro ICE") is passed cleanly to Gemini with quoted target.
    const rNatural = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'nat_ice',
        sender: daniel,
        senderName: 'Daniel',
        text: '@ICEstente traduza pro ICE',
        quoted: { messageId: 'pt_target' },
        timestamp: clock.now() + 25_000,
      }),
    );
    assert.equal(rNatural.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.instruction, 'traduza pro ICE');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'pt_target');

    // 5. Visible name ICEstente appears in `@ICEstente help` intro reply.
    const rHelp = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ice_help',
        sender: daniel,
        senderName: 'Daniel',
        text: '@ICEstente help',
        timestamp: clock.now() + 30_000,
      }),
    );
    assert.equal(rHelp.status, 'help_replied');
    assert.ok(wa.sent.at(-1)?.text.includes('ICEstente'));
  });

  it('grounds the requester in their WhatsApp identity when group messages address or refer to ICE without a mention', async () => {
    const { engine, llm, wa, groupId } = setup({ DM_DEFAULT_LANG: 'zh' });
    const ice = { jid: '7100@lid', phone: '5511999992222' };
    const earlierGroup = 'earlier@g.us';
    wa.groups.set(earlierGroup, [ice]);
    await engine.onMessage(groupMsg(earlierGroup, { sender: ice, senderName: 'ICE', text: '我收到了发票。' }));

    const toIce = 'ICE, você consegue confirmar a fatura até sexta?';
    const aboutIce = 'Ana, avise o ICE que a fatura chegou.';
    await engine.onMessage(groupMsg(groupId, { messageId: 'to_ice', text: toIce }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'about_ice', text: aboutIce, isForwarded: true }));
    assert.equal(llm.respondCalls.length, 0);

    // The request has only a LID. The same participant previously supplied a display name.
    await engine.onMessage(groupMsg(groupId, {
      sender: { jid: ice.jid }, senderName: undefined, text: '@SinoBridge', quoted: { messageId: 'to_ice' },
    }));
    const [first] = llm.respondCalls;
    assert.equal(first?.requesterName, 'ICE');
    assert.equal(first.targets[0]?.text, toIce);
    assert.equal(first.targets[0]?.senderName, 'Wei');
    assert.ok(first.context.every((m) => m.chatId === groupId));

    // Another authorized participant requests the forwarded text, with no known name.
    await engine.onMessage(groupMsg(groupId, {
      sender: { jid: '5511999991111@s.whatsapp.net' }, senderName: undefined, text: '@SinoBridge', quoted: { messageId: 'about_ice' },
    }));
    const second = llm.respondCalls[1]!;
    assert.equal(second.requesterName, null);
    assert.equal(second.targets[0]?.text, aboutIce);
    assert.equal(second.targets[0]!.isForwarded, true);
    assert.equal(llm.respondCalls.length, 2);
    assert.equal(llm.expandCalls.length, 0);
  });

  it('passes recent context, forwards, audio transcripts, and prior bot reply sources to Gemini on unquoted natural doubt expressions without extra AI calls', async () => {
    const { engine, wa, llm, clock, groupId } = setup({
      BOT_NAME: 'ICEstente',
      DM_DEFAULT_LANG: 'zh',
      HISTORY_WINDOW_MESSAGES: '3',
    });
    wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
    wa.audios.set('doubt_aud', { bytes: new Uint8Array([7, 8, 9]), mimeType: 'audio/ogg' });
    const transcript = 'ICE, você precisa enviar a LI antes do embarque no Canal Amarelo.';
    llm.onTranscribe = async () => ({
      text: transcript,
      lang: 'pt',
      usage: { inputTokens: 200, audioInputTokens: 150, outputTokens: 25 },
    });

    const dm = '5511999992222@s.whatsapp.net';
    const dmSender = { jid: dm, phone: '5511999992222' };

    // 1. DM: ICE forwards an audio -> ICEstente explains it in zh.
    const rFwd = await engine.onMessage({
      chatId: dm,
      chatType: 'direct',
      messageId: 'dm_aud_orig',
      sender: dmSender,
      senderName: 'ICE',
      timestamp: clock.now(),
      kind: 'audio',
      audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'doubt_aud' },
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    assert.equal(rFwd.status, 'replied');
    const forwarded = llm.respondCalls.at(-1)!;
    assert.equal(forwarded.requesterName, 'ICE');
    assert.equal(forwarded.targets[0]?.transcript, transcript);
    assert.equal(forwarded.targets[0]!.isForwarded, true);
    const callsAfterFirst = llm.respondCalls.length;

    // 2. ICE expresses natural confusion WITHOUT quoting or using any command ("没听懂，能再说简单点吗？").
    const rDoubtDm = await engine.onMessage({
      chatId: dm,
      chatType: 'direct',
      messageId: 'dm_doubt_1',
      sender: dmSender,
      timestamp: clock.now() + 5_000,
      kind: 'text',
      text: '没听懂，能再说简单点吗？',
      mentions: [],
      isForwarded: false,
      fromMe: false,
    });
    assert.equal(rDoubtDm.status, 'replied');
    if (rDoubtDm.status === 'replied') assert.equal(rDoubtDm.responseLang, 'zh');
    assert.equal(llm.respondCalls.length, callsAfterFirst + 1, 'must resolve in a single Gemini respond call');
    const dmDoubtCall = llm.respondCalls.at(-1)!;
    assert.equal(dmDoubtCall.requesterName, 'ICE', 'the earlier forward identifies the same WhatsApp sender');
    assert.equal(dmDoubtCall.instruction, '没听懂，能再说简单点吗？');
    assert.ok(dmDoubtCall.context.some((m) => m.waId === 'dm_aud_orig' && Boolean(m.transcript)), 'forwarded audio transcript must be in context');
    assert.ok(dmDoubtCall.context.some((m) => m.isBot), 'previous bot explanation must be in context for simpler reformulation');

    // 3. Group: bot explains an older message (outside recent window of 3), then user says "@ICEstente não entendi" WITHOUT quoting the bot!
    await engine.onMessage(groupMsg(groupId, { messageId: 'old_term', text: '需要电放提单和原产地证', timestamp: clock.now() }));
    for (let i = 0; i < 4; i++) {
      clock.advance(1_000);
      await engine.onMessage(groupMsg(groupId, { messageId: `pad_${i}`, text: `conversa paralela ${i}`, timestamp: clock.now() }));
    }
    clock.advance(5_000);
    const rExplainOld = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'ask_old',
        sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
        senderName: 'Daniel',
        text: '@ICEstente',
        quoted: { messageId: 'old_term' },
        timestamp: clock.now(),
      }),
    );
    assert.equal(rExplainOld.status, 'replied');

    clock.advance(5_000);
    const rDoubtGroup = await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'grp_doubt',
        sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
        senderName: 'Daniel',
        text: '@ICEstente não entendi',
        timestamp: clock.now(),
      }),
    );
    assert.equal(rDoubtGroup.status, 'replied');
    if (rDoubtGroup.status === 'replied') assert.equal(rDoubtGroup.responseLang, 'pt');
    assert.equal(llm.expandCalls.length, 0, 'immediate unquoted follow-up doubt must NOT trigger an extra expandQuery call');
    const grpDoubtCall = llm.respondCalls.at(-1)!;
    assert.ok(grpDoubtCall.context.some((m) => m.waId === 'old_term'), 'original source from immediately preceding bot reply must be carried into context');
    assert.ok(grpDoubtCall.context.some((m) => m.isBot), 'immediately preceding bot explanation must be in context');
  });

  it('handles DM instructions in any language, suppresses redundant lone mentions during processing, expands context on post-reply mention, and avoids unnecessary expandQuery calls', async () => {
    const { engine, wa, llm, clock, groupId } = setup({
      BOT_NAME: 'ICEstente',
      DM_DEFAULT_LANG: 'zh',
      FORWARD_BATCH_WINDOW_MS: '60',
      HISTORY_WINDOW_MESSAGES: '2',
    });
    wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
    const dm = '5511999991111@s.whatsapp.net';
    const daniel = { jid: dm, phone: '5511999991111' };

    const dmMsg = (id: string, overrides: Partial<InboundMessage>): InboundMessage => ({
      chatId: dm,
      chatType: 'direct',
      messageId: id,
      sender: daniel,
      senderName: 'Daniel',
      timestamp: clock.now(),
      kind: 'text',
      mentions: [],
      isForwarded: false,
      fromMe: false,
      ...overrides,
    });

    // 1. Single forwarded Portuguese text in DM -> direct translate to zh; lone @ICEstente while pending flushes immediately without duplicate reply!
    let releaseFirstRespond!: () => void;
    const firstRespondStarted = new Promise<void>((res) => {
      llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => {
          releaseFirstRespond = r;
        });
        return { text: '集装箱已在绿色通道放行。', usage: { inputTokens: 200, outputTokens: 25 } };
      };
    });

    assert.equal((await engine.onMessage(dmMsg('fwd_single_pt', { isForwarded: true, text: 'O contêiner foi liberado no Canal Verde.' }))).status, 'batched');
    // Lone @ICEstente while batch is pending -> flushes batch immediately and is suppressed.
    const duringPending = await engine.onMessage(dmMsg('mention_pending', { text: '@ICEstente', mentions: ['999000111@lid'] }));
    assert.equal(duringPending.status, 'ignored');
    if (duringPending.status === 'ignored') assert.equal(duringPending.reason, 'mention_while_processing');

    await firstRespondStarted;
    // Another lone @ICEstente while request is in-flight -> also suppressed!
    const duringInFlight = await engine.onMessage(dmMsg('mention_inflight', { text: '@ICEstente', mentions: ['999000111@lid'] }));
    assert.equal(duringInFlight.status, 'ignored');
    if (duringInFlight.status === 'ignored') assert.equal(duringInFlight.reason, 'mention_while_processing');

    releaseFirstRespond();
    await engine.flushBatches();

    assert.equal(llm.respondCalls.length, 1, 'redundant lone mentions during batch/in-flight must not generate extra replies');
    assert.equal(llm.respondCalls[0]?.intent, 'translate');
    assert.equal(llm.respondCalls[0]?.responseLang, 'zh');
    assert.equal(llm.respondCalls[0]?.targets[0]?.waId, 'fwd_single_pt');

    // 2. Lone @ICEstente AFTER the reply finishes -> processed as broader contextual explanation carrying prior reply + original message!
    llm.onRespond = async () => ({ text: 'Explicação contextual ampliada.', usage: { inputTokens: 250, outputTokens: 40 } });
    clock.advance(5_000);
    const afterReply = await engine.onMessage(dmMsg('mention_after', { text: '@ICEstente', mentions: ['999000111@lid'] }));
    assert.equal(afterReply.status, 'replied');
    assert.equal(llm.respondCalls.length, 2);
    const expandCtxCall = llm.respondCalls[1]!;
    assert.equal(expandCtxCall.intent, 'explain');
    assert.equal(expandCtxCall.targets[0]?.waId, 'fwd_single_pt');
    assert.ok(expandCtxCall.context.some((m) => m.isBot), 'post-reply lone mention carries previous bot reply for broader explanation');

    // 3. Explicit Portuguese instruction in DM when DM_DEFAULT_LANG=zh -> kept as ask with full instruction, replies in pt (never hijacked as explain target=self).
    clock.advance(5_000);
    const ptInstruction = await engine.onMessage(dmMsg('dm_pt_ins', { text: 'Explique em português o que significa Canal Verde.' }));
    assert.equal(ptInstruction.status, 'replied');
    if (ptInstruction.status === 'replied') assert.equal(ptInstruction.responseLang, 'pt');
    const ptInsCall = llm.respondCalls.at(-1)!;
    assert.equal(ptInsCall.intent, 'ask');
    assert.equal(ptInsCall.instruction, 'Explique em português o que significa Canal Verde.');
    assert.equal(ptInsCall.targets.length, 0);
    // Even with > HISTORY_WINDOW_MESSAGES (2) in DM, 0 expandQuery calls were made!
    assert.equal(llm.expandCalls.length, 0);

    // 4. In a group with > HISTORY_WINDOW_MESSAGES (2), simple requests (lone mention, quoted instruction, reply to bot) skip expandQuery; open history question runs it.
    for (let i = 0; i < 4; i++) {
      clock.advance(1_000);
      await engine.onMessage(groupMsg(groupId, { messageId: `lat_${i}`, text: `Mensagem histórica ${i}`, timestamp: clock.now() }));
    }
    clock.advance(1_000);
    await engine.onMessage(groupMsg(groupId, { messageId: 'lat_lone', sender: daniel, text: '@ICEstente', mentions: ['999000111@lid'], timestamp: clock.now() }));
    clock.advance(1_000);
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'lat_quoted',
        sender: daniel,
        text: '@ICEstente traduza pro ICE',
        quoted: { messageId: 'lat_0' },
        mentions: ['999000111@lid'],
        timestamp: clock.now(),
      }),
    );
    const lastBotWaId = wa.sent.at(-1)!.waId;
    clock.advance(1_000);
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'lat_cont',
        sender: daniel,
        text: 'pode resumir mais?',
        quoted: { messageId: lastBotWaId, sender: { jid: '999000111@lid' } },
        timestamp: clock.now(),
      }),
    );
    assert.equal(llm.expandCalls.length, 0, 'lone mention, quoted instruction and continue must NOT call expandQuery');

    // Genuine open group history question after conversation moves on -> DOES call expandQuery once.
    clock.advance(10 * 60_000);
    await engine.onMessage(
      groupMsg(groupId, {
        messageId: 'lat_open_q',
        sender: daniel,
        text: '@ICEstente qual foi o valor do frete combinado?',
        mentions: ['999000111@lid'],
        timestamp: clock.now(),
      }),
    );
    assert.equal(llm.expandCalls.length, 1, 'open group history question beyond recent window still uses cross-language expandQuery');
  });
});

describe('Phase 4 contextual memory', () => {
  const ice = '5511999992222@s.whatsapp.net';
  const dm = (id: string, text: string, more: Partial<InboundMessage> = {}) => groupMsg(ice, {
    chatType: 'direct', sender: { jid: ice }, senderName: 'ICE', messageId: id, text, ...more,
  });

  it('uses a private ICE voice query for group search and memory without promoting forwarded audio', async () => {
    const { engine, groupId, wa, store, llm } = setup({ ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '2' });
    const other = 'other@g.us';
    wa.groups.set(groupId, [{ jid: ice }]);
    wa.groups.set(other, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'direct', senderName: 'Deborah', text: 'Confirmo a saída na sexta.' }));
    await engine.onMessage(groupMsg(groupId, { text: 'Recebido.' }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'update', text: 'Correção, segunda-feira.' }));
    const source = store.getMessageByWaId(groupId, 'direct')!;
    await engine.onMessage(groupMsg(other, { chatName: 'Maré', messageId: 'alias', text: 'A entrega será amanhã.' }));
    const alias = store.getMessageByWaId(other, 'alias')!;
    llm.onConsolidate = async input => ({
      notes: input.scope === 'group' ? [{ text: 'Deborah cuida do embarque.', sources: [alias.id] }] : null,
      usage: { inputTokens: 10, outputTokens: 8 },
    });
    await engine.onMessage(groupMsg(other, { chatName: 'Maré', text: '@SinoBridge resumo' }));
    await engine.memory.idle();

    assert.deepEqual(store.memory(other)?.notes.map(n => n.sources), [[alias.id]]);

    const voice = (id: string, byte: number, isForwarded = false) => {
      wa.audios.set(id, { bytes: Uint8Array.of(byte), mimeType: 'audio/ogg' });
      return dm(id, '', { kind: 'audio', isForwarded, audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: id } });
    };
    llm.onTranscribe = async () => ({ text: '帮我看看 Deborah 说什么', lang: 'zh', usage: { inputTokens: 15, outputTokens: 8 } });
    const answer = await engine.onMessage(voice('question', 1));
    assert.ok(answer.status === 'replied');
    assert.ok(answer.sources.includes(source.id), 'direct author from search');
    assert.ok(answer.sources.includes(alias.id), 'original referenced by the note');
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(prompt.context.some(m => m.waId === 'update'));
    assert.ok(prompt.memory?.some(note => note.includes('Deborah cuida')));
    assert.equal(prompt.targets[0]?.transcript, '帮我看看 Deborah 说什么');
    assert.equal(prompt.instruction, '', 'do not repeat the transcript in the prompt');

    llm.onTranscribe = async () => ({ text: 'O que Deborah disse no grupo Mare?', lang: 'pt', usage: { inputTokens: 16, outputTokens: 8 } });
    await engine.onMessage(voice('named', 2));
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { [other]: 'Maré' });
    await engine.onMessage(voice('forwarded', 2, true));
    assert.ok(llm.respondCalls.at(-1)!.context.every(m => m.chatId === ice));
    await engine.onMessage({ ...voice('cached', 2), quoted: { messageId: 'question', sender: { jid: ice } } });
    const reply = llm.respondCalls.at(-1)!;
    assert.deepEqual(reply.groupNames, { [other]: 'Maré' }, 'only the new voice names the group');
    assert.ok(reply.context.some(m => m.waId === 'cached' && m.transcript?.includes('Mare')));
    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(llm.expandCalls.length, 0);
    await engine.memory.idle();
  });

  it('skips suspended groups on repeated private requests until group activity confirms access again', async () => {
    const { engine, groupId, wa, llm, store, clock } = setup({ ICE_ID: '5511999992222' });
    wa.groups.set(groupId, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { senderName: 'Deborah', text: 'Enviei o contrato.' }));
    const original = wa.getGroupMetadata.bind(wa);
    let checks = 0;
    wa.getGroupMetadata = async id => {
      checks++;
      return original(id);
    };
    wa.groups.set(groupId, null); // Baileys returns null on item-not-found.
    clock.advance(180_000);
    const ask = (id: string) => engine.onMessage(dm(id, 'DEBORAH 说什么', { timestamp: clock.now() }));
    await ask('expired');
    assert.equal(store.getChat(groupId)?.status, 'suspended');
    assert.equal(checks, 1);
    clock.advance(180_000);
    await ask('again');
    assert.equal(checks, 1);
    assert.ok(llm.respondCalls.every(call => call.context.every(m => m.chatId !== groupId)));
    assert.deepEqual(wa.leftGroups, []);

    wa.groups.set(groupId, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { timestamp: clock.now(), text: 'Nova mensagem.' }));
    await ask('restored');
    assert.equal(checks, 2);
    assert.ok(llm.respondCalls.at(-1)!.context.some(m => m.chatId === groupId));
    await engine.memory.idle();
  });

  it('uses a group note to recover a non-lexical original and a newer correction in the private chat', async () => {
    const { engine, groupId, wa, llm, store, clock } = setup({ ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '2' });
    wa.groups.set(groupId, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'old', text: '周五发货。', senderName: 'D.' }));
    const original = store.getMessageByWaId(groupId, 'old')!;
    const note = { text: 'Deborah agendou a saída de Nimbo para sexta.', sources: [original.id] };
    llm.onConsolidate = async input => ({
      notes: input.scope === 'group' ? [note] : null, usage: { inputTokens: 30, outputTokens: 12 },
    });
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    await engine.memory.idle();
    clock.advance(86_400_001);
    await engine.onMessage(groupMsg(groupId, { messageId: 'change', timestamp: clock.now(), text: 'Corrigindo, ficou para segunda.' }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'ack', timestamp: clock.now(), text: 'Ok.' }));
    const answer = await engine.onMessage(dm('question', '帮我看看Deborah说什么', { timestamp: clock.now() }));
    assert.ok(answer.status === 'replied');
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(prompt.memory?.some(line => line.includes(note.text)));
    assert.deepEqual(prompt.context.map(m => m.waId), ['old', 'change', 'ack']);
    assert.deepEqual(new Set(answer.sources), new Set(prompt.context.map(m => m.id)));
    assert.equal(llm.consolidateCalls.length, 1, 'ordinary traffic does not launch group consolidation');
    await engine.memory.idle();
    await engine.onMessage(groupMsg(groupId, { messageId: 'again', text: 'Confirmado agora para terça.', timestamp: clock.now() }));
    await engine.onMessage(dm('implicit', '她改了吗？', { timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.some(m => m.waId === 'again'));
    await engine.memory.idle();
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge Como ficou Nimbo?', timestamp: clock.now() }));
    assert.equal(llm.expandCalls.length, 0, 'a matching note avoids paid expansion');
    assert.ok(llm.respondCalls.at(-1)!.context.some(m => m.waId === 'change'));
    await engine.memory.idle();
  });

  it('labels resolved ICE consistently for replies and consolidation without renaming a homonym or editing history', async () => {
    const { engine, groupId, wa, llm, store } = setup({ ICE_ID: '5511999992222' });
    wa.groups.set(groupId, [{ jid: ice }]);
    const lid = '88777@lid';
    await engine.onMessage(groupMsg(groupId, { messageId: 'mine', sender: { jid: lid }, senderName: 'Daniel', text: 'Daniel, confirme.' }));
    engine.auth.registerIdentities([{ jid: lid, phone: '5511999992222' }]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'other', senderName: 'Daniel', text: 'Viajo amanhã.' }));
    await engine.onMessage(groupMsg(groupId, { sender: { jid: ice }, senderName: 'Daniel', text: '@SinoBridge' }));
    await engine.memory.idle();
    const group = llm.respondCalls.at(-1)!;
    assert.equal(group.requesterName, 'ICE');
    assert.equal(group.chatName, 'Amigos BR-CN');
    assert.equal(group.targets[0]?.senderName, 'Daniel');
    assert.deepEqual(group.context.map(m => m.senderName), ['ICE', 'Daniel']);
    assert.deepEqual(llm.consolidateCalls.at(-1)!.messages.map(m => m.senderName), ['ICE', 'Daniel', 'ICE']);

    const alias = { senderName: 'Daniel', chatName: 'Daniel' };
    await engine.onMessage(dm('query', 'Daniel 在群里说什么', alias));
    await engine.memory.idle();
    const query = llm.respondCalls.at(-1)!;
    assert.equal(query.requesterName, 'ICE');
    assert.equal(query.chatName, 'ICE');
    assert.deepEqual(query.context.filter(m => m.chatId === groupId).map(m => m.senderName), ['ICE', 'Daniel', 'ICE']);
    assert.equal(llm.consolidateCalls.at(-1)!.messages[0]!.senderName, 'ICE');
    await engine.onMessage(dm('forward', 'Daniel, confirme.', { ...alias, isForwarded: true }));
    await engine.memory.idle();
    const forwarded = llm.respondCalls.at(-1)!.targets[0]!;
    assert.equal(forwarded.senderName, 'ICE');
    assert.equal(forwarded.isForwarded, true);
    assert.equal(forwarded.text, 'Daniel, confirme.');
    assert.equal(store.getMessageByWaId(groupId, 'mine')!.senderName, 'Daniel');
    assert.equal(store.getMessageByWaId(ice, 'forward')!.senderName, 'Daniel');
    assert.equal(store.getChat(ice)!.name, 'Daniel');
  });

  it('narrows group scope only for one complete, literal name', async () => {
    const { engine, wa, llm } = setup({ ICE_ID: '5511999992222' });
    const names = { 'one@g.us': 'a', 'two@g.us': 'Maré', 'three@g.us': 'Mare', 'four@g.us': 'C++' };
    for (const [id, name] of Object.entries(names)) {
      wa.groups.set(id, [{ jid: ice }]);
      await engine.onMessage(groupMsg(id, { chatName: name, senderName: 'Daniel', text: 'Deborah confirmou.' }));
    }
    for (const text of ['Daniel 在群里说什么', 'DEBORAH 说什么', 'Daniel em Maré?', 'Daniel em C++ e Mare?']) {
      await engine.onMessage(dm(text, text));
      assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, names, text);
    }
    await engine.onMessage(dm('exact', 'O que Daniel disse no grupo (C++)?'));
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { 'four@g.us': 'C++' });
    await engine.memory.idle();
  });

  it('keeps homonyms attributable to their groups and respects a group named by ICE', async () => {
    const { engine, groupId, wa, llm } = setup({ ICE_ID: '5511999992222' });
    const second = 'second@g.us';
    for (const [id, name] of [[groupId, 'Maré'], [second, 'Lótus']] as const) {
      wa.groups.set(id, [{ jid: ice }]);
      await engine.onMessage(groupMsg(id, { chatName: name, senderName: 'Deborah', text: 'Confirmado em ' + name }));
    }
    await engine.onMessage(dm('both', 'DEBORAH 说什么'));
    const both = llm.respondCalls.at(-1)!;
    assert.deepEqual(both.groupNames, { [groupId]: 'Maré', [second]: 'Lótus' });
    assert.equal(both.requesterName, 'ICE');
    await engine.onMessage(dm('one', 'O que Deborah disse no grupo Lotus?'));
    const one = llm.respondCalls.at(-1)!;
    assert.deepEqual(one.groupNames, { [second]: 'Lótus' });
    assert.ok(one.context.every(m => m.chatId !== groupId && !m.isBot));
    await engine.memory.idle();
  });

  it('preserves the latest correction under pressure and traces a note even if its original is too large', async () => {
    const { engine, wa, llm, groupId, store } = setup({
      ICE_ID: '5511999992222', CONTEXT_TOKEN_BUDGET: '500', HISTORY_WINDOW_MESSAGES: '2',
    });
    wa.groups.set(groupId, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'long', text: 'Entrega dia 15. ' + 'anexo '.repeat(400) }));
    const original = store.getMessageByWaId(groupId, 'long')!;
    const note = { text: 'Deborah enviou o contrato. Entrega dia 15.', sources: [original.id] };
    llm.onConsolidate = async input => ({
      notes: input.scope === 'group' ? [{ text: 'Referência. ' + 'x'.repeat(1820), sources: [original.id] }, note] : null,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    await engine.memory.idle();
    await engine.onMessage(groupMsg(groupId, { messageId: 'revised', text: 'Retificando o comunicado, agora a entrega será dia 18.' }));
    const answer = await engine.onMessage(dm('find', 'DEBORAH 说什么'));
    assert.ok(answer.status === 'replied' && answer.sources.includes(original.id));
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(prompt.memory?.some(line => line.includes(note.text)));
    assert.ok(!prompt.memory?.some(line => line.includes('Referência.')));
    assert.ok(prompt.context.some(m => m.waId === 'revised'));
    assert.ok(!prompt.context.some(m => m.id === original.id));
    await engine.memory.idle();
  });

  it('ranks direct statements ahead of forwards and favors the last day without discarding older sources', async () => {
    const { engine, groupId, wa, config, store, clock } = setup({ ICE_ID: '5511999992222' });
    wa.groups.set(groupId, [{ jid: ice }]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'old', senderName: 'Deborah', text: 'Deborah' }));
    clock.advance(86_400_001);
    const now = clock.now();
    await engine.onMessage(groupMsg(groupId, { messageId: 'recent', senderName: 'Deborah', timestamp: now, text: 'Confirmo o novo prazo da entrega.' }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'copy', senderName: 'Deborah', timestamp: now, text: 'Deborah', isForwarded: true }));
    const hits = store.search([groupId], '"deborah"', 3, {
      audience: config.iceId!, terms: ['deborah'], since: now - 86_400_000,
    });
    assert.deepEqual(hits.map(m => m.waId), ['recent', 'old', 'copy']);
  });

  it('uses an unmentioned group for ICE, isolates public and other private prompts, and revokes earlier answers', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '1' });
    const admin = '5511999991111@s.whatsapp.net';
    const participants = [{ jid: admin }, { jid: ice }];
    wa.groups.set(groupId, participants);
    const source = await engine.onMessage(groupMsg(groupId, { messageId: 'eligible', senderName: 'Deborah', text: 'Contrato Alfa, prazo dia 22.' }));
    assert.equal(source.status, 'stored_silent');
    const id = store.getMessageByWaId(groupId, 'eligible')!.id;
    assert.equal(store.memory(groupId), null);
    await engine.onMessage(groupMsg(groupId, { messageId: 'revision', text: 'Correção, dia 23.' }));
    const other = 'other@g.us';
    wa.groups.set(other, [{ jid: admin }]);
    await engine.onMessage(groupMsg(other, { senderName: 'Deborah', text: 'Contrato secreto Beta.' }));
    llm.onRespond = async () => ({ text: 'Alfa foi confirmado.', usage: { inputTokens: 100, outputTokens: 20 } });
    const first = await engine.onMessage(dm('ask', 'DEBORAH 说什么'));
    assert.ok(first.status === 'replied' && first.sources.includes(id));
    assert.deepEqual(Object.keys(llm.respondCalls.at(-1)!.groupNames!), [groupId]);
    await engine.onMessage(groupMsg(other, { text: '@SinoBridge DEBORAH 说什么' }));
    assert.ok(llm.respondCalls.at(-1)!.context.every(m => m.chatId === other));
    await engine.onMessage(dm('admin', 'DEBORAH 说什么', { chatId: admin, sender: { jid: admin } }));
    assert.ok(llm.respondCalls.at(-1)!.context.every(m => m.chatId === admin));

    llm.onRespond = async () => {
      wa.groups.set(groupId, [{ jid: admin }]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ice }] });
      return { text: 'Blocked in flight', usage: { inputTokens: 10, outputTokens: 4 } };
    };
    const lost = await engine.onMessage(dm('race', 'DEBORAH 说什么'));
    assert.equal(lost.status, 'denied');
    assert.ok(!wa.sent.some(m => m.text === 'Blocked in flight'));
    assert.equal(store.getChat(groupId)?.status, 'active');
    llm.onRespond = async () => ({ text: 'Sem fonte.', usage: { inputTokens: 10, outputTokens: 3 } });
    await engine.onMessage(dm('follow', '继续', { quoted: { messageId: first.responseWaId, text: 'Alfa foi confirmado.', sender: { jid: [...wa.bot.ids][0]! } } }));
    const prompt = llm.respondCalls.at(-1)!;
    assert.equal(prompt.targets.length, 0);
    assert.equal(prompt.quotedFallbackText, null);
    assert.ok(prompt.context.every(m => m.chatId !== groupId && m.waId !== first.responseWaId));
    await engine.onMessage(groupMsg(groupId, { messageId: 'gap', senderName: 'Deborah', text: 'Deborah falou durante a ausência.' }));
    clock.advance(1000);
    wa.groups.set(groupId, participants);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ice }] });
    await engine.onMessage(dm('again', 'DEBORAH 说什么', { timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.some(m => m.id === id));
    assert.ok(llm.respondCalls.at(-1)!.context.some(m => m.waId === 'revision'), 'filter presence before limiting the recent window');
    assert.ok(!llm.respondCalls.at(-1)!.context.some(m => m.waId === 'gap'));
    await engine.flushBatches();
  });

  it('reprocesses late audio without admitting intervening chatter and commits provenance with the cursor', async () => {
    const { engine, llm, wa, store, groupId } = setup();
    const trigger = () => engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    wa.audios.set('late', { bytes: Uint8Array.of(12, 8), mimeType: 'audio/ogg' });
    await engine.onMessage(groupMsg(groupId, { messageId: 'late', kind: 'audio', audio: { mediaRef: 'late', seconds: 5, mimeType: 'audio/ogg' } }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'fact', text: 'Decisão inicial.' }));
    const fact = store.getMessageByWaId(groupId, 'fact')!;
    const late = store.getMessageByWaId(groupId, 'late')!;
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    llm.onConsolidate = async () => {
      started.resolve();
      await release.promise;
      return { notes: [{ text: 'Decisão inicial.', sources: [fact.id] }], usage: { inputTokens: 30, outputTokens: 10 } };
    };
    assert.equal((await trigger()).status, 'replied');
    await started.promise;
    await engine.onMessage(groupMsg(groupId, { messageId: 'later', text: 'Mensagem depois da menção.' }));
    await engine.drainTranscriptions();
    llm.onConsolidate = async () => ({ notes: null, usage: { inputTokens: 25, outputTokens: 3 } });
    release.resolve();
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 2);
    assert.deepEqual(llm.consolidateCalls[1]!.messages.map(m => m.id), [late.id]);
    assert.ok(llm.consolidateCalls[1]!.messages[0]!.transcript);
    const previous = store.memory(groupId)!;
    assert.equal(previous.cursor, previous.wanted);
    assert.deepEqual(previous.notes[0]?.sources, [fact.id]);
    llm.onConsolidate = async () => ({ notes: [{ text: 'invalid', sources: [999999] }], usage: { inputTokens: 30, outputTokens: 3 } });
    await trigger();
    await engine.memory.idle();
    assert.equal(store.memory(groupId)!.cursor, previous.cursor);
    assert.deepEqual(store.memory(groupId)!.notes, previous.notes);
    assert.ok(llm.consolidateCalls.at(-1)!.messages.some(m => m.waId === 'later'));
    llm.onConsolidate = async () => ({ notes: null, usage: { inputTokens: 10, outputTokens: 2 } });
    engine.recover();
    await engine.onReconnect();
    await engine.memory.idle();
    assert.equal(store.pendingMemories().length, 0);
    const count = llm.consolidateCalls.length;
    await engine.onReconnect();
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, count);
  });

  it('continues two paid audios across the monthly cap but never lends admission to cache hits or consolidation', async () => {
    const { engine, llm, wa, budget, clock } = setup({ ICE_ID: '5511999992222', FORWARD_BATCH_WINDOW_MS: '5000', MONTHLY_BUDGET_USD: '10' });
    llm.onTranscribe = async () => ({ text: 'Estoque recebido', lang: 'pt', usage: { inputTokens: 10, outputTokens: 9_000_000 } });
    const audio = (ref: string, bytes: number) => {
      wa.audios.set(ref, { bytes: Uint8Array.of(bytes), mimeType: 'audio/ogg' });
      return dm(ref, '', { kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: ref }, isForwarded: true });
    };
    await engine.onMessage(audio('one', 1));
    await engine.onMessage(audio('two', 2));
    assert.equal((await engine.flushBatches())[0]?.status, 'replied');
    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(llm.respondCalls.length, 1);
    assert.equal(llm.consolidateCalls.length, 0);
    assert.ok(budget.snapshot(clock.now()).monthSpentMicros > 10_000_000);
    await engine.onMessage(audio('cached', 1));
    assert.equal((await engine.flushBatches())[0]?.status, 'denied');
    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(llm.respondCalls.length, 1);
    await engine.memory.idle();
  });

  it('keeps mixed-membership summaries local even when Gemini cites only a visible message', async () => {
    const { engine, wa, store, llm, groupId } = setup({ ICE_ID: '5511999992222' });
    const admin = { jid: '5511999991111@s.whatsapp.net' }, participant = { jid: ice };
    wa.groups.set(groupId, [admin, participant]);
    await engine.onMessage(groupMsg(groupId, { messageId: 'original', text: 'Deborah confirmou F17.' }));
    const original = store.getMessageByWaId(groupId, 'original')!;
    llm.onConsolidate = async () => ({
      notes: [{ text: 'Deborah cuida de faturas.', sources: [original.id] }], usage: { inputTokens: 20, outputTokens: 5 },
    });
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    await engine.memory.idle();
    await engine.onMessage(dm('private-visible', 'DEBORAH 说什么'));
    assert.ok(llm.respondCalls.at(-1)!.memory?.some(line => line.includes('cuida de faturas')));
    await engine.memory.idle();
    wa.groups.set(groupId, [admin]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [participant] });
    await engine.onMessage(groupMsg(groupId, { text: 'Deborah abriu uma conta secreta.' }));
    llm.onConsolidate = async () => ({
      notes: [{ text: 'Deborah abriu uma conta secreta.', sources: [original.id] }], usage: { inputTokens: 20, outputTokens: 5 },
    });
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    await engine.memory.idle();
    wa.groups.set(groupId, [admin, participant]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [participant] });
    await engine.onMessage(dm('private-after-rejoin', 'DEBORAH 说什么'));
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(!prompt.memory?.some(line => line.includes('conta secreta')));
    assert.ok(!prompt.context.some(m => m.text?.includes('conta secreta')));
    await engine.memory.idle();
    llm.onConsolidate = async input => {
      assert.ok(input.notes.every(n => !n.text.includes('secreta')));
      const latest = input.messages.find(m => m.waId === 'return')!;
      return { notes: [{ text: 'Deborah reassumiu F17.', sources: [latest.id] }], usage: { inputTokens: 20, outputTokens: 5 } };
    };
    await engine.onMessage(groupMsg(groupId, { messageId: 'return', text: 'Deborah reassumiu F17.' }));
    await engine.onMessage(groupMsg(groupId, { text: '@SinoBridge resumo' }));
    await engine.memory.idle();
    const updated = store.memory(groupId)!.notes;
    assert.ok(updated.some(n => n.text.includes('secreta') && !n.audience));
    assert.ok(updated.some(n => n.text.includes('reassumiu') && n.audience === '5511999992222'));
    await engine.flushBatches();
  });

  it('shares identical in-flight audio bytes without sharing admission between requests', async () => {
    const { engine, llm, wa, store, groupId } = setup();
    const start = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    llm.onTranscribe = async () => {
      start.resolve();
      await release.promise;
      return { text: 'Ok', lang: 'pt', usage: { inputTokens: 10, outputTokens: 10 } };
    };
    for (const id of ['same1', 'same2']) {
      wa.audios.set(id, { bytes: Uint8Array.of(3), mimeType: 'audio/ogg' });
      await engine.onMessage(groupMsg(groupId, { messageId: id, kind: 'audio', audio: { seconds: 2, mimeType: 'audio/ogg', mediaRef: id } }));
    }
    const owner = { admitted: false, costMicros: 0 }, waiter = { admitted: false, costMicros: 0 };
    const a = engine.transcriber.ensureTranscribed(store.getMessageByWaId(groupId, 'same1')!.id, owner);
    await start.promise;
    const b = engine.transcriber.ensureTranscribed(store.getMessageByWaId(groupId, 'same2')!.id, waiter);
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    assert.deepEqual((await Promise.all([a,b])).map(r => r.status), ['done','done']);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(owner.admitted, true);
    assert.equal(waiter.admitted, false);
  });

  it('aligns ice_since to second boundary on presence opening without weakening fail-closed isolation', async () => {
    const { engine, wa, store, clock, db, groupId } = setup({ ICE_ID: '5511999992222' });
    const admin = { jid: '5511999991111@s.whatsapp.net' };
    const iceRef = { jid: ice };
    wa.groups.set(groupId, [admin, iceRef]);
    wa.groupNames.set(groupId, 'Logística');

    // First group message arrives mid-second with whole-second WhatsApp timestamp.
    const secStart = Date.parse('2026-12-09T15:00:10.000Z');
    clock.set(secStart + 650);
    await engine.onMessage(groupMsg(groupId, { chatName: undefined, messageId: 'first_sec', timestamp: secStart, text: 'Embarque confirmado.' }));
    assert.equal(store.getChat(groupId)?.name, 'Logística');
    const row1 = db.prepare('SELECT ice_member, ice_since FROM chats WHERE id = ?').get(groupId) as { ice_member: string | null; ice_since: number | null };
    assert.equal(row1.ice_member, '5511999992222');
    assert.equal(row1.ice_since, secStart);
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'first_sec')!.id, '5511999992222'), true);

    // An older out-of-order message from 1s before ICE presence opened stays invisible (fail-closed).
    await engine.onMessage(groupMsg(groupId, { messageId: 'earlier_sec', timestamp: secStart - 1000, text: 'Antes de entrar.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'earlier_sec')!.id, '5511999992222'), false);

    // Removing ICE clears ice_member and ice_since; re-adding mid-second aligns the new boundary without exposing absence gap.
    clock.set(secStart + 2500);
    wa.groups.set(groupId, [admin]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [iceRef] });
    const rowRemoved = db.prepare('SELECT ice_member, ice_since FROM chats WHERE id = ?').get(groupId) as { ice_member: string | null; ice_since: number | null };
    assert.equal(rowRemoved.ice_member, null);
    assert.equal(rowRemoved.ice_since, null);

    await engine.onMessage(groupMsg(groupId, { messageId: 'during_gap', timestamp: secStart + 3000, text: 'Segredo na ausência.' }));
    clock.set(secStart + 4750);
    wa.groups.set(groupId, [admin, iceRef]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [iceRef] });
    const rowRejoin = db.prepare('SELECT ice_since FROM chats WHERE id = ?').get(groupId) as { ice_since: number | null };
    assert.equal(rowRejoin.ice_since, secStart + 4000);
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'during_gap')!.id, '5511999992222'), false);
  });

  it('transcribes quoted non-forwarded voice requests in groups and DMs and detects responseLang from speech', async () => {
    const { engine, wa, llm, clock, groupId } = setup({ DM_DEFAULT_LANG: 'zh' });
    const otherDm = '5511999991111@s.whatsapp.net';
    wa.audios.set('dm_q_voice', { bytes: Uint8Array.of(1, 2), mimeType: 'audio/ogg' });
    wa.audios.set('grp_q_voice', { bytes: Uint8Array.of(3, 4), mimeType: 'audio/ogg' });

    // 1. Authorized non-ICE DM (DM_DEFAULT_LANG=zh): Portuguese voice quoting a Chinese message -> replies in pt.
    await engine.onMessage({
      chatId: otherDm, chatType: 'direct', messageId: 'dm_zh_1',
      sender: { jid: otherDm, phone: '5511999991111' }, senderName: 'Daniel',
      timestamp: clock.now(), kind: 'text', text: '运费涨了200美元', mentions: [], isForwarded: true, fromMe: false,
    });
    llm.onTranscribe = async () => ({ text: 'Esse valor já inclui o seguro marítimo?', lang: 'pt', usage: { inputTokens: 120, audioInputTokens: 96, outputTokens: 20 } });
    const dmVoice = await engine.onMessage({
      chatId: otherDm, chatType: 'direct', messageId: 'dm_v_quote',
      sender: { jid: otherDm, phone: '5511999991111' }, senderName: 'Daniel',
      timestamp: clock.now() + 1000, kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'dm_q_voice' },
      quoted: { messageId: 'dm_zh_1' }, mentions: [], isForwarded: false, fromMe: false,
    });
    assert.equal(dmVoice.status, 'replied');
    if (dmVoice.status === 'replied') assert.equal(dmVoice.responseLang, 'pt');
    const dmCall = llm.respondCalls.at(-1)!;
    assert.equal(dmCall.targets.length, 2);
    assert.equal(dmCall.targets[0]?.waId, 'dm_zh_1');
    assert.equal(dmCall.targets[1]?.transcript, 'Esse valor já inclui o seguro marítimo?');

    // 2. Authorized group: Chinese voice replying to a Portuguese bot reply -> transcribes and replies in zh.
    await engine.onMessage(groupMsg(groupId, { messageId: 'g_pt_src', text: 'O embarque foi confirmado para quinta.', timestamp: clock.now() + 2000 }));
    const firstReply = await engine.onMessage(groupMsg(groupId, {
      messageId: 'g_ask', sender: { jid: otherDm }, text: '@SinoBridge', quoted: { messageId: 'g_pt_src' }, timestamp: clock.now() + 3000,
    }));
    assert.equal(firstReply.status, 'replied');
    const botWaId = firstReply.status === 'replied' ? firstReply.responseWaId : '';

    llm.onTranscribe = async () => ({ text: '可以再确认一下具体几点装柜吗？', lang: 'zh', usage: { inputTokens: 110, audioInputTokens: 90, outputTokens: 20 } });
    const grpVoice = await engine.onMessage(groupMsg(groupId, {
      messageId: 'g_voice_cont', sender: { jid: otherDm }, kind: 'audio',
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'grp_q_voice' },
      quoted: { messageId: botWaId, sender: { jid: '999000111@lid' } }, timestamp: clock.now() + 4000,
    }));
    assert.equal(grpVoice.status, 'replied');
    if (grpVoice.status === 'replied') assert.equal(grpVoice.responseLang, 'zh');
    const grpCall = llm.respondCalls.at(-1)!;
    assert.equal(grpCall.intent, 'continue');
    assert.equal(grpCall.targets.length, 2);
    assert.equal(grpCall.targets[1]?.transcript, '可以再确认一下具体几点装柜吗？');
  });

  it('ignores all stickers at entry, handles unsupported media at 0 tokens without memory activation, and filters findPreviousRelevant', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ ICE_ID: '5511999992222', DM_DEFAULT_LANG: 'pt' });
    const dmIce = (id: string, overrides: Partial<InboundMessage>) =>
      dm(id, '', { timestamp: clock.now(), ...overrides });

    // 1. Stickers in DM, group, forwarded, or quoting are always ignored at entry (never stored, 0 tokens).
    for (const [id, m] of [
      ['dm_stk', dmIce('dm_stk', { kind: 'sticker', text: undefined })],
      ['dm_stk_q', dmIce('dm_stk_q', { kind: 'sticker', text: undefined, quoted: { messageId: 'any' } })],
      ['grp_stk', groupMsg(groupId, { messageId: 'grp_stk', kind: 'sticker', text: undefined, timestamp: clock.now() })],
      ['grp_stk_bot', groupMsg(groupId, { messageId: 'grp_stk_bot', kind: 'sticker', text: undefined, quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } }, timestamp: clock.now() })],
    ] as const) {
      const res = await engine.onMessage(m);
      assert.deepEqual(res, { status: 'ignored', reason: 'sticker' }, id);
      assert.equal(store.getMessageByWaId(m.chatId, id), null, `${id} must not be stored`);
    }
    assert.equal(wa.sent.length, 0);
    assert.equal(llm.respondCalls.length, 0);

    // 2. Captionless forwarded unsupported format (.zip) in dm_ice -> deterministic pt notice, 0 tokens, NO memory activation.
    const docRes = await engine.onMessage(dmIce('dm_zip', {
      kind: 'document',
      text: undefined,
      isForwarded: true,
      media: { mimeType: 'application/zip', fileName: 'backup.zip', fileBytes: 4096, skipReason: 'unsupported_format' },
    }));
    assert.equal(docRes.status, 'replied');
    if (docRes.status === 'replied') {
      assert.equal(docRes.costMicros, 0);
      assert.equal(store.getRequest(docRes.requestId)?.statusReason, 'unsupported_media');
    }
    assert.match(wa.sent.at(-1)!.text, /não leio vídeos ou outros formatos/i);
    assert.equal(llm.respondCalls.length, 0);
    await engine.memory.idle();
    assert.equal(store.memory('ice:5511999992222'), null);
    assert.equal(llm.consolidateCalls.length, 0);

    // 3. Group bare @mention quoting captionless video (requester speaks zh) -> deterministic zh notice, 0 tokens, NO memory activation.
    await engine.onMessage(groupMsg(groupId, { messageId: 'g_zh_prof', sender: { jid: ice }, text: '我先发一个视频', timestamp: clock.now() }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'g_vid', kind: 'video', text: undefined, timestamp: clock.now() + 1000 }));
    const vidQuote = await engine.onMessage(groupMsg(groupId, {
      messageId: 'g_vid_ask', sender: { jid: ice }, text: '@SinoBridge', quoted: { messageId: 'g_vid' }, timestamp: clock.now() + 2000,
    }));
    assert.equal(vidQuote.status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /暂不支持视频/);
    assert.equal(llm.respondCalls.length, 0);
    await engine.memory.idle();
    assert.equal(store.memory(groupId), null);

    // 4. findPreviousRelevant skips captionless video and unsupported document format, targeting previous text.
    await engine.onMessage(groupMsg(groupId, { messageId: 'g_prev_txt', text: 'Fatura enviada hoje.', timestamp: clock.now() + 4000 }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'g_prev_vid', kind: 'video', text: undefined, timestamp: clock.now() + 5000 }));
    await engine.onMessage(groupMsg(groupId, {
      messageId: 'g_prev_zip',
      kind: 'document',
      text: undefined,
      media: { mimeType: 'application/zip', fileName: 'anexo.zip', fileBytes: 1024, skipReason: 'unsupported_format' },
      timestamp: clock.now() + 6000,
    }));

    const prevExplain = await engine.onMessage(groupMsg(groupId, {
      messageId: 'g_lone_prev', sender: { jid: '5511999991111@s.whatsapp.net' }, text: '@SinoBridge', timestamp: clock.now() + 7000,
    }));
    assert.equal(prevExplain.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'g_prev_txt');

    // Unsupported media WITH caption still goes to Gemini normally.
    const capVid = await engine.onMessage(dmIce('dm_vid_cap', { kind: 'video', text: '这个视频发错了吗？', isForwarded: true }));
    assert.equal(capVid.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'dm_vid_cap');
    await engine.memory.idle();
  });

  it('logs expandQuery tokens/cost without message content and includes error on memory.update_failed', async () => {
    const { engine, llm, sink, store, clock, groupId } = setup({ HISTORY_WINDOW_MESSAGES: '2' });
    for (let i = 0; i < 4; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `ex_${i}`, text: `Mensagem ${i}`, timestamp: clock.now() + i * 1000 }));
    }
    llm.onExpand = async () => ({
      terms: ['frete_secreto', '运费'],
      usage: { inputTokens: 90, outputTokens: 40, thoughtsTokens: 25 },
    });
    const res = await engine.onMessage(groupMsg(groupId, {
      messageId: 'ex_ask', sender: { jid: '5511999991111@s.whatsapp.net' },
      text: '@SinoBridge qual foi o frete confidencial?', timestamp: clock.now() + 10_000,
    }));
    assert.equal(res.status, 'replied');
    const expLog = sink.entries().find((e) => e.event === 'request.expanded');
    assert.ok(expLog);
    assert.equal(expLog.inputTokens, 90);
    assert.equal(expLog.outputTokens, 40);
    assert.equal(expLog.thoughtsTokens, 25);
    assert.equal(expLog.termCount, 2);
    assert.ok(typeof expLog.costMicros === 'number' && expLog.costMicros > 0);
    const expLine = JSON.stringify(expLog);
    assert.equal(expLine.includes('frete_secreto'), false);
    assert.equal(expLine.includes('confidencial'), false);

    // memory.update_failed includes err.message when consolidation throws unexpectedly.
    await engine.memory.idle();
    const origDelta = store.memoryDelta.bind(store);
    store.memoryDelta = () => { throw new Error('disk_io_boom'); };
    try {
      await engine.onMessage(groupMsg(groupId, {
        messageId: 'ex_mem_fail', sender: { jid: '5511999991111@s.whatsapp.net' },
        text: '@SinoBridge resumo', timestamp: clock.now() + 20_000,
      }));
      await engine.memory.idle();
    } finally {
      store.memoryDelta = origDelta;
    }
    const failLog = sink.entries().find((e) => e.event === 'memory.update_failed');
    assert.ok(failLog);
    assert.equal(failLog.error, 'disk_io_boom');
  });

  it('keeps first live group message visible under network/upload delay while blocking disconnect/absence gaps', async () => {
    const { engine, wa, store, clock, db, groupId } = setup({ ICE_ID: '5511999992222' });
    const admin = { jid: '5511999991111@s.whatsapp.net' };
    const iceRef = { jid: ice };
    wa.groups.set(groupId, [admin, iceRef]);

    // 1. Brand-new group: 1st live message arrives 8s after WhatsApp messageTimestamp (e.g. audio upload / network lag).
    const msgTs = Date.parse('2026-12-15T12:00:00.000Z');
    clock.set(msgTs + 8_400);
    await engine.onMessage(groupMsg(groupId, { messageId: 'first_live_delayed', timestamp: msgTs, text: 'Primeiro áudio/texto ao vivo.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'first_live_delayed')!.id, '5511999992222'), true);

    // 2. After a real disconnect, a message sent 8s before reconnect stays blocked (fail-closed).
    engine.onDisconnect();
    const afterDiscTs = msgTs + 60_000;
    clock.set(afterDiscTs + 8_400);
    await engine.onMessage(groupMsg(groupId, { messageId: 'during_disconnect', timestamp: afterDiscTs, text: 'Enviada durante desconexão.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'during_disconnect')!.id, '5511999992222'), false);

    // 3. On a brand-new group, an offline replay arriving first stays blocked even within 8s.
    const g2 = '1203630222@g.us';
    wa.groups.set(g2, [admin, iceRef]);
    const replayTs = afterDiscTs + 20_000;
    clock.set(replayTs + 8_400);
    await engine.onMessage(groupMsg(g2, { messageId: 'offline_replay', timestamp: replayTs, offline: true, text: 'Replay offline.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(g2, 'offline_replay')!.id, '5511999992222'), false);
    const g2Row = db.prepare('SELECT ice_since FROM chats WHERE id = ?').get(g2) as { ice_since: number | null };
    assert.equal(g2Row.ice_since, replayTs + 8_000);
  });

  it('forwards WhatsApp quoted text alongside voice questions referencing messages prior to --fresh', async () => {
    const { engine, wa, llm, clock } = setup({ ICE_ID: '5511999992222' });
    const admin = { jid: '5511999991111@s.whatsapp.net' };

    wa.audios.set('voice_q_old', { bytes: Uint8Array.of(7, 7), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Esse valor está confirmado?', lang: 'pt', usage: { inputTokens: 100, audioInputTokens: 80, outputTokens: 15 } });
    const voiceQuoteOld = await engine.onMessage(dm('vq_old', '', {
      kind: 'audio',
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'voice_q_old' },
      quoted: { messageId: 'pre_fresh_txt', sender: admin, text: 'Frete fechado em US$ 900.' },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(voiceQuoteOld.status, 'replied');
    const call = llm.respondCalls.at(-1)!;
    assert.equal(call.targetUnavailable, true);
    assert.equal(call.quotedFallbackText, 'Frete fechado em US$ 900.');
    assert.equal(call.targets[0]?.transcript, 'Esse valor está confirmado?');
    await engine.memory.idle();
  });

  it('never triggers or queues private ICE memory consolidation for forwarded DM messages while leaving groups unchanged', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ ICE_ID: '5511999992222', AUDIO_TRANSCRIPTION: 'eager' });
    wa.groups.set(groupId, [{ jid: '5511999991111@s.whatsapp.net' }, { jid: ice }]);

    // 1. Forwarded text in dm_ice -> replies normally, 0 memory activation and 0 consolidation.
    const fwdTxt = await engine.onMessage(dm('ice_fwd_1', 'O fornecedor mudou o embarque para quarta.', { isForwarded: true, timestamp: clock.now() }));
    assert.equal(fwdTxt.status, 'replied');
    await engine.memory.idle();
    assert.equal(store.memory('ice:5511999992222'), null);
    assert.equal(llm.consolidateCalls.length, 0);

    // 2. Subsequent own message in dm_ice activates personal memory, EXCLUDING the earlier forwarded message.
    const ownMsg = await engine.onMessage(dm('ice_own_1', 'Anote que prefiro embarque marítimo.', { timestamp: clock.now() + 1000 }));
    assert.equal(ownMsg.status, 'replied');
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.deepEqual(llm.consolidateCalls[0]!.messages.map((m) => m.waId), ['ice_own_1']);

    // 3. Forwarded audio transcribed later (even after memory_through advanced) does NOT enter memory_changes or trigger consolidation.
    wa.audios.set('ice_fwd_aud', { bytes: Uint8Array.of(5, 6), mimeType: 'audio/ogg' });
    let failOnce = true;
    llm.onTranscribe = async () => {
      if (failOnce) { failOnce = false; throw new LlmError('503', { retryable: true, possiblyBilled: true }); }
      return { text: 'Áudio encaminhado de terceiro.', lang: 'pt', usage: { inputTokens: 80, audioInputTokens: 60, outputTokens: 10 } };
    };
    await engine.onMessage(dm('ice_fwd_a', '', {
      kind: 'audio', isForwarded: true, audio: { seconds: 2, mimeType: 'audio/ogg', mediaRef: 'ice_fwd_aud' }, timestamp: clock.now() + 2000,
    }));
    await engine.onMessage(dm('ice_own_2', 'Vou viajar amanhã.', { timestamp: clock.now() + 3000 }));
    await engine.memory.idle();
    const consolidationsBeforeLate = llm.consolidateCalls.length;
    clock.advance(35_000);
    await engine.drainTranscriptions();
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, consolidationsBeforeLate, 'late forwarded audio in dm_ice must not trigger personal consolidation');
    assert.deepEqual(store.pendingMemories(), []);

    // 4. Groups remain unchanged: forwarded messages in groups still enter group memory consolidation.
    await engine.onMessage(groupMsg(groupId, { messageId: 'grp_fwd_1', text: 'Comunicado encaminhado no grupo.', isForwarded: true, timestamp: clock.now() }));
    await engine.onMessage(groupMsg(groupId, { messageId: 'grp_ask_1', text: '@SinoBridge resumo', timestamp: clock.now() + 1000 }));
    await engine.memory.idle();
    assert.ok(llm.consolidateCalls.at(-1)!.messages.some((m) => m.waId === 'grp_fwd_1'));
  });

  it('sends concise pt-BR intro only when the bot itself is added to an authorized group and answers @bot help at 0 cost', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ BOT_NAME: 'ICEstente', ICE_ID: '5511999992222' });
    wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
    const botRef = { jid: '999000111@lid', lid: '999000111@lid' };
    const authRef = { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' };
    const friendRef = { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' };

    // 1. Bot added to unauthorized group -> NO intro.
    const unauthGroup = 'unauth_intro@g.us';
    wa.groups.set(unauthGroup, [botRef, friendRef]);
    assert.equal(await engine.onParticipantsChanged(unauthGroup, { action: 'add', participants: [botRef] }), 'pending_leave');
    assert.equal(wa.sent.length, 0);

    // 2. Bot added to authorized group -> sends concise pt-BR intro once at 0 AI calls / 0 memory.
    const authGroup = 'auth_intro@g.us';
    wa.groups.set(authGroup, [botRef, authRef, friendRef]);
    assert.equal(await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] }), 'active');
    assert.equal(wa.sent.length, 1);
    const intro = wa.sent[0]!.text;
    assert.match(intro, /@ICEstente/);
    assert.match(intro, /@ICEstente t/);
    assert.match(intro, /@ICEstente help/);
    assert.equal(/resumindo/i.test(intro), false);
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal(store.memory(authGroup), null);

    // 3. Duplicate add for bot OR adding another participant while active -> NO duplicate intro.
    assert.equal(await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] }), 'active');
    assert.equal(await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [friendRef] }), 'active');
    assert.equal(wa.sent.length, 1);

    // 4. Bot removed and later re-added to authorized group -> sends intro again.
    await engine.onParticipantsChanged(authGroup, { action: 'remove', participants: [botRef] });
    assert.equal(store.getChat(authGroup)?.status, 'left');
    assert.equal(await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] }), 'active');
    assert.equal(wa.sent.length, 2);

    // 5. @ICEstente help in group replies with exact same intro at 0 cost and 0 memory activation.
    await engine.onMessage(groupMsg(groupId, { messageId: 'h_chatter', text: 'Oi pessoal', timestamp: clock.now() }));
    const helpRes = await engine.onMessage(groupMsg(groupId, {
      messageId: 'h_cmd', sender: authRef, text: '@ICEstente help', timestamp: clock.now() + 1000,
    }));
    assert.equal(helpRes.status, 'help_replied');
    assert.equal(wa.sent.at(-1)?.text, intro);
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(llm.consolidateCalls.length, 0);
    await engine.memory.idle();
    assert.equal(store.memory(groupId), null);
  });

  it('decides consolidation dynamically in respond, marks non-fact traffic as seen, and handles MAX_TOKENS retry with checkMemory', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ BOT_NAME: 'ICEstente', ICE_ID: '5511999992222' });
    wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
    wa.groups.set(groupId, [{ jid: '5511999991111@s.whatsapp.net' }, { jid: ice }]);

    // 1. Small talk + translation with shouldConsolidate=false -> 0 consolidation AND advances memory_through.
    llm.onRespond = async (input) => {
      assert.equal(input.checkMemory, true);
      return { text: '你好！', shouldConsolidate: false, usage: { inputTokens: 200, outputTokens: 20 } };
    };
    await engine.onMessage(groupMsg(groupId, { messageId: 'chat_1', text: 'Oi pessoal, bom dia!', timestamp: clock.now() }));
    const rTrivial = await engine.onMessage(groupMsg(groupId, {
      messageId: 'chat_2', text: 'ola como vc esta @ICEstente t', timestamp: clock.now() + 1000,
    }));
    assert.equal(rTrivial.status, 'replied');
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal(store.memory(groupId), null);
    assert.equal(store.countUnseenHumanMessages(groupId), 0, 'non-fact reply must mark prior messages as seen');

    // 2. Single message containing a concrete decision inside a translation (shouldConsolidate=true) -> consolidates ONLY new message!
    llm.onRespond = async (input) => {
      assert.equal(input.checkMemory, true);
      return { text: '船期改到周五，运费4200美元。', shouldConsolidate: true, usage: { inputTokens: 220, outputTokens: 30 } };
    };
    const rFact = await engine.onMessage(groupMsg(groupId, {
      messageId: 'fact_tr', text: 'Embarque mudou para sexta, frete US$ 4200 @ICEstente t', timestamp: clock.now() + 2000,
    }));
    assert.equal(rFact.status, 'replied');
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.deepEqual(
      llm.consolidateCalls[0]!.messages.map((m) => m.waId),
      ['fact_tr'],
      'already-seen chatter must not be dragged into later consolidation',
    );

    // 3. Follow-up question to bot with shouldConsolidate=false -> marks seen, 0 extra consolidation.
    const botWaId = rFact.status === 'replied' ? rFact.responseWaId : '';
    llm.onRespond = async (input) => {
      assert.equal(input.checkMemory, true);
      return { text: 'Sim, inclui taxas locais.', shouldConsolidate: false, usage: { inputTokens: 200, outputTokens: 25 } };
    };
    await engine.onMessage(groupMsg(groupId, {
      messageId: 'cont_q', text: 'isso já inclui taxas?', quoted: { messageId: botWaId, sender: { jid: '999000111@lid' } }, timestamp: clock.now() + 3000,
    }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.equal(store.countUnseenHumanMessages(groupId), 0);

    // 4. dm_ice non-forwarded uses checkMemory=true; dm_ice forwarded and dm_other use checkMemory=false.
    const seenFlags: Array<{ id: string; checkMemory: boolean | undefined }> = [];
    llm.onRespond = async (input) => {
      seenFlags.push({ id: input.instruction || input.targets[0]?.waId || '', checkMemory: input.checkMemory });
      return { text: 'ok', shouldConsolidate: false, usage: { inputTokens: 100, outputTokens: 10 } };
    };
    await engine.onMessage(dm('ice_q_nofact', 'Qual horário em São Paulo agora?', { timestamp: clock.now() + 4000 }));
    assert.equal(store.countUnseenHumanMessages(ice), 0);
    await engine.onMessage(dm('ice_fwd_nocheck', 'Texto encaminhado', { isForwarded: true, timestamp: clock.now() + 5000 }));
    await engine.onMessage({
      chatId: '5511999991111@s.whatsapp.net', chatType: 'direct', messageId: 'other_dm_nocheck',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }, timestamp: clock.now() + 6000,
      kind: 'text', text: 'Olá', mentions: [], isForwarded: false, fromMe: false,
    });
    await engine.memory.idle();
    assert.deepEqual(seenFlags, [
      { id: 'Qual horário em São Paulo agora?', checkMemory: true },
      { id: 'ice_fwd_nocheck', checkMemory: false },
      { id: 'Olá', checkMemory: false },
    ]);
    assert.equal(store.memory('ice:5511999992222'), null);

    // 5. MAX_TOKENS LlmError on attempt 1 with checkMemory doubles maxOutputTokens (2048 -> 4096) and succeeds.
    const caps: number[] = [];
    llm.onRespond = async (input) => {
      caps.push(input.maxOutputTokens);
      if (caps.length === 1) throw new LlmError('Response truncated (MAX_TOKENS)', { retryable: true, possiblyBilled: true });
      return { text: 'Resposta longa completa.', shouldConsolidate: false, usage: { inputTokens: 200, outputTokens: 500 } };
    };
    const rMax = await engine.onMessage(groupMsg(groupId, {
      messageId: 'max_retry', text: '@ICEstente explica detalhado', timestamp: clock.now() + 7000,
    }));
    assert.equal(rMax.status, 'replied');
    assert.deepEqual(caps, [2048, 4096]);
    assert.equal(wa.sent.at(-1)?.text, 'Resposta longa completa.');
  });

  it('triggers 1 background consolidation after 30 unseen human messages in an active ICE group only', async () => {
    const { engine, wa, llm, store, clock, groupId } = setup({ ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '30' });
    const admin = { jid: '5511999991111@s.whatsapp.net' };
    const noIceGroup = 'no_ice_30@g.us';
    wa.groups.set(groupId, [admin, { jid: ice }]);
    wa.groups.set(noIceGroup, [admin]);

    // 1. Active group WITHOUT ICE: 30 silent human messages -> 0 consolidations.
    for (let i = 1; i <= 30; i++) {
      await engine.onMessage(groupMsg(noIceGroup, { messageId: `noice_${i}`, text: `Msg ${i}`, timestamp: clock.now() + i * 1000 }));
    }
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 0);

    // 2. Active group WITH ICE: 29 silent human messages -> 0 consolidations.
    for (let i = 1; i <= 29; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `ice_s_${i}`, text: `Atualização ${i}`, timestamp: clock.now() + i * 1000 }));
    }
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal(store.countUnseenHumanMessages(groupId), 29);

    // 30th unseen human message triggers 1 background consolidation of the 30-message block.
    await engine.onMessage(groupMsg(groupId, { messageId: 'ice_s_30', text: 'Atualização 30', timestamp: clock.now() + 30_000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.equal(llm.consolidateCalls[0]!.messages.length, 30);
    assert.equal(store.countUnseenHumanMessages(groupId), 0);

    // 31st message does NOT re-trigger consolidation.
    await engine.onMessage(groupMsg(groupId, { messageId: 'ice_s_31', text: 'Atualização 31', timestamp: clock.now() + 31_000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.equal(store.countUnseenHumanMessages(groupId), 1);

    // 3. After 15 messages + a non-fact reply (shouldConsolidate=false), 15 more messages (only 15 unseen) do NOT trigger consolidation.
    llm.onRespond = async () => ({ text: 'ok', shouldConsolidate: false, usage: { inputTokens: 100, outputTokens: 10 } });
    for (let i = 1; i <= 15; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `mid_a_${i}`, text: `Conversa A ${i}`, timestamp: clock.now() + 40_000 + i * 1000 }));
    }
    await engine.onMessage(groupMsg(groupId, { messageId: 'mid_ask', text: '@SinoBridge tudo certo?', timestamp: clock.now() + 60_000 }));
    await engine.memory.idle();
    assert.equal(store.countUnseenHumanMessages(groupId), 0);

    for (let i = 1; i <= 15; i++) {
      await engine.onMessage(groupMsg(groupId, { messageId: `mid_b_${i}`, text: `Conversa B ${i}`, timestamp: clock.now() + 70_000 + i * 1000 }));
    }
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1, 'messages marked seen must reset the 30-message counter');
    assert.equal(store.countUnseenHumanMessages(groupId), 15);
  });
});
