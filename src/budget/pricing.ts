/** Model pricing in USD per 1M tokens. Unknown models are rejected (fail closed). */

export interface ModelPrice {
  inputPerMTok: number;
  audioInputPerMTok?: number;
  outputPerMTok: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

export interface TokenUsage {
  inputTokens: number;
  audioInputTokens?: number;
  outputTokens: number;
  /** Subset of `outputTokens` spent on internal reasoning (observability only; already included in `outputTokens`). */
  thoughtsTokens?: number;
}

export class UnknownModelPriceError extends Error {
  constructor(model: string) {
    super(`No price configured for model "${model || '(empty)'}"`);
    this.name = 'UnknownModelPriceError';
  }
}

export function priceFor(table: PriceTable, model: string): ModelPrice {
  const p = table[model];
  if (!p) throw new UnknownModelPriceError(model);
  return p;
}

/** Cost in micro-dollars (integer), rounded up. */
export function costMicros(price: ModelPrice, usage: TokenUsage): number {
  const audio = usage.audioInputTokens ?? 0;
  const text = Math.max(0, usage.inputTokens - audio);
  // USD per 1M tokens == micro-dollars per token.
  const micros = text * price.inputPerMTok + audio * (price.audioInputPerMTok ?? price.inputPerMTok) + usage.outputTokens * price.outputPerMTok;
  return Math.ceil(micros - 1e-9);
}

export const microsToUsd = (micros: number): number => micros / 1_000_000;
export const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);

export type EffectiveThinkingLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high';

/**
 * Single source of truth for effective reasoning level given `(model, task, configuredLevel)`:
 * - Gemini 4 & 3.6–3.9 Flash: minimum is `low` (`minimal` clamped to `low`); transcribe/expand stay `low`.
 * - Gemini 3.1/3.5: transcribe/expand use `minimal`; respond defaults to `low`.
 * - Gemini 2.5 Pro: transcribe/expand use `minimal`; respond defaults to `low`.
 * - Gemini 2.5 Flash/Lite: thinking off (`none`) unless respond explicitly requests `medium`/`high`.
 */
export function resolveEffectiveThinkingLevel(
  model: string,
  task: 'transcribe' | 'expand' | 'respond',
  configuredLevel: 'minimal' | 'low' | 'medium' | 'high' | null = null,
): EffectiveThinkingLevel {
  const m = model.toLowerCase();
  const level = task === 'respond' ? configuredLevel : null;

  if (m.includes('gemini-4') || /gemini-3\.[6-9]-flash/.test(m)) {
    return level === 'medium' || level === 'high' ? level : 'low';
  }
  if (m.includes('gemini-3') || m.includes('gemini-2.5-pro')) {
    return level ?? (task === 'respond' ? 'low' : 'minimal');
  }
  if (m.includes('gemini-2.5')) {
    return level === 'medium' || level === 'high' ? level : 'none';
  }
  return level ?? (task === 'respond' ? 'low' : 'minimal');
}

/**
 * Single source of truth for effective maxOutputTokens across both preventive
 * budget reservations and Gemini generation calls (aligned with effective thinking level).
 */
export function effectiveMaxOutputTokens(
  task: 'transcribe' | 'expand' | 'respond',
  configuredMax: number,
  thinkingLevel: 'minimal' | 'low' | 'medium' | 'high' | null = null,
  opts: { model?: string; audioSeconds?: number } = {},
): number {
  const effective = resolveEffectiveThinkingLevel(opts.model ?? '', task, thinkingLevel);
  if (task === 'transcribe') {
    const secs = Math.max(1, opts.audioSeconds ?? 30);
    const floor = effective === 'none' ? 1024 : 2048;
    return Math.min(8192, Math.max(configuredMax, floor, Math.ceil(secs * 15)));
  }
  if (task === 'expand') {
    return effective === 'low' || effective === 'medium' || effective === 'high' ? 1024 : 512;
  }
  if (effective === 'high') return Math.max(configuredMax, 8192);
  if (effective === 'medium') return Math.max(configuredMax, 4096);
  if (effective === 'low') return Math.max(configuredMax, 2048);
  return configuredMax;
}
