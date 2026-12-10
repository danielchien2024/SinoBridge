import type { DetectedLang, Lang } from './types.ts';

/** Han ideographs (CJK Unified + Ext. A + Compatibility). */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const HAN_G = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const LATIN_WORD_G = /\p{Script=Latin}+/gu;
const ZH_PARTICLES_G = /[的了吗呢吧啊么什这那]/gu;

export function hasHan(text: string): boolean {
  return HAN.test(text);
}

export function countHan(text: string): number {
  return text.match(HAN_G)?.length ?? 0;
}

function scoreLang(text: string): { han: number; latinLetters: number; ptScore: number; ptProseWords: number; zhScore: number } {
  const han = countHan(text);
  const words = text.match(LATIN_WORD_G) ?? [];
  const latinLetters = words.reduce((sum, w) => sum + w.length, 0);
  if (han === 0 || latinLetters === 0) {
    return { han, latinLetters, ptScore: latinLetters, ptProseWords: words.length, zhScore: han * 2 };
  }

  // Weight proper nouns/acronyms (ALL-CAPS or non-initial TitleCase/camelCase) lighter
  // so embedded names like "ICE", "WhatsApp", "PDF", "São Paulo" don't outweigh Chinese prose.
  const firstWord = words[0];
  let ptScore = 0;
  let ptProseWords = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? '';
    const isAllCaps = w.length >= 2 && w === w.toUpperCase() && w !== w.toLowerCase();
    const hasInnerUpper = /[a-z][A-Z]/.test(w);
    const isNonInitialTitle = i > 0 && /^\p{Lu}\p{Ll}+$/u.test(w);
    if (isAllCaps || hasInnerUpper || isNonInitialTitle) {
      ptScore += Math.min(w.length, 3);
    } else if (i === 0 && firstWord && /^\p{Lu}\p{Ll}+$/u.test(w) && words.length === 1 && han >= 4) {
      // Single capitalized word before a Chinese sentence (e.g. "Daniel 明天来吗").
      ptScore += Math.min(w.length, 4);
    } else {
      ptScore += Math.max(2, Math.min(w.length, 7));
      if (w.length >= 2) ptProseWords++;
    }
  }
  const particles = text.match(ZH_PARTICLES_G)?.length ?? 0;
  const zhScore = han * 2 + particles;
  return { han, latinLetters, ptScore, ptProseWords, zhScore };
}

/**
 * Local, zero-token language detection for pt/zh.
 * Handles code-switching: short quoted Han terms in Portuguese ("o que é 发票?")
 * resolve to pt, while proper nouns/acronyms in Chinese ("这是 WhatsApp 吗") resolve to zh.
 */
export function detectLang(text: string | null | undefined): DetectedLang {
  if (!text) return 'und';
  const s = scoreLang(text);
  if (s.han === 0 && s.latinLetters < 2) return 'und';
  if (s.han === 0) return 'pt';
  if (s.latinLetters === 0) return 'zh';
  return s.zhScore >= s.ptScore ? 'zh' : 'pt';
}

/**
 * Returns true when text carries substantial content in BOTH Portuguese and Chinese
 * (ignoring isolated proper nouns/acronyms like "ICE", "WhatsApp", "NCM" or 1-3 char quoted Han terms).
 */
export function isBilingual(text: string | null | undefined): boolean {
  if (!text) return false;
  const s = scoreLang(text);
  if (s.han < 4 || s.ptProseWords < 2) return false;
  const minScore = Math.min(s.ptScore, s.zhScore);
  const maxScore = Math.max(s.ptScore, s.zhScore);
  return minScore >= 8 && maxScore > 0 && minScore / maxScore >= 0.3;
}

export function otherLang(lang: Lang): Lang {
  return lang === 'pt' ? 'zh' : 'pt';
}

/** Conservative token estimate: 1 token per Han char, ~4 chars per token otherwise. */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const han = countHan(text);
  return han + Math.ceil((text.length - han) / 4);
}

/** Lowercase and strip diacritics (for keyword matching, not storage). */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}
