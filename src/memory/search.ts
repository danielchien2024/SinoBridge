import { fold } from '../domain/text.ts';

/**
 * Bilingual lexical search helpers for SQLite FTS5 (unicode61, diacritics removed).
 *
 * Chinese has no spaces, so each Han character is indexed as its own token and
 * Chinese terms are queried as phrases ("合 同"). This matches terms of any
 * length (including 1–2 chars like 钱 / 合同), which a trigram index cannot.
 * Portuguese words are matched accent-insensitively with prefix queries
 * ("contrat"* matches contrato/contratos). Cross-language recall comes from
 * query expansion (terms in both languages), provided by a QueryExpander port.
 */

const HAN_CHAR_G = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/gu;
const HAN_RUN_G = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu;
const WORD_G = /[\p{L}\p{N}]+/gu;

const PT_STOPWORDS = new Set(
  (
    'a o e é de da do das dos em no na nos nas um uma uns umas para pra por com sem que se ele ela eles elas ' +
    'eu tu voce voces nos isso isto esse essa este esta aquele aquela ao aos as os mas ou como mais muito ' +
    'ja nao sim foi ser ter tem sao esta estao vai vou the and sobre qual quais quando onde quem porque ' +
    'disse falou dizer sobre ontem hoje amanha aqui la tambem entao ate seu sua seus suas meu minha'
  ).split(/\s+/),
);

/** Han characters that carry almost no meaning alone. */
const ZH_STOPCHARS = new Set('的了是我你他她它在吗呢吧啊和也就都这那有不个们么什'.split(''));

/** Normalizes text for indexing: spaces around each Han character. */
export function toIndexText(text: string): string {
  return text.replace(HAN_CHAR_G, ' $1 ').replace(/\s+/g, ' ').trim();
}

/** Extracts candidate search terms from free text (Han runs and meaningful words). */
export function extractTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const run of text.match(HAN_RUN_G) ?? []) terms.add(run);
  const latinOnly = text.replace(HAN_RUN_G, ' ');
  for (const w of latinOnly.match(WORD_G) ?? []) {
    const f = fold(w);
    if (f.length >= 3 && !PT_STOPWORDS.has(f)) terms.add(f);
    else if (/^\d{2,}$/.test(f)) terms.add(f);
  }
  return [...terms];
}

const quote = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const spaced = (han: string): string => [...han].join(' ');

function stemLatin(word: string): string {
  if (word.length >= 6 && /(oes|aes|ais|eis|ao)$/u.test(word)) {
    return word.replace(/(oes|aes|ais|eis|ao)$/u, '');
  }
  if (word.length >= 5 && /([rsz])es$/u.test(word)) {
    return word.replace(/([rsz])es$/u, '$1');
  }
  let stem = word;
  if (stem.length >= 5 && stem.endsWith('s')) stem = stem.slice(0, -1);
  if (stem.length >= 5 && (stem.endsWith('a') || stem.endsWith('o'))) stem = stem.slice(0, -1);
  return stem;
}

/**
 * Builds an OR query from terms. Long Han runs are split into bigrams so a
 * sentence still finds messages that share words with it.
 */
export function buildFtsQuery(terms: readonly string[], maxClauses = 40): string | null {
  const clauses = new Set<string>();
  for (const term of terms) {
    for (const run of term.match(HAN_RUN_G) ?? []) {
      const chars = [...run];
      if (chars.length <= 4) {
        if (chars.length === 1 && ZH_STOPCHARS.has(run)) continue;
        clauses.add(quote(spaced(run)));
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          const a = chars[i] ?? '';
          const b = chars[i + 1] ?? '';
          if (ZH_STOPCHARS.has(a) && ZH_STOPCHARS.has(b)) continue;
          clauses.add(quote(`${a} ${b}`));
        }
      }
    }
    const latin = term.replace(HAN_RUN_G, ' ');
    for (const w of latin.match(WORD_G) ?? []) {
      const f = fold(w);
      if (f.length < 2 || PT_STOPWORDS.has(f)) continue;
      clauses.add(`${quote(stemLatin(f))}*`);
    }
  }
  if (clauses.size === 0) return null;
  return [...clauses].slice(0, maxClauses).join(' OR ');
}
