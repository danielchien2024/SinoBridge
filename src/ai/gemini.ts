import { ApiError, GoogleGenAI, type GenerateContentConfig, type GenerateContentResponse } from '@google/genai';
import {
  LlmError,
  type ExpandQueryInput,
  type ExpandQueryOutput,
  type LlmPort,
  type RespondInput,
  type RespondOutput,
  type TranscribeInput,
  type TranscribeOutput,
} from '../app/ports.ts';
import type { TokenUsage } from '../budget/pricing.ts';
import { detectLang, estimateTokens } from '../domain/text.ts';
import type { DetectedLang } from '../domain/types.ts';
import { thinkingConfigFor, type GeminiThinkingLevel } from './models.ts';
import {
  buildExpandUserPrompt,
  buildRespondUserPrompt,
  EXPAND_QUERY_JSON_SCHEMA,
  EXPAND_QUERY_SYSTEM_PROMPT,
  RESPOND_SYSTEM_PROMPT,
  TRANSCRIBE_JSON_SCHEMA,
  TRANSCRIBE_SYSTEM_PROMPT,
} from './prompts.ts';

/** Minimal SDK surface required by the adapter (easily faked in offline tests). */
export interface GeminiModelsClient {
  generateContent(params: { model: string; contents: unknown; config?: GenerateContentConfig }): Promise<GenerateContentResponse>;
}

export interface GeminiAdapterOptions {
  apiKey?: string;
  client?: GeminiModelsClient;
  timeZone?: string;
  timeoutMs?: number;
  /** Optional default reasoning level for `respond` (LOW | MEDIUM | HIGH | MINIMAL). Transcribe/expand stay lean unless explicitly overridden. */
  thinkingLevel?: GeminiThinkingLevel | null;
}

/**
 * Extracts billed token usage, including audio modality breakdown and thinking tokens.
 * When the API omits usageMetadata (or reports 0/0), falls back to a conservative
 * local estimate so the budget ledger never silently undercounts spend.
 */
export function extractUsage(
  response: GenerateContentResponse,
  fallback?: TokenUsage,
): { usage: TokenUsage; estimated: boolean } {
  const meta = response.usageMetadata;
  const promptTokens = meta?.promptTokenCount ?? 0;
  const candidateTokens = meta?.candidatesTokenCount ?? 0;
  const thoughtsTokens = meta?.thoughtsTokenCount ?? 0;
  // Thinking tokens are billed at output token rates on Gemini models.
  const outputTokens = candidateTokens + thoughtsTokens;

  if (!meta || (promptTokens === 0 && outputTokens === 0)) {
    const est: TokenUsage = fallback ?? {
      inputTokens: 250,
      outputTokens: Math.max(64, estimateTokens(response.text)),
    };
    return { usage: est, estimated: true };
  }

  let audioInputTokens = 0;
  for (const detail of meta.promptTokensDetails ?? []) {
    if (String(detail.modality ?? '').toUpperCase() === 'AUDIO') {
      audioInputTokens += detail.tokenCount ?? 0;
    }
  }

  const usage: TokenUsage = {
    inputTokens: promptTokens,
    ...(audioInputTokens > 0 ? { audioInputTokens } : {}),
    outputTokens,
    ...(thoughtsTokens > 0 ? { thoughtsTokens } : {}),
  };
  return { usage, estimated: false };
}

function finishReasonOf(response: GenerateContentResponse): string | undefined {
  return response.candidates?.[0]?.finishReason ? String(response.candidates[0].finishReason) : undefined;
}

/** Maps Gemini SDK / HTTP / timeout errors to LlmError with accurate retry & billing semantics. */
export function mapGeminiError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;

  if (err instanceof ApiError || (typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status: unknown }).status === 'number')) {
    const status = (err as { status: number }).status;
    const message = err instanceof Error ? err.message : `Gemini API error (${status})`;
    if (status === 429) return new LlmError(`Gemini rate limited (429): ${message}`, { retryable: true, possiblyBilled: false, cause: err });
    if (status >= 400 && status < 500) {
      return new LlmError(`Gemini client error (${status}): ${message}`, { retryable: false, possiblyBilled: false, cause: err });
    }
    if (status >= 500) {
      return new LlmError(`Gemini server error (${status}): ${message}`, { retryable: true, possiblyBilled: true, cause: err });
    }
  }

  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return new LlmError(`Gemini request timed out: ${err.message}`, { retryable: true, possiblyBilled: true, cause: err });
  }

  const msg = err instanceof Error ? err.message : String(err);
  return new LlmError(`Gemini request failed: ${msg}`, { retryable: true, possiblyBilled: true, cause: err });
}

function parseJsonObject(raw: string | undefined, task: string): Record<string, unknown> {
  if (!raw || !raw.trim()) throw new LlmError(`Empty JSON output from Gemini (${task})`, { retryable: true, possiblyBilled: true });
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new LlmError(`Malformed JSON output from Gemini (${task})`, { retryable: true, possiblyBilled: true, cause: err });
  }
}

export class GeminiLlmAdapter implements LlmPort {
  private readonly models: GeminiModelsClient;
  private readonly timeZone: string;
  private readonly timeoutMs: number;
  private readonly thinkingLevel: GeminiThinkingLevel | null;

  constructor(opts: GeminiAdapterOptions = {}) {
    if (opts.client) {
      this.models = opts.client;
    } else {
      const apiKey = opts.apiKey ?? process.env['GEMINI_API_KEY']?.trim();
      if (!apiKey) throw new Error('GEMINI_API_KEY is not configured in environment or .env');
      const ai = new GoogleGenAI({ apiKey });
      this.models = ai.models as unknown as GeminiModelsClient;
    }
    this.timeZone = opts.timeZone ?? 'America/Sao_Paulo';
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.thinkingLevel = opts.thinkingLevel ?? null;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    const audioBase64 = Buffer.from(input.audio).toString('base64');
    const thinking = thinkingConfigFor(input.model, 'transcribe');
    // Ensure output headroom accounts for thinking tokens so long WhatsApp audios don't truncate.
    const maxOutputTokens = Math.max(input.maxOutputTokens, 2048);

    const res = await this.call({
      model: input.model,
      contents: [
        { inlineData: { mimeType: input.mimeType, data: audioBase64 } },
        { text: 'Transcreva fielmente este áudio no idioma original falado.' },
      ],
      config: {
        systemInstruction: TRANSCRIBE_SYSTEM_PROMPT,
        maxOutputTokens,
        temperature: 0,
        responseMimeType: 'application/json',
        responseJsonSchema: TRANSCRIBE_JSON_SCHEMA,
        ...(thinking ? { thinkingConfig: thinking as GenerateContentConfig['thinkingConfig'] } : {}),
      },
    });

    if (finishReasonOf(res) === 'MAX_TOKENS') {
      throw new LlmError('Transcription truncated (MAX_TOKENS)', { retryable: false, possiblyBilled: true });
    }

    const parsed = parseJsonObject(res.text, 'transcribe');
    const text = typeof parsed['text'] === 'string' ? parsed['text'].trim() : '';
    const rawLang = typeof parsed['lang'] === 'string' ? parsed['lang'] : 'und';
    const lang: DetectedLang = rawLang === 'pt' || rawLang === 'zh' ? rawLang : detectLang(text);

    // Conservative fallback if API omits usageMetadata (~2 KB/s for Ogg Opus -> ~25 tok/s).
    const estAudioTokens = Math.max(100, Math.ceil((input.audio.byteLength / 2000) * 32));
    const { usage, estimated } = extractUsage(res, {
      inputTokens: estAudioTokens + 200,
      audioInputTokens: estAudioTokens,
      outputTokens: Math.max(64, estimateTokens(text) + 32),
    });

    return { text, lang, usage, ...(estimated ? { usageEstimated: true } : {}) };
  }

  async expandQuery(input: ExpandQueryInput): Promise<ExpandQueryOutput> {
    const thinking = thinkingConfigFor(input.model, 'expand');
    const userPrompt = buildExpandUserPrompt(input.text, input.lang);
    // Provide headroom when models allocate low/minimal thinking tokens alongside JSON output.
    const maxOutputTokens = Math.max(input.maxOutputTokens, 512);

    const res = await this.call({
      model: input.model,
      contents: [{ text: userPrompt }],
      config: {
        systemInstruction: EXPAND_QUERY_SYSTEM_PROMPT,
        maxOutputTokens,
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseJsonSchema: EXPAND_QUERY_JSON_SCHEMA,
        ...(thinking ? { thinkingConfig: thinking as GenerateContentConfig['thinkingConfig'] } : {}),
      },
    });

    if (finishReasonOf(res) === 'MAX_TOKENS') {
      throw new LlmError('Query expansion truncated (MAX_TOKENS)', { retryable: false, possiblyBilled: true });
    }

    const parsed = parseJsonObject(res.text, 'expandQuery');
    const rawTerms = Array.isArray(parsed['terms']) ? parsed['terms'] : [];
    const terms = rawTerms
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .slice(0, 12);

    const { usage, estimated } = extractUsage(res, {
      inputTokens: estimateTokens(EXPAND_QUERY_SYSTEM_PROMPT) + estimateTokens(userPrompt),
      outputTokens: Math.max(64, estimateTokens(res.text)),
    });

    return { terms, usage, ...(estimated ? { usageEstimated: true } : {}) };
  }

  async respond(input: RespondInput): Promise<RespondOutput> {
    const thinking = thinkingConfigFor(input.model, 'respond', this.thinkingLevel);
    const userPrompt = buildRespondUserPrompt(input, this.timeZone);
    // Reserve sufficient headroom when thinking tokens share maxOutputTokens (especially at MEDIUM/HIGH).
    const minForThinking =
      thinking?.thinkingLevel === 'HIGH'
        ? 8192
        : thinking?.thinkingLevel === 'MEDIUM'
          ? 4096
          : thinking?.thinkingLevel
            ? 2048
            : input.maxOutputTokens;
    const maxOutputTokens = Math.max(input.maxOutputTokens, minForThinking);

    const res = await this.call({
      model: input.model,
      contents: [{ text: userPrompt }],
      config: {
        systemInstruction: RESPOND_SYSTEM_PROMPT,
        maxOutputTokens,
        temperature: input.intent === 'translate' ? 0.15 : 0.35,
        ...(thinking ? { thinkingConfig: thinking as GenerateContentConfig['thinkingConfig'] } : {}),
      },
    });

    const text = res.text?.trim() ?? '';
    if (!text) throw new LlmError('Empty text response from Gemini', { retryable: true, possiblyBilled: true });
    const truncated = finishReasonOf(res) === 'MAX_TOKENS';

    const { usage, estimated } = extractUsage(res, {
      inputTokens: estimateTokens(RESPOND_SYSTEM_PROMPT) + estimateTokens(userPrompt),
      outputTokens: Math.max(64, estimateTokens(text)),
    });

    return {
      text,
      usage,
      ...(truncated ? { truncated: true } : {}),
      ...(estimated ? { usageEstimated: true } : {}),
    };
  }

  private async call(params: { model: string; contents: unknown; config: GenerateContentConfig }): Promise<GenerateContentResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
    try {
      return await this.models.generateContent({
        model: params.model,
        contents: params.contents,
        config: { ...params.config, abortSignal: controller.signal },
      });
    } catch (err) {
      throw mapGeminiError(err);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Lists Gemini models currently available for the configured API key (used by eval CLI). */
export async function listAvailableGeminiModels(apiKey?: string): Promise<string[]> {
  const key = apiKey ?? process.env['GEMINI_API_KEY']?.trim();
  if (!key) throw new Error('GEMINI_API_KEY is not configured');
  const ai = new GoogleGenAI({ apiKey: key });
  const names: string[] = [];
  const pager = await ai.models.list({ config: { pageSize: 100 } });
  for await (const m of pager) {
    if (!m.name) continue;
    const short = m.name.replace(/^models\//, '');
    const actions = m.supportedActions ?? [];
    if (short.startsWith('gemini-') && (actions.length === 0 || actions.includes('generateContent'))) {
      names.push(short);
    }
  }
  return names.sort();
}
