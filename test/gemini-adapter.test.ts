import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, type GenerateContentResponse } from '@google/genai';
import { extractTruncatedRespondJson, extractUsage, GeminiLlmAdapter, mapGeminiError, toBufferView, type GeminiModelsClient } from '../src/ai/gemini.ts';
import { buildExtractMediaUserPrompt, buildRespondSystemPrompt, buildRespondUserPrompt, TRANSCRIBE_SYSTEM_PROMPT } from '../src/ai/prompts.ts';
import { LlmError, type RespondInput } from '../src/app/ports.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../src/budget/pricing.ts';
import type { StoredMessage } from '../src/domain/types.ts';

const systemPrompt = buildRespondSystemPrompt();
const original: StoredMessage = {
  id: 1, waId: 'w1', chatId: 'test@g.us', senderId: 'wei@lid', senderName: 'Wei',
  timestamp: Date.UTC(2026, 11, 10), kind: 'text', text: '辛苦了！', lang: 'zh',
  quotedWaId: null, quotedText: null, isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
  mediaMime: null, mediaName: null, mediaBytes: null, mediaStatus: 'none', mediaExtract: null,
  transcript: null, transcriptLang: null, transcriptStatus: 'none', transcriptAttempts: 0,
};
const base: RespondInput = {
  chatId: original.chatId, chatType: 'group', chatName: 'Test', intent: 'explain', instruction: '',
  responseLang: 'pt', requesterName: null, targets: [original], context: [original],
  targetUnavailable: false, quotedFallbackText: null, model: GEMINI_MODEL, maxOutputTokens: 2048,
};

function fakeResponse(text: string, usage?: GenerateContentResponse['usageMetadata']): GenerateContentResponse {
  return { text, usageMetadata: usage } as unknown as GenerateContentResponse;
}

describe('Gemini adapter & prompts (offline)', () => {
  it('extracts audio modality tokens, includes thoughtsTokenCount, and falls back safely when usageMetadata is missing', () => {
    const usage = extractUsage(
      fakeResponse('ok', {
        promptTokenCount: 1000,
        candidatesTokenCount: 120,
        thoughtsTokenCount: 80,
        promptTokensDetails: [
          { modality: 'TEXT' as never, tokenCount: 250 },
          { modality: 'AUDIO' as never, tokenCount: 750 },
        ],
      }),
      { inputTokens: 300, outputTokens: 90 },
    );
    assert.deepEqual(usage, {
      inputTokens: 1000, audioInputTokens: 750, outputTokens: 200, thoughtsTokens: 80,
    });

    const missing = extractUsage(fakeResponse('resposta sem metadados'), { inputTokens: 300, outputTokens: 90 });
    assert.deepEqual(missing, { estimated: true, inputTokens: 300, outputTokens: 90 });
  });

  it('rejects truncated transcriptions (MAX_TOKENS) and flags truncated responses', async () => {
    const client: GeminiModelsClient = {
      async generateContent(params) {
        if (params.config?.responseMimeType === 'application/json') {
          return {
            text: '{"text":"incompleto',
            candidates: [{ finishReason: 'MAX_TOKENS' }],
          } as unknown as GenerateContentResponse;
        }
        return {
          text: 'Resposta cortada',
          candidates: [{ finishReason: 'MAX_TOKENS' }],
        } as unknown as GenerateContentResponse;
      },
    };
    const adapter = new GeminiLlmAdapter({ client });
    await assert.rejects(
      () =>
        adapter.transcribe({
          audio: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/ogg',
          model: GEMINI_MODEL,
          maxOutputTokens: 256,
        }),
      (err: unknown) => err instanceof LlmError && err.message.includes('MAX_TOKENS') && err.possiblyBilled === true,
    );

    const resp = await adapter.respond({ ...base, maxOutputTokens: 512 });
    assert.equal(resp.truncated, true);
    assert.equal(resp.usage.estimated, true);
    assert.ok(resp.usage.inputTokens > 0 && resp.usage.outputTokens > 0);
  });

  it('maps Gemini HTTP and timeout errors to accurate retry & billing semantics', () => {
    const e429 = mapGeminiError(new ApiError({ status: 429, message: 'quota' }));
    assert.ok(e429 instanceof LlmError);
    assert.equal(e429.retryable, true);
    assert.equal(e429.possiblyBilled, false);

    const e400 = mapGeminiError(new ApiError({ status: 400, message: 'bad request' }));
    assert.equal(e400.retryable, false);
    assert.equal(e400.possiblyBilled, false);

    const e503 = mapGeminiError(new ApiError({ status: 503, message: 'unavailable' }));
    assert.equal(e503.retryable, true);
    assert.equal(e503.possiblyBilled, true);

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const eTimeout = mapGeminiError(abortErr);
    assert.equal(eTimeout.retryable, true);
    assert.equal(eTimeout.possiblyBilled, true);
  });

  it('uses LOW for interactive calls and MEDIUM for memory on the same model', async () => {
    const levels: unknown[] = [];
    const client: GeminiModelsClient = {
      async generateContent(params) {
        assert.equal(params.model, GEMINI_MODEL);
        levels.push(params.config?.thinkingConfig?.thinkingLevel);
        if (params.config?.thinkingConfig?.thinkingLevel === 'MEDIUM') return fakeResponse('{"notes":null}');
        if (params.config?.responseMimeType === 'application/json') {
          if (String(params.config.systemInstruction).includes('transcritor')) {
            return fakeResponse(JSON.stringify({ text: '明天见', lang: 'zh' }), {
              promptTokenCount: 400,
              candidatesTokenCount: 15,
              promptTokensDetails: [{ modality: 'AUDIO' as never, tokenCount: 350 }],
            });
          }
          return fakeResponse(JSON.stringify({ terms: ['合同', 'contrato', 'assinatura'] }), {
            promptTokenCount: 120,
            candidatesTokenCount: 25,
          });
        }
        return fakeResponse('Ele agradeceu o esforço e ofereceu um café.', {
          promptTokenCount: 500,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 10,
        });
      },
    };

    const adapter = new GeminiLlmAdapter({ client, timeZone: 'America/Sao_Paulo' });

    const tr = await adapter.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/ogg',
      model: GEMINI_MODEL,
      maxOutputTokens: 256,
    });
    assert.equal(tr.text, '明天见');
    assert.equal(tr.lang, 'zh');
    assert.equal(tr.usage.audioInputTokens, 350);

    const exp = await adapter.expandQuery({
      text: 'O contrato já foi assinado?',
      lang: 'pt',
      model: GEMINI_MODEL,
      maxOutputTokens: 128,
    });
    assert.deepEqual(exp.terms, ['合同', 'contrato', 'assinatura']);

    const resp = await adapter.respond({ ...base, maxOutputTokens: 512 });
    assert.ok(resp.text.includes('esforço'));
    assert.equal(resp.usage.outputTokens, 40);
    await adapter.consolidate({ model: GEMINI_MODEL, maxOutputTokens: 4096, scope: 'group', notes: [], messages: [original] });
    assert.deepEqual(levels, ['LOW', 'LOW', 'LOW', 'MEDIUM']);
  });

  it('formats the same local date and time in replies and memory across a UTC day boundary', async () => {
    const message = { ...original, timestamp: Date.parse('2026-12-12T02:10:18Z'), text: 'Viajo amanhã.' };
    for (const [timeZone, expected] of [['America/Sao_Paulo', '2026-12-11 23:10'], ['Asia/Shanghai', '2026-12-12 10:10']] as const) {
      const client: GeminiModelsClient = {
        async generateContent({ contents }) {
          if (typeof contents === 'string') {
            assert.equal(JSON.parse(contents).messages[0].date, expected);
            return fakeResponse('{"notes":null}');
          }
          assert.ok(JSON.stringify(contents).includes(expected));
          return fakeResponse('ok');
        },
      };
      const adapter = new GeminiLlmAdapter({ client, timeZone });
      const options = { model: GEMINI_MODEL, maxOutputTokens: 512 };
      await adapter.respond({ ...base, ...options, targets: [message] });
      await adapter.consolidate({ ...options, scope: 'group', notes: [], messages: [message] });
    }
  });

  it('presents ICE as the requester of a forwarded audio or as a person named in the source text', () => {
    const direct = buildRespondUserPrompt({
      ...base, chatType: 'direct', requesterName: 'ICE',
      targets: [{ ...original, text: null, kind: 'audio', audioSeconds: 4, isForwarded: true, senderName: 'ICE',
        transcript: 'ICE, você pode confirmar o embarque até sexta?' }],
    });
    assert.match(direct, /^requester: ICE$/m);
    assert.match(direct, /encaminhada por ICE \| áudio 4s\] \[transcrição do áudio\]: ICE, você pode confirmar/);

    const group = buildRespondUserPrompt({
      ...base, targets: [{ ...original, senderName: 'Ana', text: 'Já enviei a fatura ao ICE.' }],
    });
    assert.match(group, /^requester: \(desconhecido\)$/m);
    assert.match(group, /\| Ana \| text\] Já enviei a fatura ao ICE\./);
    assert.match(systemPrompt, /fale diretamente com ele/);
  });

  it('grounds ICE in memory, distinguishes authors by group and defers unresolved homonyms', () => {
    const prompt = buildRespondUserPrompt({
      ...base, chatType: 'direct',
      requesterName: 'ICE', targets: [], instruction: 'DEBORAH 说什么',
      memory: ['[Maré #1] Entrega na sexta.'], groupNames: { a: 'Maré', b: 'Lótus' },
      context: [
        { ...original, id: 2, chatId: 'a', senderName: 'Deborah', text: 'Corrigindo, na segunda.' },
        { ...original, id: 3, chatId: 'b', senderName: 'Deborah', text: 'Sexta está mantida.' },
      ],
    });
    assert.match(prompt, /^requester: ICE$/m);
    assert.match(prompt, /<MEMORY>.*sexta.*<CONVERSATION_CONTEXT>.*\[Maré\].*Corrigindo.*\[Lótus\].*mantida/s);
    assert.match(systemPrompt, /correção confirmada mais recente prevalece/);
    assert.match(systemPrompt, /homônimos.*mencione ICEstente.*grupo correspondente/);
  });

  it('separates targets from context in single and batched prompts', () => {
    assert.ok(systemPrompt.includes('intérprete conversacional bilíngue'));
    assert.ok(systemPrompt.includes('NÃO é um tradutor literal'));
    assert.ok(buildRespondSystemPrompt('Ponte').includes('Você é o Ponte'));
    assert.ok(systemPrompt.includes('"ICE"'));
    assert.ok(systemPrompt.includes('reformule-a de forma mais simples'));
    assert.ok(TRANSCRIBE_SYSTEM_PROMPT.includes('"ICE"'));

    const prompt = buildRespondUserPrompt(base);
    assert.ok(prompt.includes('<CONVERSATION_CONTEXT>'));
    assert.ok(prompt.includes('<TARGET_MESSAGE>'));
    assert.ok(prompt.includes('辛苦了'));
    // Target message must NOT be duplicated inside <CONVERSATION_CONTEXT>.
    const ctxBlock = prompt.slice(prompt.indexOf('<CONVERSATION_CONTEXT>'), prompt.indexOf('</CONVERSATION_CONTEXT>'));
    assert.equal(ctxBlock.includes(`#${original.id}`), false);

    const t2 = { ...original, id: 99, text: '明天上午十点确认' };
    const batchPrompt = buildRespondUserPrompt({
      ...base,
      context: [...base.context, t2],
      targets: [original, t2],
      model: GEMINI_MODEL,
      maxOutputTokens: 512,
    });
    assert.ok(batchPrompt.includes('<TARGET_MESSAGES>'));
    assert.ok(batchPrompt.includes('明天上午十点确认'));
    const batchCtxBlock = batchPrompt.slice(batchPrompt.indexOf('<CONVERSATION_CONTEXT>'), batchPrompt.indexOf('</CONVERSATION_CONTEXT>'));
    assert.equal(batchCtxBlock.includes('明天上午十点确认'), false);

    // Voice question quoting an out-of-DB message keeps BOTH WhatsApp fallback text and the voice transcript in TARGET_MESSAGES.
    const voiceTarget = { ...original, id: 100, kind: 'audio' as const, text: null, audioSeconds: 4, transcript: 'O que ele quis dizer?' };
    const voiceFallbackPrompt = buildRespondUserPrompt({
      ...base,
      targets: [voiceTarget],
      context: [voiceTarget],
      targetUnavailable: true,
      quotedFallbackText: 'Prazo anterior ao reset: dia 20.',
    });
    assert.ok(voiceFallbackPrompt.includes('<TARGET_MESSAGES>'));
    assert.ok(voiceFallbackPrompt.includes('Prazo anterior ao reset: dia 20.'));
    assert.ok(voiceFallbackPrompt.includes('O que ele quis dizer?'));
  });

  it('uses structured JSON for checkMemory respond calls and safely recovers truncated MAX_TOKENS replies', async () => {
    const seenConfigs: Array<Record<string, unknown>> = [];
    const responses: Array<GenerateContentResponse> = [
      fakeResponse(JSON.stringify({ shouldConsolidate: false, reply: 'Olá! Como você está?' }), {
        promptTokenCount: 400, candidatesTokenCount: 20, thoughtsTokenCount: 15,
      }),
      fakeResponse(JSON.stringify({ shouldConsolidate: true, reply: 'Confirmado para sexta por R$ 80 mil.' }), {
        promptTokenCount: 420, candidatesTokenCount: 25,
      }),
      {
        text: '{"shouldConsolidate":true,"reply":"Resumo longo:\\n1. Item \\"A\\"\\n2. Texto cortado\\',
        candidates: [{ finishReason: 'MAX_TOKENS' }],
      } as unknown as GenerateContentResponse,
      {
        text: '{"shouldConsolidate":true,"reply":"',
        candidates: [{ finishReason: 'MAX_TOKENS' }],
      } as unknown as GenerateContentResponse,
    ];
    let idx = 0;
    const client: GeminiModelsClient = {
      async generateContent(params) {
        seenConfigs.push((params.config ?? {}) as Record<string, unknown>);
        return responses[idx++]!;
      },
    };
    const adapter = new GeminiLlmAdapter({ client });

    const r1 = await adapter.respond({ ...base, checkMemory: true });
    assert.equal(r1.text, 'Olá! Como você está?');
    assert.equal(r1.shouldConsolidate, false);
    assert.equal(r1.truncated, undefined);
    assert.equal(seenConfigs[0]?.['responseMimeType'], 'application/json');
    assert.deepEqual((seenConfigs[0]?.['responseJsonSchema'] as { propertyOrdering?: string[] })?.propertyOrdering, ['shouldConsolidate', 'reply']);
    assert.ok(String(seenConfigs[0]?.['systemInstruction']).includes('shouldConsolidate'));

    const r2 = await adapter.respond({ ...base, checkMemory: true });
    assert.equal(r2.text, 'Confirmado para sexta por R$ 80 mil.');
    assert.equal(r2.shouldConsolidate, true);

    const r3 = await adapter.respond({ ...base, checkMemory: true });
    assert.equal(r3.truncated, true);
    assert.equal(r3.shouldConsolidate, true);
    assert.equal(r3.text, 'Resumo longo:\n1. Item "A"\n2. Texto cortado');
    assert.equal(r3.text.includes('shouldConsolidate'), false);

    await assert.rejects(
      () => adapter.respond({ ...base, checkMemory: true }),
      (err: unknown) => err instanceof LlmError && err.retryable === true && err.message.includes('MAX_TOKENS'),
    );

    // Direct helper edge cases: unicode escape, incomplete escape, trailing high surrogate, missing reply.
    assert.deepEqual(
      extractTruncatedRespondJson('{"shouldConsolidate":false,"reply":"Caf\\u00e9 e \\u00'),
      { text: 'Café e', shouldConsolidate: false },
    );
    assert.deepEqual(
      extractTruncatedRespondJson('{"shouldConsolidate":true,"reply":"Oi \\ud83d'),
      { text: 'Oi', shouldConsolidate: true },
    );
    assert.equal(extractTruncatedRespondJson('{"shouldConsolidate":true}'), null);
  });

  it('extracts native inlineData and UTF-8 text media with gemini-4-neon, selects <= 3 files with hydrogen, and preserves caption + extract', async () => {
    const calls: Array<{ model: string; contents: unknown; config?: Record<string, unknown> }> = [];
    const client: GeminiModelsClient = {
      async generateContent(params) {
        calls.push({ model: params.model, contents: params.contents, config: params.config as Record<string, unknown> });
        if (params.config?.responseMimeType === 'application/json') {
          return fakeResponse(JSON.stringify({ selectedIds: [10, 999, 11, 12, 13] }), { promptTokenCount: 200, candidatesTokenCount: 15 });
        }
        return fakeResponse('Tipo: Planilha\nValores/Itens: Total US$ 4.200', { promptTokenCount: 900, candidatesTokenCount: 60 });
      },
    };
    const adapter = new GeminiLlmAdapter({ client });

    // 1. Native inlineData extraction (.xlsx) on gemini-4-neon: zero-copy base64 subarray view & content-only prompt
    const backing = new Uint8Array([9, 9, 80, 75, 3, 4, 8, 8]);
    const slice = backing.subarray(2, 6);
    const view = toBufferView(slice);
    assert.equal(view.buffer, backing.buffer, 'toBufferView must reuse underlying ArrayBuffer without copying');
    assert.equal(view.byteOffset, 2);
    assert.equal(view.byteLength, 4);

    const xlsxRes = await adapter.extractMedia({
      kind: 'document',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: slice,
      model: GEMINI_MEDIA_MODEL,
      maxOutputTokens: 2048,
    });
    assert.equal(calls[0]?.model, GEMINI_MEDIA_MODEL);
    assert.equal(calls[0]?.config?.['temperature'], 0);
    const firstContents = calls[0]?.contents as Array<{ inlineData?: { mimeType: string; data: string }; text?: string }>;
    assert.equal(firstContents[0]?.inlineData?.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(firstContents[0]?.inlineData?.data, Buffer.from([80, 75, 3, 4]).toString('base64'));
    assert.equal(firstContents[1]?.text?.includes('arquivo:'), false, 'extraction prompt must never include fileName');
    assert.equal(firstContents[1]?.text?.includes('legenda_original:'), false, 'extraction prompt must never include caption');
    assert.ok(xlsxRes.extract.includes('US$ 4.200'));

    // 2. UTF-8 text extraction (.csv) with truncation alert (no inlineData, no fileName/caption)
    const csvPrompt = buildExtractMediaUserPrompt({
      kind: 'document',
      mimeType: 'text/csv',
      textContent: 'item,valor\nA,100',
      textTruncated: true,
      textStats: { keptLines: 2, totalLines: 900, keptChars: 16, totalChars: 50_000 },
      model: GEMINI_MEDIA_MODEL,
      maxOutputTokens: 2048,
    });
    assert.equal(csvPrompt.includes('arquivo:'), false);
    assert.equal(csvPrompt.includes('legenda_original:'), false);
    await adapter.extractMedia({
      kind: 'document',
      mimeType: 'text/csv',
      textContent: 'item,valor\nA,100',
      textTruncated: true,
      textStats: { keptLines: 2, totalLines: 900, keptChars: 16, totalChars: 50_000 },
      model: GEMINI_MEDIA_MODEL,
      maxOutputTokens: 2048,
    });
    assert.equal(JSON.stringify(calls[1]?.contents).includes('inlineData'), false);
    assert.ok(JSON.stringify(calls[1]?.contents).includes('truncado'));

    // 3. Contextual selection on gemini-4-hydrogen clamps to max 3 valid IDs and drops hallucinated 999
    const sel = await adapter.selectMedia({
      query: 'qual o valor do frete?',
      recentContext: ['[#1 | Ana] mandei os arquivos'],
      candidates: [
        { id: 10, date: '2026-12-18 10:00', sender: 'Ana', kind: 'document', fileName: 'a.pdf', mimeType: 'application/pdf', bytes: 1000, caption: null },
        { id: 11, date: '2026-12-18 10:01', sender: 'Ana', kind: 'document', fileName: 'b.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: 2000, caption: null },
        { id: 12, date: '2026-12-18 10:02', sender: 'Ana', kind: 'image', fileName: null, mimeType: 'image/jpeg', bytes: 3000, caption: 'foto' },
        { id: 13, date: '2026-12-18 10:03', sender: 'Ana', kind: 'document', fileName: 'c.txt', mimeType: 'text/plain', bytes: 400, caption: null },
      ],
      maxSelect: 3,
      model: GEMINI_MODEL,
      maxOutputTokens: 256,
    });
    assert.equal(calls[2]?.model, GEMINI_MODEL);
    assert.deepEqual(sel.selectedIds, [10, 11, 12]);

    // 4. Respond prompt keeps fileName, original caption, AND extracted content together
    const docMsg: StoredMessage = {
      ...original,
      id: 50,
      kind: 'document',
      text: 'Segue a fatura final',
      mediaName: 'Fatura_14.pdf',
      mediaMime: 'application/pdf',
      mediaBytes: 204_800,
      mediaStatus: 'done',
      mediaExtract: 'Tipo: Fatura\nValores/Itens: US$ 12.500',
    };
    const prompt = buildRespondUserPrompt({ ...base, targets: [docMsg], context: [docMsg] });
    assert.ok(prompt.includes('Fatura_14.pdf'));
    assert.ok(prompt.includes('[legenda]: Segue a fatura final'));
    assert.ok(prompt.includes('[conteúdo extraído]: Tipo: Fatura'));
  });
});
