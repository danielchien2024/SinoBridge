import { detectLang, hasHan, otherLang } from './text.ts';
import { jidUser, normalizeJid, refIds } from './identity.ts';
import type { ChatType, InboundMessage, Intent, Lang, TargetRef } from './types.ts';

/**
 * Minimal deterministic trigger classifier (0 AI calls):
 * - Stickers are always ignored.
 * - Group: responds ONLY to @mention (`@bot`, `<text> @bot t`, `@bot help`, `@bot <question>`) or reply to a bot message.
 * - Direct (authorized senders only): responds to messages (`<text> t` / `t` for direct translation, forwards, natural questions).
 * - Natural-language interpretation (language directives, tone, audience like "pro ICE", doubts)
 *   is delegated directly to Gemini via `<USER_INSTRUCTION>` and `<CONVERSATION_CONTEXT>`.
 */

export type Interaction =
  | { type: 'none' }
  | { type: 'help' }
  | { type: 'request'; intent: Intent; instruction: string; target: TargetRef };

export interface BotIdentity {
  /** Normalized JIDs of the bot (phone JID and LID). */
  ids: ReadonlySet<string>;
  name: string;
}

export interface ClassifyOptions {
  bot: BotIdentity;
  chatType: ChatType;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function botMentionPatterns(bot: BotIdentity): string[] {
  const pats: string[] = [];
  for (const id of bot.ids) {
    const user = jidUser(id);
    if (user) pats.push(`@${escapeRegex(user)}(?!\\d)`);
  }
  pats.push(`@${escapeRegex(bot.name)}(?![\\p{L}\\p{N}])`);
  return pats;
}

function isBotRef(jid: string | undefined, bot: BotIdentity): boolean {
  return jid !== undefined && bot.ids.has(normalizeJid(jid));
}

function stripBotMentions(text: string, bot: BotIdentity): { text: string; mentioned: boolean } {
  let mentioned = false;
  let out = text;
  for (const pat of botMentionPatterns(bot)) {
    const re = new RegExp(`(?<![A-Za-z0-9._%+-])${pat}`, 'giu');
    if (re.test(out)) {
      mentioned = true;
      out = out.replace(re, ' ');
    }
  }
  return { text: out.replace(/\s+/g, ' ').trim(), mentioned };
}

function parseGroupTranslate(raw: string, bot: BotIdentity): string | null {
  const pats = botMentionPatterns(bot);
  const re = new RegExp(`^([\\s\\S]*?)(?<![A-Za-z0-9._%+-])(?:${pats.join('|')})\\s+t$`, 'iu');
  const m = re.exec(raw);
  if (!m) return null;
  return stripBotMentions(m[1] ?? '', bot).text;
}

function parseDirectTranslate(instruction: string): string | null {
  const m = /^(?:([\s\S]*?)\s+)?t$/iu.exec(instruction);
  if (!m) return null;
  return (m[1] ?? '').trim();
}

export function mentionsBot(msg: InboundMessage, bot: BotIdentity, textMention = stripBotMentions(msg.text ?? '', bot).mentioned): boolean {
  return msg.mentions.some(m => isBotRef(m, bot)) || textMention;
}

function targetFor(msg: InboundMessage, fallback: TargetRef): TargetRef {
  return msg.quoted ? { kind: 'quoted', waId: msg.quoted.messageId } : fallback;
}

export function classifyInteraction(msg: InboundMessage, opts: ClassifyOptions): Interaction {
  if (msg.fromMe || msg.kind === 'sticker') return { type: 'none' };
  const { bot } = opts;
  const raw = (msg.text ?? '').trim();
  const stripped = stripBotMentions(raw, bot);
  const mentioned = mentionsBot(msg, bot, stripped.mentioned);
  const instruction = stripped.text;
  const quotedSender = msg.quoted?.sender;
  const replyToBot =
    quotedSender !== undefined &&
    (() => {
      const ids = refIds(quotedSender);
      return isBotRef(ids.jid, bot) || isBotRef(ids.lid ?? undefined, bot);
    })();

  const hasMedia = msg.kind === 'image' || msg.kind === 'document';

  if (opts.chatType === 'direct') {
    if (msg.isForwarded) {
      return { type: 'request', intent: msg.kind === 'text' ? 'translate' : 'explain', instruction: '', target: { kind: 'self' } };
    }
    if (mentioned && /^help$/i.test(instruction)) return { type: 'help' };
    const translateText = parseDirectTranslate(instruction);
    if (translateText !== null) {
      return {
        type: 'request',
        intent: 'translate',
        instruction: translateText,
        target: targetFor(msg, hasMedia || translateText ? { kind: 'self' } : { kind: 'previous' }),
      };
    }
    if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
    if (msg.quoted) return { type: 'request', intent: instruction ? 'ask' : 'explain', instruction, target: targetFor(msg, { kind: 'none' }) };
    if (mentioned && instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: hasMedia ? { kind: 'self' } : { kind: 'previous' } };
    if (msg.kind === 'audio' || instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } };
    return { type: 'request', intent: 'ask', instruction, target: hasMedia ? { kind: 'self' } : { kind: 'none' } };
  }

  // Group chat: silent on forwarded messages and unless invoked via @mention or reply to bot.
  if (msg.isForwarded) return { type: 'none' };
  if (mentioned && /^help$/i.test(instruction)) return { type: 'help' };
  const translateText = parseGroupTranslate(raw, bot);
  if (translateText !== null) {
    return {
      type: 'request',
      intent: 'translate',
      instruction: translateText,
      target: targetFor(msg, hasMedia || translateText ? { kind: 'self' } : { kind: 'previous' }),
    };
  }
  if (mentioned) {
    if (instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'previous' }) };
    return { type: 'request', intent: 'ask', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
  }
  if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
  return { type: 'none' };
}

export interface LangProfile {
  pt: number;
  zh: number;
}

export interface ResponseLangInput {
  intent?: Intent;
  instruction: string;
  chatType: ChatType;
  dmLang: Lang;
  requesterProfile: LangProfile | null;
  targetLang: Lang | 'und' | null;
}

/**
 * Lightweight default response language (used for system notices and as Gemini's fallback
 * when `<USER_INSTRUCTION>` does not specify a target language or audience):
 * - Direct: inline `<text> t` flips to opposite; text written in pt/zh replies in that language; otherwise `dmLang`.
 * - Group: `@bot t` or lone `@mention` flips to opposite of target (`pt ⇄ zh`); otherwise instruction language →
 *   requester's predominant language → opposite of target → `dmLang`.
 */
export function resolveResponseLang(input: ResponseLangInput): Lang {
  const text = input.instruction.trim();
  const insLang = detectLang(text);
  const meaningful = hasHan(text) || text.replace(/[^\p{L}]/gu, '').length >= 3;
  const oppositeTarget = input.targetLang === 'pt' || input.targetLang === 'zh' ? otherLang(input.targetLang) : null;

  if (input.chatType === 'direct') {
    if (input.intent === 'translate' && oppositeTarget) return oppositeTarget;
    return meaningful && insLang !== 'und' ? insLang : input.dmLang;
  }

  if ((input.intent === 'translate' || (input.intent === 'explain' && text === '')) && oppositeTarget) {
    return oppositeTarget;
  }
  if (meaningful && insLang !== 'und') return insLang;
  const p = input.requesterProfile;
  if (p && p.pt !== p.zh) return p.zh > p.pt ? 'zh' : 'pt';
  return oppositeTarget ?? input.dmLang;
}
