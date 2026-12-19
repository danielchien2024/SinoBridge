import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { DisconnectReason, type BaileysEventMap, type GroupMetadata, type WAMessage } from 'baileys';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import { LlmError } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from '../src/domain/media.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { createSqliteAuthState } from '../src/whatsapp/auth-store.ts';
import { BaileysAdapter, type BaileysSocketLike } from '../src/whatsapp/baileys-adapter.ts';
import {
  buildPersonRef,
  extractIdentityRefFromLidMapping,
  extractIdentityRefsFromContacts,
  extractIdentityRefsFromKey,
  normalizeCall,
  normalizeGroupParticipants,
  normalizeMessage,
} from '../src/whatsapp/normalize.ts';
import { FakeClock, FakeLlm, FakeLogSink, makeTestConfig } from './fakes.ts';

/** Tiny fake Baileys socket emitting BaileysEventMap events synchronously in tests. */
class FakeBaileysSocket implements BaileysSocketLike {
  user = { id: '5511900000000:1@s.whatsapp.net', lid: '999000111:1@lid', name: 'SinoBridge' };
  readonly lidPnMap = new Map<string, string>();
  signalRepository = {
    lidMapping: {
      getPNsForLIDs: async (lids: string[]) => {
        const out: Array<{ lid: string; pn: string }> = [];
        for (const lid of lids) {
          const pn = this.lidPnMap.get(lid);
          if (pn) out.push({ lid, pn });
        }
        return out.length > 0 ? out : null;
      },
    },
  };
  private readonly listeners = new Map<string, Array<(arg: never) => void>>();
  readonly sent: Array<{ jid: string; text: string; quoted?: WAMessage }> = [];
  readonly left: string[] = [];
  readonly rejectedCalls: Array<{ callId: string; callFrom: string }> = [];
  readonly groups = new Map<string, GroupMetadata>();
  ended = false;
  pairingRequestedFor: string | null = null;

  ev = {
    on: <K extends keyof BaileysEventMap>(event: K, listener: (arg: BaileysEventMap[K]) => void): void => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener as (arg: never) => void);
      this.listeners.set(event, list);
    },
    removeAllListeners: (): void => {
      this.listeners.clear();
    },
  };

  emit<K extends keyof BaileysEventMap>(event: K, payload: BaileysEventMap[K]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(payload as never);
    }
  }

  end(): void {
    this.ended = true;
  }

  async sendMessage(jid: string, content: { text: string }, options?: { quoted?: WAMessage }): Promise<WAMessage | undefined> {
    this.sent.push({ jid, text: content.text, quoted: options?.quoted });
    return { key: { remoteJid: jid, id: `wa_out_${this.sent.length}`, fromMe: true } } as WAMessage;
  }

  async groupMetadata(jid: string): Promise<GroupMetadata> {
    const meta = this.groups.get(jid);
    if (!meta) throw new Error(`Group not found: ${jid}`);
    return meta;
  }

  async groupLeave(jid: string): Promise<void> {
    this.left.push(jid);
  }

  async rejectCall(callId: string, callFrom: string): Promise<void> {
    this.rejectedCalls.push({ callId, callFrom });
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    this.pairingRequestedFor = phoneNumber;
    return '12345678';
  }

  async updateMediaMessage(msg: WAMessage): Promise<WAMessage> {
    return msg;
  }
}

describe('Phase 3 WhatsApp (Baileys v7 offline)', () => {
  it('persists Baileys v7 creds and signal keys (including Buffer/Uint8Array, lid-mapping, message-secret) in node:sqlite across reopens', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sinobridge-wa-auth-'));
    const dbFile = path.join(tmpDir, 'wa-session.db');
    try {
      const h1 = createSqliteAuthState(dbFile);
      h1.state.creds.registered = true;
      h1.state.creds.me = { id: '5511900000000@s.whatsapp.net', lid: '999000111@lid', name: 'SinoBridge' };
      await h1.saveCreds();

      await h1.state.keys.set({
        'lid-mapping': { '5511999991111': '123456789' },
        'device-list': { '5511999991111': ['0', '1'] },
        session: { '123456789.0': new Uint8Array([10, 20, 30, 40]) },
        'message-secret': { 'chat:m1': { secret: new Uint8Array([1, 2, 3, 4]), timestampS: 1700000000 } },
        tctoken: { '5511999991111@s.whatsapp.net': { token: Buffer.from([7, 8, 9]), timestamp: '1700000000' } },
      });
      h1.close();

      // Reopen and verify round-trip fidelity (Buffer/Uint8Array + list/listIds + deletion + resetSession).
      const h2 = createSqliteAuthState(dbFile);
      assert.equal(h2.state.creds.registered, true);
      assert.equal(h2.state.creds.me?.lid, '999000111@lid');
      assert.ok(h2.state.creds.noiseKey.public instanceof Uint8Array);

      const lidMap = await h2.state.keys.get('lid-mapping', ['5511999991111', 'missing']);
      assert.equal(lidMap['5511999991111'], '123456789');
      assert.equal(lidMap['missing'], undefined);

      const sess = await h2.state.keys.get('session', ['123456789.0']);
      assert.deepEqual(Array.from(sess['123456789.0']!), [10, 20, 30, 40]);

      const sec = await h2.state.keys.get('message-secret', ['chat:m1']);
      assert.deepEqual(Array.from(sec['chat:m1']!.secret), [1, 2, 3, 4]);

      const ids: string[] = [];
      for await (const id of h2.state.keys.listIds!('device-list')) ids.push(id);
      assert.deepEqual(ids, ['5511999991111']);

      // Setting null deletes the key atomically.
      await h2.state.keys.set({ 'lid-mapping': { '5511999991111': null } });
      assert.deepEqual(await h2.state.keys.get('lid-mapping', ['5511999991111']), {});

      await h2.resetSession();
      assert.deepEqual(await h2.state.keys.get('session', ['123456789.0']), {});
      h2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes Baileys v7 messages, ephemeral wrappers, audio, quotes, forwards, LIDs, participants and calls', () => {
    // Ephemeral wrapped audio PTT with LID + participantAlt phone
    const rawAudio = {
      key: {
        remoteJid: '1203630100@g.us',
        id: 'wa_a1',
        fromMe: false,
        participant: '111222333@lid',
        participantAlt: '8613800138000@s.whatsapp.net',
      },
      pushName: 'Wei',
      messageTimestamp: 1765280000,
      message: {
        ephemeralMessage: {
          message: {
            audioMessage: {
              seconds: 24,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: true,
              contextInfo: { isForwarded: true, forwardingScore: 2 },
            },
          },
        },
      },
    } as unknown as WAMessage;

    const audioMsg = normalizeMessage(rawAudio, { chatName: 'Importação', mediaRef: '1203630100@g.us:wa_a1' });
    assert.ok(audioMsg);
    assert.equal(audioMsg.kind, 'audio');
    assert.equal(audioMsg.chatType, 'group');
    assert.equal(audioMsg.sender.lid, '111222333@lid');
    assert.equal(audioMsg.sender.phone, '8613800138000');
    assert.equal(audioMsg.audio?.seconds, 24);
    assert.equal(audioMsg.isForwarded, true);
    assert.equal(audioMsg.timestamp, 1765280000 * 1000);

    // Extended text with mention + quoted message
    const rawReply = {
      key: { remoteJid: '1203630100@g.us', id: 'wa_t2', fromMe: false, participant: '5511999991111@s.whatsapp.net' },
      pushName: 'Daniel',
      messageTimestamp: 1765280010,
      message: {
        extendedTextMessage: {
          text: '@SinoBridge',
          contextInfo: {
            mentionedJid: ['999000111:1@lid'],
            stanzaId: 'wa_a1',
            participant: '111222333@lid',
            quotedMessage: { conversation: '合同明天签' },
          },
        },
      },
    } as unknown as WAMessage;

    const replyMsg = normalizeMessage(rawReply);
    assert.ok(replyMsg);
    assert.equal(replyMsg.kind, 'text');
    assert.deepEqual(replyMsg.mentions, ['999000111@lid']);
    assert.equal(replyMsg.quoted?.messageId, 'wa_a1');
    assert.equal(replyMsg.quoted?.text, '合同明天签');

    // Status, newsletter, protocol, and sticker messages are ignored at entry.
    assert.equal(normalizeMessage({ key: { remoteJid: 'status@broadcast', id: 's1' }, message: { conversation: 'hi' } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '123@newsletter', id: 'n1' }, message: { conversation: 'hi' } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '1203630100@g.us', id: 'p1' }, message: { reactionMessage: { text: '👍' } } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '1203630100@g.us', id: 'stk1' }, message: { stickerMessage: { mimetype: 'image/webp' } } } as WAMessage), null);

    // Image <= 6 MB keeps minimal mediaRef (without jpegThumbnail); > 6 MB rejected without mediaRef.
    const okImg = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'img_ok', participant: '8613800138000@s.whatsapp.net' },
      messageTimestamp: 1765280020,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          fileLength: 500_000,
          directPath: '/v/img',
          mediaKey: new Uint8Array([1, 2, 3]),
          jpegThumbnail: new Uint8Array([9, 9, 9, 9]),
          caption: 'Comprovante',
        },
      },
    } as unknown as WAMessage);
    assert.ok(okImg?.media?.mediaRef);
    assert.equal(okImg.media.mimeType, 'image/jpeg');
    assert.equal(okImg.media.fileBytes, 500_000);
    assert.equal(okImg.media.mediaRef.includes('jpegThumbnail'), false);
    assert.equal(okImg.text, 'Comprovante');

    const bigImg = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'img_big', participant: '8613800138000@s.whatsapp.net' },
      messageTimestamp: 1765280021,
      message: { imageMessage: { mimetype: 'image/png', fileLength: 7 * 1024 * 1024, directPath: '/v/big' } },
    } as unknown as WAMessage);
    assert.equal(bigImg?.media?.skipReason, 'too_large');
    assert.equal(bigImg?.media?.mediaRef, undefined);

    // Document .xlsx / .docx with generic application/octet-stream normalizes MIME from fileName; > 12 MB or .zip rejected.
    const xlsxDoc = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'doc_xlsx', participant: '8613800138000@s.whatsapp.net' },
      messageTimestamp: 1765280022,
      message: {
        documentMessage: {
          mimetype: 'application/octet-stream',
          fileName: 'Custos_Dezembro.xlsx',
          fileLength: 2_000_000,
          directPath: '/v/xlsx',
          mediaKey: new Uint8Array([4, 5]),
        },
      },
    } as unknown as WAMessage);
    assert.equal(xlsxDoc?.media?.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(xlsxDoc?.media?.fileName, 'Custos_Dezembro.xlsx');
    assert.ok(xlsxDoc?.media?.mediaRef);

    const zipDoc = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'doc_zip', participant: '8613800138000@s.whatsapp.net' },
      messageTimestamp: 1765280023,
      message: { documentMessage: { mimetype: 'application/zip', fileName: 'backup.zip', fileLength: 1000 } },
    } as unknown as WAMessage);
    assert.equal(zipDoc?.media?.skipReason, 'unsupported_format');
    assert.equal(zipDoc?.media?.mediaRef, undefined);

    // Identity helpers & participants
    assert.equal(buildPersonRef('111@lid', '5511999991111@s.whatsapp.net').phone, '5511999991111');
    assert.equal(extractIdentityRefFromLidMapping({ lid: '111@lid', pn: '5511999991111@s.whatsapp.net' })?.phone, '5511999991111');
    assert.equal(extractIdentityRefsFromContacts([{ id: '111@lid', phoneNumber: '5511999991111@s.whatsapp.net' }]).length, 1);
    assert.equal(extractIdentityRefsFromKey(rawAudio.key).length, 1);
    const parts = normalizeGroupParticipants([{ id: '111@lid', phoneNumber: '5511999991111@s.whatsapp.net' }]);
    assert.equal(parts[0]?.phone, '5511999991111');
    assert.equal(parts[0]?.lid, '111@lid');

    // Call normalization: only active incoming offers
    const offer = normalizeCall({
      id: 'call_1',
      chatId: '1203630100@g.us',
      from: '5511888880000@s.whatsapp.net',
      isGroup: true,
      isVideo: true,
      status: 'offer',
      offline: false,
      date: new Date(),
    });
    assert.ok(offer);
    assert.equal(offer.isGroup, true);
    assert.equal(offer.isVideo, true);
    assert.equal(
      normalizeCall({ id: 'call_2', chatId: 'x@s.whatsapp.net', from: 'x@s.whatsapp.net', status: 'terminate', offline: false, date: new Date() }),
      null,
    );
  });

  it('resumes a paired session without requesting a code from a transferred pairing number', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const db = openDatabase(':memory:');
    const authHandle = createSqliteAuthState(':memory:');
    const socket = new FakeBaileysSocket();
    authHandle.state.creds.me = socket.user;
    const wa = new BaileysAdapter({
      config: makeTestConfig({ WA_PAIRING_NUMBER: '5511900000000' }),
      store: new Store(db), log: new FakeLogSink().logger, authHandle,
      fetchVersion: async () => [2, 3000, 1], socketFactory: () => socket,
      onPairingCode: () => assert.fail('unexpected pairing'),
    });
    try {
      await wa.start();
      t.mock.timers.tick(3000);
      assert.equal(wa.getPhase(), 'connecting');
      assert.equal(socket.pairingRequestedFor, null);
    } finally {
      await wa.stop();
      authHandle.close();
      db.close();
    }
  });

  it('rejects pre-cutover notifications and sync replays but keeps later offline traffic', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const start = Date.now();
    store.setKv('history_start_ms', String(start), start);
    const authHandle = createSqliteAuthState(':memory:');
    const socket = new FakeBaileysSocket();
    const received: string[] = [];
    const wa = new BaileysAdapter({
      config: makeTestConfig(), store, log: new FakeLogSink().logger, authHandle,
      fetchVersion: async () => [2, 3000, 1], socketFactory: () => socket,
    });
    const noop = async () => {};
    wa.bindHooks({
      onMessage: async m => { received.push(m.messageId + (m.quoted?.text ?? '')); },
      onCall: noop, onParticipantsChanged: noop, onReconnect: noop, registerIdentities: () => {},
      processPendingLeaves: noop, drainTranscriptions: noop,
    });
    try {
      await wa.start();
      const message = (id: string, messageTimestamp?: number): WAMessage => ({
        key: { remoteJid: '5511999991111@s.whatsapp.net', id }, messageTimestamp,
        message: { extendedTextMessage: { text: 'new', contextInfo: {
          stanzaId: 'previous', quotedMessage: { conversation: 'purged' },
        } } },
      });
      socket.emit('messages.upsert', { type: 'notify', messages: [message('old', start - 1)] });
      socket.emit('messages.upsert', { type: 'append', messages: [
        message('old-sync', start - 2000), message('undated'), message('later', start + 1000),
      ] });
      await wa.waitForInFlight();
      assert.deepEqual(received, ['later']);
    } finally {
      await wa.stop();
      authHandle.close();
      db.close();
    }
  });

  it('runs BaileysAdapter in shadow mode end-to-end: 0 outgoing WA messages, LID auth, passive audio, call rejection, offline catch-up & loggedOut halt', async () => {
    const clock = new FakeClock('2026-12-09T15:00:00Z');
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const config = makeTestConfig({ WA_SHADOW_MODE: 'true', AUDIO_TRANSCRIPTION: 'eager' });
    const sink = new FakeLogSink({ clock });
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    llm.onTranscribe = async () => ({ text: 'Amostra pronta para embarque', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    const authHandle = createSqliteAuthState(':memory:');
    const sockets: FakeBaileysSocket[] = [];
    const qrs: string[] = [];

    const wa = new BaileysAdapter({
      config,
      store,
      log: sink.logger,
      clock,
      authHandle,
      fetchVersion: async () => [2, 3000, 1],
      socketFactory: (cfg) => {
        assert.equal(cfg.logger?.level, 'silent');
        assert.equal(cfg.logger?.child({ class: 'test' }).level, 'silent');
        const s = new FakeBaileysSocket();
        sockets.push(s);
        return s;
      },
      mediaDownloader: async () => Buffer.from([1, 2, 3, 4]),
      onQr: (qr) => qrs.push(qr),
    });

    const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
    wa.bindHooks({
      onMessage: (m) => engine.onMessage(m),
      onCall: (c) => engine.onCall(c),
      onParticipantsChanged: (id, p) => engine.onParticipantsChanged(id, p),
      onDisconnect: () => engine.onDisconnect(),
      onReconnect: () => engine.onReconnect(),
      registerIdentities: (refs) => engine.auth.registerIdentities(refs),
      processPendingLeaves: () => engine.processPendingLeaves(),
      drainTranscriptions: () => engine.drainTranscriptions(),
    });

    await wa.start();
    const sock = sockets[0]!;

    // Emit QR -> rendered via onQr
    sock.emit('connection.update', { qr: 'fake-qr-payload' });
    assert.deepEqual(qrs, ['fake-qr-payload']);
    assert.equal(wa.getPhase(), 'qr');

    // Open connection + configure authorized group with LID-only participant after learning mapping!
    const groupId = '1203630555@g.us';
    sock.groups.set(groupId, {
      id: groupId,
      subject: 'Despacho Santos',
      owner: undefined,
      participants: [
        { id: '999000111@lid' }, // bot
        { id: 'auth_lid_1@lid' }, // authorizer (LID only in metadata!)
        { id: '8613800138000@s.whatsapp.net' },
      ],
    });
    sock.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(wa.getPhase(), 'open');

    // Learn LID -> phone via Baileys v7 lid-mapping.update event!
    sock.emit('lid-mapping.update', { lid: 'auth_lid_1@lid', pn: '5511999991111@s.whatsapp.net' });

    // Incoming audio + mention in authorized group:
    // Audio is transcribed passively; mention runs engine, BUT shadow mode suppresses outgoing WhatsApp send!
    const tsSec = Math.floor(clock.now() / 1000) + 1;
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'm_aud_1', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec,
          message: { audioMessage: { seconds: 10, mimetype: 'audio/ogg; codecs=opus', ptt: true } },
        } as WAMessage,
        {
          key: { remoteJid: groupId, id: 'm_ask_1', fromMe: false, participant: 'auth_lid_1@lid' },
          pushName: 'Daniel',
          messageTimestamp: tsSec + 1,
          message: { extendedTextMessage: { text: '@SinoBridge', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(store.getChat(groupId)?.name, 'Despacho Santos', 'group subject must be persisted on first evaluation');
    assert.equal(llm.respondCalls[0]?.chatName, 'Despacho Santos');
    assert.equal(store.getMessageByWaId(groupId, 'm_aud_1')?.transcript, 'Amostra pronta para embarque');
    assert.equal(store.getMessageByWaId(groupId, 'm_aud_1')?.mediaRef, null);
    assert.equal(sock.sent.length, 0, 'shadow mode must send 0 real WhatsApp messages');

    // Offline catch-up ('append') with a mention must be stored silently and NEVER invoke respond!
    const respondCountBeforeOffline = llm.respondCalls.length;
    sock.emit('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: groupId, id: 'm_off_1', fromMe: false, participant: 'auth_lid_1@lid' },
          pushName: 'Daniel',
          messageTimestamp: tsSec - 30,
          message: { extendedTextMessage: { text: '@SinoBridge mensagem antiga', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(store.getMessageByWaId(groupId, 'm_off_1'));
    assert.equal(llm.respondCalls.length, respondCountBeforeOffline, 'offline catch-up triggers must not invoke LLM');

    // Incoming video group call -> rejected automatically!
    sock.emit('call', [
      { id: 'c_99', chatId: groupId, from: '8613800138000@s.whatsapp.net', isGroup: true, isVideo: true, status: 'offer', offline: false, date: new Date() },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sock.rejectedCalls, [{ callId: 'c_99', callFrom: '8613800138000@s.whatsapp.net' }]);

    // Last authorizer leaves group -> group immediately stops being active!
    sock.groups.set(groupId, {
      id: groupId,
      subject: 'Despacho Santos',
      owner: undefined,
      participants: [{ id: '999000111@lid' }, { id: '8613800138000@s.whatsapp.net' }],
    });
    sock.emit('group-participants.update', {
      id: groupId,
      author: 'auth_lid_1@lid',
      participants: [{ id: 'auth_lid_1@lid' }],
      action: 'remove',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getChat(groupId)?.status, 'pending_leave');

    // Logged out (401) transitions cleanly to logged_out and does NOT reconnect.
    sock.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } as never, date: new Date() },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(wa.getPhase(), 'logged_out');
    assert.equal(sockets.length, 1);

    await wa.stop();
    authHandle.close();
    db.close();
  });

  it('recovers pending audio across restarts via persisted metadata, isolates shadow replies from real history, resolves native LID/PN, and handles remove+promote', async () => {
    const clock = new FakeClock('2026-12-09T16:00:00Z');
    const db = openDatabase(':memory:');
    const store = new Store(db);
    // Exact number as recognized by WhatsApp (no implicit 9th-digit rewriting).
    const config = makeTestConfig({
      AUTHORIZED_NUMBERS: '554188881111',
      WA_SHADOW_MODE: 'true',
      AUDIO_TRANSCRIPTION: 'eager',
    });
    const sink = new FakeLogSink({ clock });
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    const authHandle = createSqliteAuthState(':memory:');
    const groupId = '1203630777@g.us';

    let downloadCount = 0;
    let fail503 = true;
    llm.onTranscribe = async () => {
      if (fail503) {
        throw new LlmError('Gemini server error (503): Service Unavailable', { retryable: true, possiblyBilled: true });
      }
      return { text: 'Áudio recuperado após reinício', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 20 } };
    };

    const bootInstance = async () => {
      const sockets: FakeBaileysSocket[] = [];
      const wa = new BaileysAdapter({
        config,
        store,
        log: sink.logger,
        clock,
        authHandle,
        fetchVersion: async () => [2, 3000, 1],
        socketFactory: () => {
          const s = new FakeBaileysSocket();
          s.lidPnMap.set('owner_lid@lid', '554188881111:0@s.whatsapp.net');
          s.groups.set(groupId, {
            id: groupId,
            subject: 'Comex Paraná',
            owner: undefined,
            participants: [
              { id: '999000111@lid' },
              { id: 'owner_lid@lid' }, // resolved via native signalRepository.lidMapping
              { id: '8613800138000@s.whatsapp.net' },
            ],
          });
          sockets.push(s);
          return s;
        },
        mediaDownloader: async (raw) => {
          downloadCount++;
          assert.ok(raw.message?.audioMessage?.directPath, 'persisted download metadata must be restored');
          return Buffer.from([5, 6, 7, 8]);
        },
      });
      const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
      wa.bindHooks({
        onMessage: (m) => engine.onMessage(m),
        onCall: (c) => engine.onCall(c),
        onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
        onDisconnect: () => engine.onDisconnect(),
        onReconnect: () => engine.onReconnect(),
        registerIdentities: (refs) => engine.auth.registerIdentities(refs),
        processPendingLeaves: () => engine.processPendingLeaves(),
        drainTranscriptions: () => engine.drainTranscriptions(),
      });
      await wa.start();
      const sock = sockets[0]!;
      sock.emit('connection.update', { connection: 'open' });
      await new Promise((r) => setTimeout(r, 15));
      return { wa, engine, sock };
    };

    // --- Session 1: audio hits 503 + shadow reply runs ---
    const s1 = await bootInstance();
    const tsSec = Math.floor(clock.now() / 1000) + 1;
    s1.sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'aud_503', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec,
          message: {
            audioMessage: {
              seconds: 10,
              mimetype: 'audio/ogg; codecs=opus',
              directPath: '/v/t62.7117-24/sample',
              mediaKey: new Uint8Array([1, 2, 3, 4]),
              ptt: true,
            },
          },
        } as WAMessage,
        {
          key: { remoteJid: groupId, id: 'ask_shadow_1', fromMe: false, participant: 'owner_lid@lid' },
          pushName: 'Daniel',
          messageTimestamp: tsSec + 1,
          message: { extendedTextMessage: { text: '@SinoBridge explica o contexto', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(store.getChat(groupId)?.status, 'active');
    assert.equal(downloadCount, 1);
    const pendingAudio = store.getMessageByWaId(groupId, 'aud_503');
    assert.equal(pendingAudio?.transcriptStatus, 'pending');
    assert.ok(pendingAudio?.mediaRef?.startsWith('{'), 'minimal download metadata must be persisted in media_ref');
    // Shadow mode must NOT store simulated bot replies in real conversation history!
    const botRows = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE is_bot = 1').get() as { c: number };
    assert.equal(botRows.c, 0, 'shadow replies must never contaminate real messages table');
    await s1.wa.stop();

    // --- Session 2 (full process restart with empty RAM cache): recovers pending audio cleanly! ---
    clock.advance(35_000);
    fail503 = false;
    const s2 = await bootInstance();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(downloadCount, 2);
    const recovered = store.getMessageByWaId(groupId, 'aud_503');
    assert.equal(recovered?.transcriptStatus, 'done');
    assert.equal(recovered?.transcript, 'Áudio recuperado após reinício');
    assert.equal(recovered?.mediaRef, null, 'temporary download metadata must be purged once done');

    // Last authorizer leaves: remove + promote back-to-back while groupMetadata is STILL stale -> revoked immediately!
    s2.sock.emit('group-participants.update', {
      id: groupId,
      author: 'owner_lid@lid',
      participants: [{ id: 'owner_lid@lid' }],
      action: 'remove',
    });
    s2.sock.emit('group-participants.update', {
      id: groupId,
      author: 'owner_lid@lid',
      participants: [{ id: '8613800138000@s.whatsapp.net' }],
      action: 'promote',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getChat(groupId)?.status, 'pending_leave');

    // Subsequent message in revoked group is ignored and NOT stored.
    const respondBefore = llm.respondCalls.length;
    s2.sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'after_leave_1', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: Math.floor(clock.now() / 1000) + 1,
          message: { extendedTextMessage: { text: '@SinoBridge 你还在吗？', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getMessageByWaId(groupId, 'after_leave_1'), null);
    assert.equal(llm.respondCalls.length, respondBefore);

    await s2.wa.stop();
    authHandle.close();
    db.close();
  });

  it('invalidates authorization on disconnect and stops new inbound traffic during graceful shutdown while letting in-flight replies send', async () => {
    const clock = new FakeClock('2026-12-09T17:00:00Z');
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const config = makeTestConfig({ WA_SHADOW_MODE: 'false', AUDIO_TRANSCRIPTION: 'eager' });
    const sink = new FakeLogSink({ clock });
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    const authHandle = createSqliteAuthState(':memory:');
    const groupId = '1203630888@g.us';

    const sockets: FakeBaileysSocket[] = [];
    const wa = new BaileysAdapter({
      config,
      store,
      log: sink.logger,
      clock,
      authHandle,
      fetchVersion: async () => [2, 3000, 1],
      socketFactory: () => {
        const s = new FakeBaileysSocket();
        s.groups.set(groupId, {
          id: groupId,
          subject: 'Grupo Shutdown',
          owner: undefined,
          participants: [
            { id: '999000111@lid' },
            { id: '5511999991111@s.whatsapp.net' },
            { id: '8613800138000@s.whatsapp.net' },
          ],
        });
        sockets.push(s);
        return s;
      },
    });

    const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
    wa.bindHooks({
      onMessage: (m) => engine.onMessage(m),
      onCall: (c) => engine.onCall(c),
      onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
      onDisconnect: () => engine.onDisconnect(),
      onReconnect: () => engine.onReconnect(),
      registerIdentities: (refs) => engine.auth.registerIdentities(refs),
      processPendingLeaves: () => engine.processPendingLeaves(),
      drainTranscriptions: () => engine.drainTranscriptions(),
    });

    await wa.start();
    const sock = sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(wa.isConnected(), true);

    // 1. In-flight request aborted immediately if socket disconnects mid-LLM!
    let releaseLlm!: () => void;
    let llmStarted = new Promise<void>((res) => {
      llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => {
          releaseLlm = r;
        });
        return { text: 'Não enviar após desconexão', usage: { inputTokens: 100, outputTokens: 20 } };
      };
    });

    const tsSec = Math.floor(clock.now() / 1000) + 1;
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'disc_1', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec,
          message: { extendedTextMessage: { text: '@SinoBridge oi', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await llmStarted;
    assert.equal(store.getChat(groupId)?.status, 'active');

    sock.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost } } as never, date: new Date() },
    });
    assert.equal(wa.isConnected(), false);
    assert.equal(store.getChat(groupId)?.evaluatedAt, null, 'disconnect must invalidate active groups');
    releaseLlm();
    await wa.waitForInFlight();
    assert.equal(sock.sent.length, 0, 'must not send reply after disconnect');

    // Reconnect re-validates group.
    sock.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(wa.isConnected(), true);
    assert.notEqual(store.getChat(groupId)?.evaluatedAt, null);

    // 2. Graceful shutdown: stopReceiving blocks new messages/calls while letting in-flight reply send over open socket!
    llmStarted = new Promise<void>((res) => {
      llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => {
          releaseLlm = r;
        });
        return { text: 'Resposta concluída no dreno', usage: { inputTokens: 100, outputTokens: 20 } };
      };
    });

    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'shut_ok_1', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec + 5,
          message: { extendedTextMessage: { text: '@SinoBridge antes do shutdown', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await llmStarted;

    // Begin graceful shutdown sequence (exact same order as main.ts).
    wa.stopReceiving();
    engine.beginShutdown();

    // New message and call arriving AFTER stopReceiving must be ignored completely!
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'shut_ignored_2', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec + 6,
          message: { extendedTextMessage: { text: '@SinoBridge durante shutdown', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    sock.emit('call', [
      { id: 'c_shut', chatId: groupId, from: '8613800138000@s.whatsapp.net', isGroup: true, isVideo: false, status: 'offer', offline: false, date: new Date() },
    ]);

    // Release in-flight Gemini call -> reply MUST succeed over still-open socket!
    releaseLlm();
    await wa.waitForInFlight();
    await engine.flushBatches();
    await wa.waitForInFlight();
    await wa.stop();

    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0]?.text, 'Resposta concluída no dreno');
    assert.equal(store.getMessageByWaId(groupId, 'shut_ignored_2'), null, 'messages arriving after stopReceiving must not be ingested');
    assert.equal(sock.rejectedCalls.length, 0, 'calls arriving after stopReceiving must not be handled');
    assert.equal(wa.getPhase(), 'stopped');

    authHandle.close();
    db.close();
  });

  it('reactivates group immediately when authorizer rejoins (even with stale metadata & LID-only add) and ignores post-leave bot removal', async () => {
    const clock = new FakeClock('2026-12-09T18:00:00Z');
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const config = makeTestConfig({ BOT_NAME: 'ICEstente', WA_SHADOW_MODE: 'true', LEAVE_CONFIRM_DELAY_MS: '600000' });
    const sink = new FakeLogSink({ clock });
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    const authHandle = createSqliteAuthState(':memory:');
    const groupId = '1203630999@g.us';

    const sockets: FakeBaileysSocket[] = [];
    let metadataCalls = 0;
    const wa = new BaileysAdapter({
      config,
      store,
      log: sink.logger,
      clock,
      authHandle,
      fetchVersion: async () => [2, 3000, 1],
      socketFactory: () => {
        const s = new FakeBaileysSocket();
        s.lidPnMap.set('rejoin_auth@lid', '5511999991111:0@s.whatsapp.net');
        s.groups.set(groupId, {
          id: groupId,
          subject: 'Grupo Reingresso',
          owner: undefined,
          participants: [
            { id: '999000111@lid' },
            { id: 'rejoin_auth@lid' },
            { id: '8613800138000@s.whatsapp.net' },
          ],
        });
        const origMeta = s.groupMetadata.bind(s);
        s.groupMetadata = async (jid: string) => {
          metadataCalls++;
          return origMeta(jid);
        };
        sockets.push(s);
        return s;
      },
    });

    const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
    wa.bindHooks({
      onMessage: (m) => engine.onMessage(m),
      onCall: (c) => engine.onCall(c),
      onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
      onDisconnect: () => engine.onDisconnect(),
      onReconnect: () => engine.onReconnect(),
      registerIdentities: (refs) => engine.auth.registerIdentities(refs),
      processPendingLeaves: () => engine.processPendingLeaves(),
      drainTranscriptions: () => engine.drainTranscriptions(),
    });

    await wa.start();
    const sock = sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });
    await new Promise((r) => setTimeout(r, 15));

    // Initial message activates the group.
    const tsSec = Math.floor(clock.now() / 1000) + 1;
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'm_init', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec,
          message: { conversation: '大家好' },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getChat(groupId)?.status, 'active');

    // Authorizer leaves -> pending_leave.
    sock.groups.set(groupId, {
      id: groupId,
      subject: 'Grupo Reingresso',
      owner: undefined,
      participants: [{ id: '999000111@lid' }, { id: '8613800138000@s.whatsapp.net' }],
    });
    sock.emit('group-participants.update', {
      id: groupId,
      author: 'rejoin_auth@lid',
      participants: [{ id: 'rejoin_auth@lid' }],
      action: 'remove',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getChat(groupId)?.status, 'pending_leave');

    // Authorizer rejoins while sock.groupMetadata is STILL stale (does NOT list rejoin_auth@lid yet!).
    sock.emit('group-participants.update', {
      id: groupId,
      author: '8613800138000@s.whatsapp.net',
      participants: [{ id: 'rejoin_auth@lid' }],
      action: 'add',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.getChat(groupId)?.status, 'active', 're-adding authorizer must restore active immediately');

    // Non-authorizer participant immediately gets a response WITHOUT any message from the authorizer!
    sock.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: groupId, id: 'm_after_rejoin', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
          pushName: 'Wei',
          messageTimestamp: tsSec + 5,
          message: { extendedTextMessage: { text: '@ICEstente 解释一下', contextInfo: { mentionedJid: ['999000111@lid'] } } },
        } as WAMessage,
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(llm.respondCalls.length, 1, 'non-authorizer must resume getting service immediately after authorizer rejoins');

    // Authorizer leaves again, 10 minutes pass -> bot leaves group (`left`).
    sock.emit('group-participants.update', {
      id: groupId,
      author: 'rejoin_auth@lid',
      participants: [{ id: 'rejoin_auth@lid' }],
      action: 'remove',
    });
    await new Promise((r) => setTimeout(r, 20));
    clock.advance(601_000);
    await engine.processPendingLeaves();
    assert.equal(store.getChat(groupId)?.status, 'left');
    assert.deepEqual(sock.left, [groupId]);

    // WhatsApp emits the bot's own removal after leaveGroup (and groupMetadata would throw forbidden).
    sock.groups.delete(groupId);
    const callsBeforeBotRemove = metadataCalls;
    sock.emit('group-participants.update', {
      id: groupId,
      author: '999000111@lid',
      participants: [{ id: '999000111@lid' }],
      action: 'remove',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(metadataCalls, callsBeforeBotRemove, 'must not call groupMetadata after bot left');
    assert.equal(store.getChat(groupId)?.status, 'left', 'status must remain left, never flip to suspended');

    await wa.stop();
    authHandle.close();
    db.close();
  });

  it('sends automatic pt-BR group intro on bot add only when authorized and respects shadow mode', async () => {
    const clock = new FakeClock('2026-12-09T19:00:00Z');
    const groupId = '1203630123@g.us';

    for (const shadow of [true, false]) {
      const db = openDatabase(':memory:');
      const store = new Store(db);
      const config = makeTestConfig({ BOT_NAME: 'ICEstente', WA_SHADOW_MODE: String(shadow) });
      const sink = new FakeLogSink({ clock });
      const budget = new BudgetLedger(':memory:');
      const llm = new FakeLlm();
      const authHandle = createSqliteAuthState(':memory:');
      const sockets: FakeBaileysSocket[] = [];

      const wa = new BaileysAdapter({
        config, store, log: sink.logger, clock, authHandle,
        fetchVersion: async () => [2, 3000, 1],
        socketFactory: () => {
          const s = new FakeBaileysSocket();
          s.groups.set(groupId, {
            id: groupId, subject: 'Grupo Intro', owner: undefined,
            participants: [
              { id: '999000111@lid' },
              { id: '5511999991111@s.whatsapp.net' },
            ],
          });
          sockets.push(s);
          return s;
        },
      });
      const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
      wa.bindHooks({
        onMessage: (m) => engine.onMessage(m),
        onCall: (c) => engine.onCall(c),
        onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
        onDisconnect: () => engine.onDisconnect(),
        onReconnect: () => engine.onReconnect(),
        registerIdentities: (refs) => engine.auth.registerIdentities(refs),
        processPendingLeaves: () => engine.processPendingLeaves(),
        drainTranscriptions: () => engine.drainTranscriptions(),
      });

      await wa.start();
      const sock = sockets[0]!;
      sock.emit('connection.update', { connection: 'open' });
      await new Promise((r) => setTimeout(r, 15));

      sock.emit('group-participants.update', {
        id: groupId,
        author: '5511999991111@s.whatsapp.net',
        participants: [{ id: '999000111@lid' }],
        action: 'add',
      });
      await wa.waitForInFlight();
      await engine.flushBatches();

      assert.equal(store.getChat(groupId)?.status, 'active');
      if (shadow) {
        assert.equal(sock.sent.length, 0, 'shadow mode must suppress automatic group intro');
        assert.ok(sink.entries().some((e) => e.event === 'wa.shadow_suppressed_send'));
      } else {
        assert.equal(sock.sent.length, 1);
        assert.match(sock.sent[0]!.text, /@ICEstente help/);
      }

      await wa.stop();
      authHandle.close();
      db.close();
    }
  });

  it('aborts streamed Baileys media downloads immediately on exceeding 6 MB / 12 MB caps without reliable metadata size', async () => {
    const clock = new FakeClock('2026-12-18T15:00:00Z');
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const config = makeTestConfig({ BOT_NAME: 'ICEstente', WA_SHADOW_MODE: 'false' });
    const sink = new FakeLogSink({ clock });
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    const authHandle = createSqliteAuthState(':memory:');
    const groupId = '1203630444@g.us';

    const chunkSize = 1024 * 1024; // 1 MB per streamed chunk
    const stats = new Map<string, { yielded: number; totalChunks: number; aborted: boolean; destroyed: boolean }>();
    const sockets: FakeBaileysSocket[] = [];

    const wa = new BaileysAdapter({
      config,
      store,
      log: sink.logger,
      clock,
      authHandle,
      fetchVersion: async () => [2, 3000, 1],
      socketFactory: () => {
        const s = new FakeBaileysSocket();
        s.groups.set(groupId, {
          id: groupId,
          subject: 'Grupo Mídia',
          owner: undefined,
          participants: [
            { id: '999000111@lid' },
            { id: '5511999991111@s.whatsapp.net' },
            { id: '8613800138000@s.whatsapp.net' },
          ],
        });
        sockets.push(s);
        return s;
      },
      mediaDownloader: async (raw, _sock, opts) => {
        const id = raw.key.id ?? 'unknown';
        const totalChunks = raw.message?.imageMessage ? 10 : 16; // 10 MB image (>6 MB) or 16 MB PDF (>12 MB)
        const entry = { yielded: 0, totalChunks, aborted: false, destroyed: false };
        stats.set(id, entry);
        opts?.signal?.addEventListener('abort', () => {
          entry.aborted = true;
        });

        let sent = 0;
        const stream = new Readable({
          read() {
            if (sent >= totalChunks) {
              this.push(null);
              return;
            }
            sent++;
            entry.yielded = sent;
            this.push(Buffer.alloc(chunkSize, sent));
          },
          destroy(err, cb) {
            entry.destroyed = true;
            cb(err);
          },
        });
        return stream;
      },
    });

    const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
    wa.bindHooks({
      onMessage: (m) => engine.onMessage(m),
      onCall: (c) => engine.onCall(c),
      onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
      onDisconnect: () => engine.onDisconnect(),
      onReconnect: () => engine.onReconnect(),
      registerIdentities: (refs) => engine.auth.registerIdentities(refs),
      processPendingLeaves: () => engine.processPendingLeaves(),
      drainTranscriptions: () => engine.drainTranscriptions(),
    });

    try {
      await wa.start();
      const sock = sockets[0]!;
      sock.emit('connection.update', { connection: 'open' });
      await new Promise((r) => setTimeout(r, 15));

      const tsSec = Math.floor(clock.now() / 1000) + 1;
      // 1. Image with omitted fileLength (actual stream = 10 MB) -> must abort right after crossing 6 MB!
      // 2. PDF with understated fileLength=2048 (actual stream = 16 MB) -> must abort right after crossing 12 MB!
      sock.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: groupId, id: 'stream_big_img', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
            pushName: 'Wei',
            messageTimestamp: tsSec,
            message: {
              imageMessage: {
                mimetype: 'image/jpeg',
                directPath: '/v/stream_img',
                mediaKey: new Uint8Array([1, 2, 3]),
              },
            },
          } as unknown as WAMessage,
          {
            key: { remoteJid: groupId, id: 'ask_stream_img', fromMe: false, participant: '5511999991111@s.whatsapp.net' },
            pushName: 'Daniel',
            messageTimestamp: tsSec + 1,
            message: {
              extendedTextMessage: {
                text: '@ICEstente',
                contextInfo: { mentionedJid: ['999000111@lid'], stanzaId: 'stream_big_img', quotedMessage: { imageMessage: {} } },
              },
            },
          } as unknown as WAMessage,
          {
            key: { remoteJid: groupId, id: 'stream_big_pdf', fromMe: false, participant: '8613800138000@s.whatsapp.net' },
            pushName: 'Wei',
            messageTimestamp: tsSec + 2,
            message: {
              documentMessage: {
                mimetype: 'application/pdf',
                fileName: 'Relatorio_Realmente_Grande.pdf',
                fileLength: 2048,
                directPath: '/v/stream_pdf',
                mediaKey: new Uint8Array([4, 5, 6]),
              },
            },
          } as unknown as WAMessage,
          {
            key: { remoteJid: groupId, id: 'ask_stream_pdf', fromMe: false, participant: '5511999991111@s.whatsapp.net' },
            pushName: 'Daniel',
            messageTimestamp: tsSec + 3,
            message: {
              extendedTextMessage: {
                text: '@ICEstente',
                contextInfo: { mentionedJid: ['999000111@lid'], stanzaId: 'stream_big_pdf', quotedMessage: { documentMessage: {} } },
              },
            },
          } as unknown as WAMessage,
        ],
      });

      await wa.waitForInFlight();
      await engine.flushBatches();

      const imgStat = stats.get('stream_big_img')!;
      assert.ok(imgStat);
      assert.equal(imgStat.aborted, true, 'image download signal must be aborted on cap breach');
      assert.equal(imgStat.destroyed, true, 'image stream must be destroyed immediately');
      assert.ok(imgStat.yielded < imgStat.totalChunks, `image stream must stop early (${imgStat.yielded}/${imgStat.totalChunks})`);

      const pdfStat = stats.get('stream_big_pdf')!;
      assert.ok(pdfStat);
      assert.equal(pdfStat.aborted, true, 'PDF download signal must be aborted on cap breach');
      assert.equal(pdfStat.destroyed, true, 'PDF stream must be destroyed immediately');
      assert.ok(pdfStat.yielded < pdfStat.totalChunks, `PDF stream must stop early (${pdfStat.yielded}/${pdfStat.totalChunks})`);

      const imgRow = store.getMessageByWaId(groupId, 'stream_big_img')!;
      assert.equal(imgRow.mediaStatus, 'skipped');
      assert.equal(imgRow.mediaRef, null, 'media_ref must be discarded after oversized stream abort');
      assert.ok((imgRow.mediaBytes ?? 0) > MAX_IMAGE_BYTES);

      const pdfRow = store.getMessageByWaId(groupId, 'stream_big_pdf')!;
      assert.equal(pdfRow.mediaStatus, 'skipped');
      assert.equal(pdfRow.mediaRef, null, 'media_ref must be discarded after oversized stream abort');
      assert.ok((pdfRow.mediaBytes ?? 0) > MAX_DOCUMENT_BYTES);

      assert.equal(llm.extractMediaCalls.length, 0);
      assert.equal(llm.respondCalls.length, 0);
      assert.equal(sock.sent.length, 2);
      assert.match(sock.sent[0]!.text, /6 MB/);
      assert.match(sock.sent[1]!.text, /12 MB/);
    } finally {
      await wa.stop();
      authHandle.close();
      db.close();
    }
  });
});
