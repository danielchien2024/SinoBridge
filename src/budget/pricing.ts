/** Model pricing in USD per 1M tokens. Unknown models are rejected (fail closed). */

export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_MEDIA_MODEL = 'gemini-4-neon';

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

// Text, audio, selection, responses, and memory use hydrogen; image/document extraction uses neon.
export const PRICING: PriceTable = {
  [GEMINI_MODEL]: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
  [GEMINI_MEDIA_MODEL]: { inputPerMTok: 3.0, outputPerMTok: 15.0 },
};

export interface TokenUsage {
  estimated?: boolean;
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
  if (!p || !Object.hasOwn(table, model)) throw new UnknownModelPriceError(model);
  return p;
}

/** Cost in micro-dollars (integer), rounded up. */
export function costMicros(price: ModelPrice, usage: TokenUsage): number {
  // USD per million tokens equals micro-dollars per token, including audio and reasoning.
  return Math.ceil(usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok);
}

export const microsToUsd = (micros: number): number => micros / 1_000_000;
export const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);
