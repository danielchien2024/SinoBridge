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

/**
 * Local, zero-token language detection for pt/zh.
 * Handles code-switching: short quoted Han terms in Portuguese ("o que é 发票?")
 * resolve to pt, while proper nouns/acronyms in Chinese ("这是 WhatsApp 吗") resolve to zh.
 */
export function detectLang(text: string | null | undefined): DetectedLang {
  if (!text) return 'und';
  const han = countHan(text);
  const words = text.match(LATIN_WORD_G) ?? [];
  const latinLetters = words.reduce((sum, w) => sum + w.length, 0);
  if (han === 0 && latinLetters < 2) return 'und';
  if (han === 0) return 'pt';
  if (latinLetters === 0) return 'zh';

  // Weight proper nouns/acronyms (ALL-CAPS or non-initial TitleCase/camelCase) lighter
  // so embedded names like "WhatsApp", "PDF", "São Paulo" don't outweigh Chinese prose.
  const firstWord = words[0];
  let ptScore = 0;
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
    }
  }
  const particles = text.match(ZH_PARTICLES_G)?.length ?? 0;
  const zhScore = han * 2 + particles;
  return zhScore >= ptScore ? 'zh' : 'pt';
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
