import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, type GenerateContentResponse } from '@google/genai';
import { extractUsage, GeminiLlmAdapter, mapGeminiError, type GeminiModelsClient } from '../src/ai/gemini.ts';
import { resolvePricingTable, thinkingConfigFor } from '../src/ai/models.ts';
import { buildRespondSystemPrompt, buildRespondUserPrompt, RESPOND_SYSTEM_PROMPT, TRANSCRIBE_SYSTEM_PROMPT } from '../src/ai/prompts.ts';
import { LlmError } from '../src/app/ports.ts';
import { effectiveMaxOutputTokens, resolveEffectiveThinkingLevel } from '../src/budget/pricing.ts';
import { buildBusinessEvalCases, buildRespondEvalCases, buildRetrievalEvalCases } from '../src/cli/eval-suite.ts';

function fakeResponse(text: string, usage?: GenerateContentResponse['usageMetadata']): GenerateContentResponse {
  return { text, usageMetadata: usage } as unknown as GenerateContentResponse;
}

describe('Phase 2 Gemini adapter & prompts (offline)', () => {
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
    );
    assert.deepEqual(usage, {
      usage: { inputTokens: 1000, audioInputTokens: 750, outputTokens: 200, thoughtsTokens: 80 },
      estimated: false,
    });

    const missing = extractUsage(fakeResponse('resposta sem metadados'), { inputTokens: 300, outputTokens: 90 });
    assert.equal(missing.estimated, true);
    assert.deepEqual(missing.usage, { inputTokens: 300, outputTokens: 90 });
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
          model: 'gemini-3.5-flash-lite',
          maxOutputTokens: 256,
        }),
      (err: unknown) => err instanceof LlmError && err.message.includes('MAX_TOKENS') && err.possiblyBilled === true,
    );

    const firstCase = buildRespondEvalCases()[0]!;
    const resp = await adapter.respond({ ...firstCase.input, model: 'gemini-4-hydrogen', maxOutputTokens: 512 });
    assert.equal(resp.truncated, true);
    assert.equal(resp.usageEstimated, true);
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

  it('executes transcribe, expandQuery and respond against mocked SDK client without network', async () => {
    const calls: Array<{ model: string; contents: unknown; config: unknown }> = [];
    const client: GeminiModelsClient = {
      async generateContent(params) {
        calls.push({ model: params.model, contents: params.contents, config: params.config });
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
      model: 'gemini-2.5-flash-lite',
      maxOutputTokens: 256,
    });
    assert.equal(tr.text, '明天见');
    assert.equal(tr.lang, 'zh');
    assert.equal(tr.usage.audioInputTokens, 350);

    const exp = await adapter.expandQuery({
      text: 'O contrato já foi assinado?',
      lang: 'pt',
      model: 'gemini-2.5-flash-lite',
      maxOutputTokens: 128,
    });
    assert.deepEqual(exp.terms, ['合同', 'contrato', 'assinatura']);

    const firstCase = buildRespondEvalCases()[0]!;
    const resp = await adapter.respond({ ...firstCase.input, model: 'gemini-2.5-flash', maxOutputTokens: 512 });
    assert.ok(resp.text.includes('esforço'));
    assert.equal(resp.usage.outputTokens, 40);
    assert.equal(calls.length, 3);
  });

  it('formats the same local date and time in replies and memory across a UTC day boundary', async () => {
    const base = buildRespondEvalCases()[0]!.input;
    const message = { ...base.target!, timestamp: Date.parse('2026-12-12T02:10:18Z'), text: 'Viajo amanhã.' };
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
      const options = { model: 'gemini-4-hydrogen', maxOutputTokens: 512 };
      await adapter.respond({ ...base, ...options, target: message });
      await adapter.consolidate({ ...options, scope: 'group', notes: [], messages: [message] });
    }
  });

  it('presents ICE as the requester of a forwarded audio or as a person named in the source text', () => {
    const cases = buildRespondEvalCases();
    const options = { model: 'gemini-4-hydrogen', maxOutputTokens: 512 };
    const forwarded = cases.find((c) => c.id === 'ice_addressed_in_forwarded_audio')!;
    const direct = buildRespondUserPrompt({ ...forwarded.input, ...options });
    assert.match(direct, /^requester: ICE$/m);
    assert.match(direct, /encaminhada por ICE \| áudio 4s\] \[transcrição do áudio\]: ICE, você pode confirmar/);

    const referenced = cases.find((c) => c.id === 'ice_referenced_by_name')!;
    const group = buildRespondUserPrompt({ ...referenced.input, ...options });
    assert.match(group, /^requester: \(desconhecido\)$/m);
    assert.match(group, /\| Ana \| text\] Já enviei a fatura ao ICE\./);
    assert.match(RESPOND_SYSTEM_PROMPT, /fale diretamente com ele/);
  });

  it('grounds ICE in memory, distinguishes authors by group and defers unresolved homonyms', () => {
    const input = buildRespondEvalCases()[0]!.input;
    const original = input.target!;
    const prompt = buildRespondUserPrompt({
      ...input, model: 'gemini-4-hydrogen', maxOutputTokens: 512, chatType: 'direct',
      requesterName: 'ICE', target: null, instruction: 'DEBORAH 说什么',
      memory: ['[Maré #1] Entrega na sexta.'], groupNames: { a: 'Maré', b: 'Lótus' },
      context: [
        { ...original, id: 2, chatId: 'a', senderName: 'Deborah', text: 'Corrigindo, na segunda.' },
        { ...original, id: 3, chatId: 'b', senderName: 'Deborah', text: 'Sexta está mantida.' },
      ],
    });
    assert.match(prompt, /^requester: ICE$/m);
    assert.match(prompt, /<MEMORY>.*sexta.*<CONVERSATION_CONTEXT>.*\[Maré\].*Corrigindo.*\[Lótus\].*mantida/s);
    assert.match(RESPOND_SYSTEM_PROMPT, /correção confirmada mais recente prevalece/);
    assert.match(RESPOND_SYSTEM_PROMPT, /homônimos.*mencione ICEstente.*grupo correspondente/);
  });

  it('builds structured contextual prompts, pricing catalog, thinking configs, and eval cases', () => {
    assert.ok(RESPOND_SYSTEM_PROMPT.includes('intérprete conversacional bilíngue'));
    assert.ok(RESPOND_SYSTEM_PROMPT.includes('NÃO é um tradutor literal'));
    assert.ok(buildRespondSystemPrompt('ICEstente').includes('Você é o ICEstente'));
    assert.ok(buildRespondSystemPrompt('ICEstente').includes('"ICE"'));
    assert.ok(buildRespondSystemPrompt('ICEstente').includes('reformule-a de forma mais simples'));
    assert.ok(TRANSCRIBE_SYSTEM_PROMPT.includes('"ICE"'));

    const cases = buildRespondEvalCases();
    assert.ok(cases.length >= 9);
    const bizCases = buildBusinessEvalCases();
    assert.equal(bizCases.length, 7);
    const ragCases = buildRetrievalEvalCases();
    assert.equal(ragCases.length, 5);

    const prompt = buildRespondUserPrompt({ ...cases[0]!.input, model: 'gemini-2.5-flash', maxOutputTokens: 512 });
    assert.ok(prompt.includes('<CONVERSATION_CONTEXT>'));
    assert.ok(prompt.includes('<TARGET_MESSAGE>'));
    assert.ok(prompt.includes('辛苦了'));
    // Target message must NOT be duplicated inside <CONVERSATION_CONTEXT>.
    const ctxBlock = prompt.slice(prompt.indexOf('<CONVERSATION_CONTEXT>'), prompt.indexOf('</CONVERSATION_CONTEXT>'));
    assert.equal(ctxBlock.includes(`#${cases[0]!.input.target!.id}`), false);

    const t1 = cases[0]!.input.target!;
    const t2 = { ...t1, id: 99, text: '明天上午十点确认' };
    const batchPrompt = buildRespondUserPrompt({
      ...cases[0]!.input,
      context: [...cases[0]!.input.context, t2],
      targets: [t1, t2],
      model: 'gemini-4-hydrogen',
      maxOutputTokens: 512,
    });
    assert.ok(batchPrompt.includes('<TARGET_MESSAGES>'));
    assert.ok(batchPrompt.includes('明天上午十点确认'));
    const batchCtxBlock = batchPrompt.slice(batchPrompt.indexOf('<CONVERSATION_CONTEXT>'), batchPrompt.indexOf('</CONVERSATION_CONTEXT>'));
    assert.equal(batchCtxBlock.includes('明天上午十点确认'), false);

    const table = resolvePricingTable({ 'custom-model': { inputPerMTok: 0.5, outputPerMTok: 1.0 } });
    assert.ok(table['gemini-4-hydrogen']);
    assert.ok(table['custom-model']);
    assert.deepEqual(thinkingConfigFor('gemini-2.5-flash', 'respond'), { thinkingBudget: 0 });
    assert.deepEqual(thinkingConfigFor('gemini-3.5-flash-lite', 'transcribe'), { thinkingLevel: 'MINIMAL' });
    assert.deepEqual(thinkingConfigFor('gemini-3.8-flash', 'transcribe'), { thinkingLevel: 'LOW' });
    assert.deepEqual(thinkingConfigFor('gemini-4-hydrogen', 'respond'), { thinkingLevel: 'LOW' });
    assert.deepEqual(thinkingConfigFor('gemini-4-hydrogen', 'respond', 'MEDIUM'), { thinkingLevel: 'MEDIUM' });
    assert.deepEqual(thinkingConfigFor('gemini-4-hydrogen', 'respond', 'HIGH'), { thinkingLevel: 'HIGH' });
    // MINIMAL is unsupported on Gemini 4 -> clamped to LOW consistently in BOTH thinkingConfig and maxOutputTokens!
    assert.deepEqual(thinkingConfigFor('gemini-4-hydrogen', 'respond', 'MINIMAL'), { thinkingLevel: 'LOW' });
    assert.equal(resolveEffectiveThinkingLevel('gemini-4-hydrogen', 'respond', 'minimal'), 'low');
    assert.equal(effectiveMaxOutputTokens('respond', 1024, 'minimal', { model: 'gemini-4-hydrogen' }), 2048);
    assert.equal(effectiveMaxOutputTokens('expand', 1024, 'low', { model: 'gemini-4-hydrogen' }), 1024);
    assert.equal(effectiveMaxOutputTokens('respond', 1024, 'low', { model: 'gemini-2.5-flash' }), 1024);
    assert.equal(effectiveMaxOutputTokens('expand', 1024, 'low', { model: 'gemini-2.5-flash' }), 512);
  });
});
