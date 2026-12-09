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

/**
 * Single source of truth for effective maxOutputTokens across both preventive
 * budget reservations and Gemini generation calls (includes thinking-token headroom).
 */
export function effectiveMaxOutputTokens(
  task: 'transcribe' | 'expand' | 'respond',
  configuredMax: number,
  thinkingLevel: 'minimal' | 'low' | 'medium' | 'high' | null = null,
  audioSeconds?: number,
): number {
  if (task === 'transcribe') {
    const secs = Math.max(1, audioSeconds ?? 30);
    return Math.min(8192, Math.max(configuredMax, 2048, Math.ceil(secs * 15)));
  }
  if (task === 'expand') {
    return 512;
  }
  // respond: thinking tokens share maxOutputTokens on Gemini 3/4.
  if (thinkingLevel === 'high') return Math.max(configuredMax, 8192);
  if (thinkingLevel === 'medium') return Math.max(configuredMax, 4096);
  if (thinkingLevel === 'minimal') return configuredMax;
  return Math.max(configuredMax, 2048);
}
