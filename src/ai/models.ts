import type { PriceTable } from '../budget/pricing.ts';

/**
 * Reference Gemini API pricing (USD per 1M tokens, standard paid tier).
 * Serves as fallback catalog; any entry in GEMINI_PRICING_JSON overrides these values.
 * Note: Audio input is metered by Google at ~25 tokens/second.
 */
export const DEFAULT_GEMINI_PRICING: PriceTable = {
  // Gemini 2.5 series
  'gemini-2.5-flash-lite': { inputPerMTok: 0.1, audioInputPerMTok: 0.3, outputPerMTok: 0.4 },
  'gemini-2.5-flash': { inputPerMTok: 0.3, audioInputPerMTok: 1.0, outputPerMTok: 2.5 },
  'gemini-2.5-pro': { inputPerMTok: 1.25, audioInputPerMTok: 1.25, outputPerMTok: 10.0 },
  // Gemini 3.x Flash-Lite & Flash series (confirm live rates in AI Studio during Phase 2 eval)
  'gemini-3-flash-preview': { inputPerMTok: 0.5, audioInputPerMTok: 1.0, outputPerMTok: 3.0 },
  'gemini-3.1-flash-lite-preview': { inputPerMTok: 0.25, audioInputPerMTok: 0.5, outputPerMTok: 1.5 },
  'gemini-3.1-flash-lite': { inputPerMTok: 0.25, audioInputPerMTok: 0.5, outputPerMTok: 1.5 },
  'gemini-3.5-flash-lite': { inputPerMTok: 0.3, audioInputPerMTok: 0.3, outputPerMTok: 2.5 },
  'gemini-3.6-flash': { inputPerMTok: 0.75, audioInputPerMTok: 0.75, outputPerMTok: 3.75 },
  'gemini-3.8-flash': { inputPerMTok: 0.75, audioInputPerMTok: 0.75, outputPerMTok: 3.75 },
};

/** Merges built-in reference pricing with user overrides from GEMINI_PRICING_JSON. */
export function resolvePricingTable(overrides: PriceTable): PriceTable {
  return { ...DEFAULT_GEMINI_PRICING, ...overrides };
}

/**
 * Builds a minimal thinkingConfig compatible with both Gemini 2.5 (`thinkingBudget`)
 * and Gemini 3.x (`thinkingLevel`), keeping latency and output-token spend low.
 */
export function thinkingConfigFor(
  model: string,
  task: 'transcribe' | 'expand' | 'respond',
): { thinkingBudget?: number; thinkingLevel?: 'MINIMAL' | 'LOW' } | undefined {
  const m = model.toLowerCase();
  if (m.includes('gemini-2.5-pro')) {
    return { thinkingBudget: task === 'respond' ? 256 : 128 };
  }
  if (m.includes('gemini-2.5')) {
    return { thinkingBudget: 0 };
  }
  if (m.includes('gemini-3')) {
    return { thinkingLevel: task === 'respond' ? 'LOW' : 'MINIMAL' };
  }
  return undefined;
}
