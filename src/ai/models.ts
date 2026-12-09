import type { PriceTable } from '../budget/pricing.ts';

/**
 * Verified Gemini API pricing (USD per 1M tokens, Global Standard Paid Tier — Dec 2026).
 * Entries in GEMINI_PRICING_JSON always override these defaults.
 * Notes:
 * - Audio input is metered at ~25 tokens/second.
 * - gemini-3.6/3.7/3.8-flash have introductory pricing ($0.75 / $3.75) through Dec 31, 2026,
 *   shifting to $1.50 / $7.50 on Jan 1, 2027 (matching gemini-4-hydrogen).
 * - Output pricing covers both visible candidate tokens and internal thinking tokens.
 */
export const DEFAULT_GEMINI_PRICING: PriceTable = {
  // Gemini 2.5 series
  'gemini-2.5-flash-lite': { inputPerMTok: 0.1, audioInputPerMTok: 0.3, outputPerMTok: 0.4 },
  'gemini-2.5-flash': { inputPerMTok: 0.3, audioInputPerMTok: 1.0, outputPerMTok: 2.5 },
  'gemini-2.5-pro': { inputPerMTok: 1.25, audioInputPerMTok: 1.25, outputPerMTok: 10.0 },
  // Gemini 3.x Flash-Lite & Flash series
  'gemini-3.1-flash-lite': { inputPerMTok: 0.25, audioInputPerMTok: 0.5, outputPerMTok: 1.5 },
  'gemini-3.1-flash-lite-preview': { inputPerMTok: 0.25, audioInputPerMTok: 0.5, outputPerMTok: 1.5 },
  'gemini-3.5-flash-lite': { inputPerMTok: 0.3, audioInputPerMTok: 0.3, outputPerMTok: 2.5 },
  'gemini-3.5-flash': { inputPerMTok: 0.5, audioInputPerMTok: 1.0, outputPerMTok: 3.0 },
  'gemini-3.6-flash': { inputPerMTok: 0.75, audioInputPerMTok: 0.75, outputPerMTok: 3.75 },
  'gemini-3.7-flash': { inputPerMTok: 0.75, audioInputPerMTok: 0.75, outputPerMTok: 3.75 },
  'gemini-3.8-flash': { inputPerMTok: 0.75, audioInputPerMTok: 0.75, outputPerMTok: 3.75 },
  // Gemini 4 series (unified multimodal input pricing: text + audio + image + video)
  'gemini-4-hydrogen': { inputPerMTok: 1.5, audioInputPerMTok: 1.5, outputPerMTok: 7.5 },
  'gemini-4-neon': { inputPerMTok: 3.0, audioInputPerMTok: 3.0, outputPerMTok: 15.0 },
  'gemini-4-carbon': { inputPerMTok: 4.0, audioInputPerMTok: 4.0, outputPerMTok: 20.0 },
};

/** Post-Jan-2027 steady-state pricing (used for realistic long-term monthly cost projections). */
export const STEADY_STATE_2027_PRICING: PriceTable = {
  ...DEFAULT_GEMINI_PRICING,
  'gemini-3.6-flash': { inputPerMTok: 1.5, audioInputPerMTok: 1.5, outputPerMTok: 7.5 },
  'gemini-3.7-flash': { inputPerMTok: 1.5, audioInputPerMTok: 1.5, outputPerMTok: 7.5 },
  'gemini-3.8-flash': { inputPerMTok: 1.5, audioInputPerMTok: 1.5, outputPerMTok: 7.5 },
};

/** Merges built-in reference pricing with user overrides from GEMINI_PRICING_JSON. */
export function resolvePricingTable(overrides: PriceTable): PriceTable {
  return { ...DEFAULT_GEMINI_PRICING, ...overrides };
}

export type GeminiThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * Generation-aware thinkingConfig:
 * - Gemini 4 (`hydrogen`/`neon`/`carbon`): supports LOW/MEDIUM/HIGH/XHIGH (MINIMAL returns 400 -> clamped to LOW).
 * - Gemini 3.6/3.7/3.8 Flash: supports LOW/MEDIUM/HIGH (MINIMAL returns 400 -> clamped to LOW).
 * - Gemini 3.1/3.5 Flash-Lite & 3.5 Flash: supports MINIMAL/LOW/MEDIUM/HIGH.
 * - Gemini 2.5: uses integer thinkingBudget (0 disables thinking on Flash).
 */
export function thinkingConfigFor(
  model: string,
  task: 'transcribe' | 'expand' | 'respond',
  overrideLevel?: GeminiThinkingLevel | null,
): { thinkingBudget?: number; thinkingLevel?: GeminiThinkingLevel } | undefined {
  const m = model.toLowerCase();
  const level = overrideLevel ?? undefined;

  if (m.includes('gemini-4') || /gemini-3\.[6-9]-flash/.test(m)) {
    const resolved: GeminiThinkingLevel = level && level !== 'MINIMAL' ? level : 'LOW';
    return { thinkingLevel: resolved };
  }
  if (m.includes('gemini-3')) {
    return { thinkingLevel: level ?? (task === 'respond' ? 'LOW' : 'MINIMAL') };
  }
  if (m.includes('gemini-2.5-pro')) {
    const map: Record<GeminiThinkingLevel, number> = { MINIMAL: 128, LOW: 256, MEDIUM: 1024, HIGH: 2048 };
    return { thinkingBudget: level ? map[level] : task === 'respond' ? 256 : 128 };
  }
  if (m.includes('gemini-2.5')) {
    const map: Record<GeminiThinkingLevel, number> = { MINIMAL: 0, LOW: 0, MEDIUM: 512, HIGH: 1024 };
    return { thinkingBudget: level ? map[level] : 0 };
  }
  return undefined;
}
