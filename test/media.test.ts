import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import { LlmError } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../src/budget/pricing.ts';
import { classifyMediaAttachment, decodeTextMedia, MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from '../src/domain/media.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { buildFtsQuery } from '../src/memory/search.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, FakeLlm, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

const ICE = '5511999992222@s.whatsapp.net';
const AUTH = '5511999991111@s.whatsapp.net';

function setupMedia(envOverrides: Record<string, string | undefined> = {}) {
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const clock = new FakeClock('2026-12-18T14:00:00Z');
  const wa = new FakeWhatsApp();
  wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
  const llm = new FakeLlm();
  const config = makeTestConfig({ BOT_NAME: 'ICEstente', ICE_ID: '5511999992222', ...envOverrides });
  const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const sink = new FakeLogSink({ logMessageContent: config.logMessageContent, clock });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });

  const groupId = '1203630500@g.us';
  wa.groups.set(groupId, [
    { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' },
    { jid: AUTH, phone: '5511999991111' },
    { jid: ICE, phone: '5511999992222' },
    { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
  ]);
  wa.groupNames.set(groupId, 'Operações');
  return { db, store, clock, wa, llm, config, budget, sink, engine, groupId };
}

function grpMsg(groupId: string, overrides: Partial<InboundMessage>): InboundMessage {
  return {
    chatId: groupId,
    chatType: 'group',
    chatName: 'Operações',
    messageId: `m_${Math.random().toString(36).slice(2, 8)}`,
    sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    senderName: 'Wei',
    timestamp: Date.parse('2026-12-18T14:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

function dmIceMsg(id: string, overrides: Partial<InboundMessage>): InboundMessage {
  return {
    chatId: ICE,
    chatType: 'direct',
    messageId: id,
    sender: { jid: ICE, phone: '5511999992222' },
    senderName: 'ICE',
    timestamp: Date.parse('2026-12-18T14:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('Stage 1 media extraction & contextual selection (offline)', () => {
  it('enforces 6 MB image and 12 MB document caps, normalizes generic MIMEs, and truncates CSV/TXT safely', () => {
    // Images: jpeg/png/webp <= 6 MB accepted; > 6 MB rejected; gif rejected.
    assert.equal(classifyMediaAttachment('image', 'image/jpeg', undefined, MAX_IMAGE_BYTES).supported, true);
    assert.deepEqual(classifyMediaAttachment('image', 'image/webp', undefined, MAX_IMAGE_BYTES + 1), {
      supported: false, reason: 'too_large', maxMb: 6, mimeType: 'image/webp',
    });
    assert.equal(classifyMediaAttachment('image', 'image/gif', undefined, 1024).supported, false);

    // Documents: .xlsx / .docx with generic application/octet-stream normalize to official OOXML MIME.
    const xlsx = classifyMediaAttachment('document', 'application/octet-stream', 'Planilha_Fretes.xlsx', MAX_DOCUMENT_BYTES);
    assert.equal(xlsx.supported, true);
    if (xlsx.supported) {
      assert.equal(xlsx.spec.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.equal(xlsx.spec.delivery, 'inline');
    }
    const docx = classifyMediaAttachment('document', 'application/octet-stream', 'Contrato.docx', 50_000);
    assert.equal(docx.supported, true);
    if (docx.supported) {
      assert.equal(docx.spec.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      assert.equal(docx.spec.delivery, 'inline');
    }
    const csv = classifyMediaAttachment('document', 'application/octet-stream', 'lista.csv', 4096);
    assert.equal(csv.supported, true);
    if (csv.supported) {
      assert.equal(csv.spec.mimeType, 'text/csv');
      assert.equal(csv.spec.delivery, 'text');
    }
    const bigPdf = classifyMediaAttachment('document', 'application/pdf', 'grande.pdf', MAX_DOCUMENT_BYTES + 1);
    assert.deepEqual(bigPdf, { supported: false, reason: 'too_large', maxMb: 12, mimeType: 'application/pdf' });
    assert.equal(classifyMediaAttachment('document', 'application/zip', 'arquivo.zip', 1000).supported, false);

    // Safe UTF-8 truncation by lines and characters + NUL-byte corruption rejection.
    const manyLines = Array.from({ length: 120 }, (_, i) => `linha_${i + 1},valor_${i + 1}`).join('\n');
    const lineCut = decodeTextMedia(new TextEncoder().encode(`\uFEFF${manyLines}`), { maxLines: 10, maxChars: 10_000 });
    assert.equal(lineCut.corrupted, false);
    assert.equal(lineCut.truncated, true);
    assert.equal(lineCut.keptLines, 10);
    assert.equal(lineCut.totalLines, 120);
    assert.ok(lineCut.text.startsWith('linha_1,'));

    const charCut = decodeTextMedia(new TextEncoder().encode('abcdefghij'.repeat(20)), { maxLines: 100, maxChars: 25 });
    assert.equal(charCut.truncated, true);
    assert.equal(charCut.keptChars, 25);

    const corrupt = decodeTextMedia(new Uint8Array([65, 66, 0, 67]));
    assert.equal(corrupt.corrupted, true);
  });

  it('rejects oversized files via metadata with 0 downloads and handles .xlsx/.docx generic MIME, .csv truncation, SHA-256 cache, and caption+extract preservation', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupMedia();

    // 1. Oversized image (7 MB) and oversized PDF (13 MB) rejected deterministically WITHOUT downloading!
    const rBigImg = await engine.onMessage(dmIceMsg('big_img', {
      kind: 'image',
      media: { mimeType: 'image/jpeg', fileBytes: 7 * 1024 * 1024, mediaRef: 'should_never_download_img' },
      timestamp: clock.now(),
    }));
    assert.equal(rBigImg.status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /6 MB/);
    const rBigPdf = await engine.onMessage(dmIceMsg('big_pdf', {
      kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Catalogo_Gigante.pdf', fileBytes: 13 * 1024 * 1024, mediaRef: 'should_never_download_pdf' },
      timestamp: clock.now() + 1000,
    }));
    assert.equal(rBigPdf.status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /12 MB/);
    assert.equal(wa.mediaDownloadCalls, 0, 'oversized files must never be downloaded');
    assert.equal(llm.extractMediaCalls.length, 0);
    assert.equal(llm.respondCalls.length, 0);

    // 2. Group arrival: 0 passive downloads; fileName + caption indexed in FTS BEFORE opening!
    const xlsxBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    wa.mediaFiles.set('ref_xlsx', { bytes: xlsxBytes, mimeType: 'application/octet-stream' });
    const silentXlsx = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_xlsx',
      kind: 'document',
      text: 'Tabela revisada do despacho',
      media: { mimeType: 'application/octet-stream', fileName: 'Custos_Embarque_14.xlsx', fileBytes: xlsxBytes.byteLength, mediaRef: 'ref_xlsx' },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(silentXlsx.status, 'stored_silent');
    assert.equal(wa.mediaDownloadCalls, 0, 'arrival in group must perform 0 passive downloads');
    const ftsBefore = store.search(groupId, buildFtsQuery(['Custos', 'Embarque'])!, 5);
    assert.equal(ftsBefore[0]?.waId, 'g_xlsx', 'unopened document fileName must be searchable via FTS');
    assert.equal(store.getMessageByWaId(groupId, 'g_xlsx')?.mediaStatus, 'none');

    // 3. Lone @ICEstente right after the document extracts it directly via gemini-4-neon with normalized OOXML MIME!
    llm.onExtractMedia = async () => ({
      extract: 'Tipo: Planilha XLSX\nValores/Itens: Frete marítimo US$ 4.850 · Embarque 28/12',
      usage: { inputTokens: 1200, outputTokens: 150, thoughtsTokens: 40 },
    });
    const rLone = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_lone_after_xlsx',
      sender: { jid: AUTH, phone: '5511999991111' },
      senderName: 'Daniel',
      text: '@ICEstente',
      timestamp: clock.now() + 3000,
    }));
    assert.equal(rLone.status, 'replied');
    assert.equal(llm.extractMediaCalls.length, 1);
    assert.equal(llm.extractMediaCalls[0]?.model, GEMINI_MEDIA_MODEL);
    assert.equal(llm.extractMediaCalls[0]?.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.ok(llm.extractMediaCalls[0]?.data);

    // Caption AND extracted content are both preserved in DB, respond prompt, FTS, and memory consolidation!
    const storedXlsx = store.getMessageByWaId(groupId, 'g_xlsx')!;
    assert.equal(storedXlsx.text, 'Tabela revisada do despacho', 'caption must never be overwritten');
    assert.equal(storedXlsx.mediaName, 'Custos_Embarque_14.xlsx');
    assert.ok(storedXlsx.mediaExtract?.includes('US$ 4.850'));
    assert.equal(storedXlsx.mediaStatus, 'done');
    assert.equal(storedXlsx.mediaRef, null, 'media_ref must be cleared after success');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.text, 'Tabela revisada do despacho');
    assert.ok(llm.respondCalls.at(-1)?.targets[0]?.mediaExtract?.includes('US$ 4.850'));
    assert.equal(store.search(groupId, buildFtsQuery(['maritimo'])!, 5)[0]?.waId, 'g_xlsx', 'extracted text must be searchable via FTS');
    assert.equal(store.search(groupId, buildFtsQuery(['despacho'])!, 5)[0]?.waId, 'g_xlsx', 'original caption must remain searchable via FTS');
    await engine.memory.idle();
    const memMsg = llm.consolidateCalls.at(-1)?.messages.find((m) => m.waId === 'g_xlsx');
    assert.equal(memMsg?.text, 'Tabela revisada do despacho');
    assert.ok(memMsg?.mediaExtract?.includes('US$ 4.850'));

    // 4. .docx with generic application/octet-stream normalizes MIME to official OOXML Word MIME on neon!
    const docxBytes = new Uint8Array([80, 75, 3, 4, 9, 8, 7]);
    wa.mediaFiles.set('ref_docx', { bytes: docxBytes, mimeType: 'application/octet-stream' });
    const rDocx = await engine.onMessage(dmIceMsg('dm_docx', {
      kind: 'document',
      text: 'Confere a cláusula 3',
      media: { mimeType: 'application/octet-stream', fileName: 'Contrato_Fornecedor.docx', fileBytes: docxBytes.byteLength, mediaRef: 'ref_docx' },
      timestamp: clock.now() + 3500,
    }));
    assert.equal(rDocx.status, 'replied');
    assert.equal(llm.extractMediaCalls.at(-1)?.model, GEMINI_MEDIA_MODEL);
    assert.equal(
      llm.extractMediaCalls.at(-1)?.mimeType,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );

    // 5. SHA-256 cache reuse at 0 cost when identical bytes are sent again!
    wa.mediaFiles.set('ref_xlsx_dup', { bytes: xlsxBytes, mimeType: 'application/octet-stream' });
    const callsBeforeDup = llm.extractMediaCalls.length;
    const rDup = await engine.onMessage(dmIceMsg('dm_xlsx_dup', {
      kind: 'document',
      isForwarded: true,
      media: { mimeType: 'application/octet-stream', fileName: 'Copia.xlsx', fileBytes: xlsxBytes.byteLength, mediaRef: 'ref_xlsx_dup' },
      timestamp: clock.now() + 4000,
    }));
    assert.equal(rDup.status, 'replied');
    assert.equal(llm.extractMediaCalls.length, callsBeforeDup, 'identical SHA-256 bytes must reuse extraction at 0 LLM cost');
    assert.equal(store.getMessageByWaId(ICE, 'dm_xlsx_dup')?.mediaRef, null);
    assert.ok(store.getMessageByWaId(ICE, 'dm_xlsx_dup')?.mediaExtract?.includes('US$ 4.850'));

    // 5. .csv sent as truncated UTF-8 textContent (not inlineData) to gemini-4-neon.
    const bigCsv = Array.from({ length: 800 }, (_, i) => `SKU-${i + 1},Produto ${i + 1},${(i + 1) * 10}`).join('\n');
    const csvBytes = new TextEncoder().encode(bigCsv);
    wa.mediaFiles.set('ref_csv', { bytes: csvBytes, mimeType: 'application/octet-stream' });
    const rCsv = await engine.onMessage(dmIceMsg('dm_csv', {
      kind: 'document',
      text: 'Qual o total dos itens?',
      media: { mimeType: 'application/octet-stream', fileName: 'Relatorio_Itens.csv', fileBytes: csvBytes.byteLength, mediaRef: 'ref_csv' },
      timestamp: clock.now() + 5000,
    }));
    assert.equal(rCsv.status, 'replied');
    const csvCall = llm.extractMediaCalls.at(-1)!;
    assert.equal(csvCall.model, GEMINI_MEDIA_MODEL);
    assert.equal(csvCall.mimeType, 'text/csv');
    assert.equal(csvCall.data, undefined);
    assert.equal(csvCall.textTruncated, true);
    assert.ok(csvCall.textContent?.includes('SKU-1'));

    // 6. Privacy check: with LOG_MESSAGE_CONTENT=false, logs must NEVER leak fileName, caption, or extract!
    const allLogs = sink.lines.join('\n');
    assert.equal(allLogs.includes('Custos_Embarque_14.xlsx'), false);
    assert.equal(allLogs.includes('Relatorio_Itens.csv'), false);
    assert.equal(allLogs.includes('Tabela revisada do despacho'), false);
    assert.equal(allLogs.includes('US$ 4.850'), false);
    assert.ok(sink.entries().some((e) => e.event === 'media.extracted' && typeof e.bytes === 'number' && typeof e.costMicros === 'number'));
  });

  it('preserves media_ref on transient errors, clears on permanent errors, and limits concurrency to 1 extraction at a time', async () => {
    const { engine, wa, llm, store, clock, groupId } = setupMedia();

    // 1. Transient download error preserves media_ref -> subsequent quote retries and succeeds!
    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    wa.mediaFiles.set('ref_retry', { bytes: imgBytes, mimeType: 'image/jpeg' });
    wa.mediaDownloadErrors.set('ref_retry', new Error('ETIMEDOUT network timeout'));
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_img_retry',
      kind: 'image',
      media: { mimeType: 'image/jpeg', fileBytes: imgBytes.byteLength, mediaRef: 'ref_retry' },
      timestamp: clock.now(),
    }));
    const rFail1 = await engine.onMessage(grpMsg(groupId, {
      messageId: 'q_retry_1', sender: { jid: AUTH }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 1000,
    }));
    assert.equal(rFail1.status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, 'ref_retry', 'transient download error must keep media_ref');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaStatus, 'none');

    // Transient 503 LLM error also preserves media_ref!
    wa.mediaDownloadErrors.delete('ref_retry');
    let fail503 = true;
    llm.onExtractMedia = async () => {
      if (fail503) {
        fail503 = false;
        throw new LlmError('Gemini 503', { retryable: true, possiblyBilled: true });
      }
      return { extract: 'Tipo: Recibo\nValores/Itens: R$ 950,00', usage: { inputTokens: 600, outputTokens: 80 } };
    };
    const rFail2 = await engine.onMessage(grpMsg(groupId, {
      messageId: 'q_retry_2', sender: { jid: AUTH }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 2000,
    }));
    assert.equal(rFail2.status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, 'ref_retry', 'transient API error must keep media_ref');

    // Third attempt succeeds and clears media_ref!
    const rOk = await engine.onMessage(grpMsg(groupId, {
      messageId: 'q_retry_3', sender: { jid: AUTH }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 3000,
    }));
    assert.equal(rOk.status, 'replied');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaStatus, 'done');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, null);

    // 2. Permanent errors (HTTP 410 expired media, HTTP 400 corrupted PDF, corrupted NUL .txt) clear media_ref!
    wa.mediaDownloadErrors.set('ref_410', Object.assign(new Error('HTTP 410 Gone'), { status: 410 }));
    await engine.onMessage(dmIceMsg('dm_expired', {
      kind: 'image', media: { mimeType: 'image/png', fileBytes: 500, mediaRef: 'ref_410' }, timestamp: clock.now() + 4000,
    }));
    assert.equal(store.getMessageByWaId(ICE, 'dm_expired')?.mediaStatus, 'failed');
    assert.equal(store.getMessageByWaId(ICE, 'dm_expired')?.mediaRef, null, '410 expired media must clear media_ref');

    wa.mediaFiles.set('ref_bad_pdf', { bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'application/pdf' });
    llm.onExtractMedia = async () => { throw new LlmError('Gemini client error (400): invalid pdf', { retryable: false, possiblyBilled: false }); };
    await engine.onMessage(dmIceMsg('dm_bad_pdf', {
      kind: 'document', media: { mimeType: 'application/pdf', fileName: 'quebrado.pdf', fileBytes: 4, mediaRef: 'ref_bad_pdf' }, timestamp: clock.now() + 5000,
    }));
    assert.equal(store.getMessageByWaId(ICE, 'dm_bad_pdf')?.mediaStatus, 'failed');
    assert.equal(store.getMessageByWaId(ICE, 'dm_bad_pdf')?.mediaRef, null, 'permanent 400 error must clear media_ref');

    wa.mediaFiles.set('ref_corrupt_txt', { bytes: new Uint8Array([72, 105, 0, 1]), mimeType: 'text/plain' });
    await engine.onMessage(dmIceMsg('dm_corrupt_txt', {
      kind: 'document', media: { mimeType: 'text/plain', fileName: 'notas.txt', fileBytes: 4, mediaRef: 'ref_corrupt_txt' }, timestamp: clock.now() + 5500,
    }));
    assert.equal(store.getMessageByWaId(ICE, 'dm_corrupt_txt')?.mediaStatus, 'failed');
    assert.equal(store.getMessageByWaId(ICE, 'dm_corrupt_txt')?.mediaRef, null, 'corrupted NUL text file must clear media_ref');

    // Crash recovery resets interrupted `processing` media back to `none` while preserving media_ref.
    const stuck = store.insertMessage(
      {
        chatId: groupId, waId: 'stuck_doc', senderId: AUTH, senderName: 'Daniel', timestamp: clock.now() + 5600,
        kind: 'document', text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: 'ref_stuck_doc', mediaMime: 'application/pdf', mediaName: 'stuck.pdf', mediaBytes: 100,
        mediaStatus: 'none', transcriptStatus: 'none',
      },
      clock.now() + 5600,
    );
    store.claimMedia(stuck.id);
    const rec = engine.recover();
    assert.equal(rec.staleMediaRequeued, 1);
    assert.equal(store.getMessage(stuck.id)?.mediaStatus, 'none');
    assert.equal(store.getMessage(stuck.id)?.mediaRef, 'ref_stuck_doc');
    await engine.onReconnect();

    // 3. Concurrency cap = 1 across parallel chats extracting different files simultaneously.
    const g2 = '1203630501@g.us';
    wa.groups.set(g2, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]);
    wa.mediaFiles.set('conc_1', { bytes: new Uint8Array([10, 11]), mimeType: 'image/jpeg' });
    wa.mediaFiles.set('conc_2', { bytes: new Uint8Array([20, 21]), mimeType: 'image/jpeg' });
    let active = 0;
    let maxActive = 0;
    llm.onExtractMedia = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      return { extract: 'Tipo: Foto\nResumo: OK', usage: { inputTokens: 300, outputTokens: 40 } };
    };
    const [c1, c2] = await Promise.all([
      engine.onMessage(grpMsg(groupId, {
        messageId: 'c_img_1', sender: { jid: AUTH }, kind: 'image', text: '@ICEstente',
        media: { mimeType: 'image/jpeg', fileBytes: 2, mediaRef: 'conc_1' }, timestamp: clock.now() + 6000,
      })),
      engine.onMessage(grpMsg(g2, {
        messageId: 'c_img_2', sender: { jid: AUTH }, kind: 'image', text: '@ICEstente',
        media: { mimeType: 'image/jpeg', fileBytes: 2, mediaRef: 'conc_2' }, timestamp: clock.now() + 6000,
      })),
    ]);
    assert.equal(c1.status, 'replied');
    assert.equal(c2.status, 'replied');
    assert.equal(maxActive, 1, 'at most 1 media download/extraction may run in memory at a time');
  });

  it('selects at most 3 unopened files contextually in group and dm_ice, skips extraction when none needed, and enforces strict ICE isolation', async () => {
    const { engine, wa, llm, store, clock, groupId } = setupMedia();
    const secretGroup = '1203630599@g.us';
    wa.groups.set(secretGroup, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]); // NO ICE!

    // Upload 4 eligible unopened files into groupId (ICE present) and 1 into secretGroup (no ICE).
    const fileIds: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const ref = `grp_pdf_${i}`;
      wa.mediaFiles.set(ref, { bytes: new Uint8Array([37, 80, 68, 70, i]), mimeType: 'application/pdf' });
      await engine.onMessage(grpMsg(groupId, {
        messageId: `g_pdf_${i}`,
        kind: 'document',
        media: { mimeType: 'application/pdf', fileName: `Fatura_${i}.pdf`, fileBytes: 1024 * i, mediaRef: ref },
        timestamp: clock.now() + i * 1000,
      }));
      fileIds.push(store.getMessageByWaId(groupId, `g_pdf_${i}`)!.id);
    }
    wa.mediaFiles.set('secret_pdf', { bytes: new Uint8Array([37, 80, 68, 70, 99]), mimeType: 'application/pdf' });
    await engine.onMessage(grpMsg(secretGroup, {
      messageId: 'sec_pdf',
      kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Fatura_Secreta.pdf', fileBytes: 2048, mediaRef: 'secret_pdf' },
      timestamp: clock.now() + 5000,
    }));

    // Also add 1 file in groupId while ICE is temporarily ABSENT (ice_audience = NULL).
    wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE }] });
    wa.mediaFiles.set('gap_pdf', { bytes: new Uint8Array([37, 80, 68, 70, 88]), mimeType: 'application/pdf' });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'gap_pdf',
      kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Fatura_Ausencia.pdf', fileBytes: 2048, mediaRef: 'gap_pdf' },
      timestamp: clock.now() + 6000,
    }));
    const gapId = store.getMessageByWaId(groupId, 'gap_pdf')!.id;

    // ICE rejoins groupId.
    clock.advance(8000);
    wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }, { jid: ICE, phone: '5511999992222' }]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ICE }] });

    // 1. Unquoted question in dm_ice: selectMedia sees ONLY ICE-visible files (never secretGroup, never gap_pdf!), and returns [] -> 0 neon calls!
    llm.onSelectMedia = async (input) => {
      assert.equal(input.model, GEMINI_MODEL);
      const names = input.candidates.map((c) => c.fileName);
      assert.equal(names.includes('Fatura_Secreta.pdf'), false, 'file from non-ICE group must never appear');
      assert.equal(names.includes('Fatura_Ausencia.pdf'), false, 'file sent during ICE absence must never appear');
      assert.equal(input.candidates.some((c) => c.id === gapId), false);
      return { selectedIds: [], usage: { inputTokens: 150, outputTokens: 15 } };
    };
    const rNone = await engine.onMessage(dmIceMsg('dm_q_none', { text: 'Como está o tempo hoje?', timestamp: clock.now() + 1000 }));
    assert.equal(rNone.status, 'replied');
    assert.equal(llm.selectMediaCalls.length, 1);
    assert.equal(llm.extractMediaCalls.length, 0, '0 extractions when selector returns empty');

    // 2. Unquoted question in dm_ice where selector picks 4 IDs -> clamped strictly to max 3 extractions on neon + answered in SAME interaction!
    llm.onSelectMedia = async () => ({ selectedIds: [...fileIds], usage: { inputTokens: 180, outputTokens: 20 } });
    llm.onExtractMedia = async (input) => ({
      extract: `Tipo: Fatura\nValores/Itens: ${input.fileName} = US$ 1.000`,
      usage: { inputTokens: 500, outputTokens: 60 },
    });
    const rThree = await engine.onMessage(dmIceMsg('dm_q_three', { text: 'Quais os valores nas faturas do grupo?', timestamp: clock.now() + 2000 }));
    assert.equal(rThree.status, 'replied');
    assert.equal(llm.extractMediaCalls.length, 3, 'contextual selection must extract at most 3 files');
    assert.equal(llm.extractMediaCalls.every((c) => c.model === GEMINI_MEDIA_MODEL), true);
    const respondCtx = llm.respondCalls.at(-1)!.context;
    const extractedInCtx = respondCtx.filter((m) => Boolean(m.mediaExtract));
    assert.equal(extractedInCtx.length, 3, 'all 3 extracted files must feed the final response in the same interaction');
    assert.equal(respondCtx.some((m) => m.id === gapId), false);

    // 3. Mid-flight ICE removal right before extraction blocks opening and fails closed (`denied`, 0 leak)!
    // Put 1 remaining unopened file (`fileIds[3]`, which wasn't in the first 3).
    const fourthId = fileIds[3]!;
    assert.equal(store.getMessage(fourthId)?.mediaStatus, 'none');
    llm.onSelectMedia = async () => {
      wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE }] });
      return { selectedIds: [fourthId], usage: { inputTokens: 150, outputTokens: 15 } };
    };
    const callsBefore = llm.extractMediaCalls.length;
    const rRevoked = await engine.onMessage(dmIceMsg('dm_q_revoked', { text: 'Abre a Fatura 4 também', timestamp: clock.now() + 3000 }));
    assert.equal(rRevoked.status, 'denied');
    assert.equal(llm.extractMediaCalls.length, callsBefore, 'must not extract file after ICE loses group presence');
    assert.equal(store.getMessage(fourthId)?.mediaStatus, 'none');
    assert.ok(store.getMessage(fourthId)?.mediaRef, 'unauthorized abort must preserve media_ref');

    // 4. Unquoted question inside group itself also selects & extracts unopened file (including gap_pdf locally in the group!).
    llm.onSelectMedia = async () => ({ selectedIds: [gapId], usage: { inputTokens: 150, outputTokens: 15 } });
    const rGrp = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_q_local', sender: { jid: AUTH }, text: '@ICEstente o que diz a Fatura_Ausencia?', timestamp: clock.now() + 4000,
    }));
    assert.equal(rGrp.status, 'replied');
    assert.equal(store.getMessage(gapId)?.mediaStatus, 'done');
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.id === gapId && Boolean(m.mediaExtract)));
  });

  it('supports MONTHLY_BUDGET_USD=0 tracking spend in budget.db without blocking extraction or replies', async () => {
    const { engine, wa, llm, budget, clock } = setupMedia({ MONTHLY_BUDGET_USD: '0' });
    wa.mediaFiles.set('zero_cap_img', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' });
    llm.onExtractMedia = async () => ({
      extract: 'Tipo: Comprovante\nResumo: Pagamento realizado.',
      usage: { inputTokens: 50_000_000, outputTokens: 5_000_000 }, // > US$ 200!
    });
    const r1 = await engine.onMessage(dmIceMsg('dm_zero_1', {
      kind: 'image', media: { mimeType: 'image/png', fileBytes: 3, mediaRef: 'zero_cap_img' }, timestamp: clock.now(),
    }));
    assert.equal(r1.status, 'replied');
    assert.ok(budget.snapshot(clock.now()).monthSpentMicros > 200_000_000);
    assert.equal(budget.snapshot(clock.now()).monthlyLimitMicros, 0);

    // Subsequent call still admitted even well above US$ 100!
    const r2 = await engine.onMessage(dmIceMsg('dm_zero_2', { text: 'Confirmado?', timestamp: clock.now() + 1000 }));
    assert.equal(r2.status, 'replied');
  });
});
