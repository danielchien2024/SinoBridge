import { detectLang, fold, hasHan, otherLang } from './text.ts';
import { jidUser, normalizeJid, refIds } from './identity.ts';
import type { AdminCommand, ChatType, InboundMessage, Intent, Lang, TargetRef } from './types.ts';

/**
 * Minimal deterministic trigger classifier (0 AI calls):
 * - Group: responds ONLY to @mention, reply to a bot message, or slash command.
 * - Direct (authorized senders only): every message triggers a request (admin commands for admins).
 * - Natural-language interpretation (language directives, tone, audience like "pro ICE", doubts)
 *   is delegated directly to Gemini via `<USER_INSTRUCTION>` and `<CONVERSATION_CONTEXT>`.
 */

export type Interaction =
  | { type: 'none' }
  | { type: 'request'; intent: Intent; instruction: string; target: TargetRef }
  | { type: 'admin'; command: AdminCommand };

export interface BotIdentity {
  /** Normalized JIDs of the bot (phone JID and LID). */
  ids: ReadonlySet<string>;
  name: string;
}

export interface ClassifyOptions {
  bot: BotIdentity;
  chatType: ChatType;
  senderIsAdmin: boolean;
}

const COMMANDS: Record<string, Intent> = {
  t: 'translate', tr: 'translate', traduzir: 'translate', translate: 'translate', '翻译': 'translate',
  transcrever: 'transcribe', transcribe: 'transcribe', '转写': 'transcribe',
  e: 'explain', explicar: 'explain', explain: 'explain', '解释': 'explain',
  p: 'ask', ask: 'ask', '问': 'ask',
};

const ADMIN_COMMANDS: Record<string, AdminCommand> = {
  status: 'status', '状态': 'status',
  pausar: 'pause', pause: 'pause', '暂停': 'pause',
  retomar: 'resume', resume: 'resume', '恢复': 'resume',
};

function parseSlash(text: string): { word: string; rest: string } | null {
  const m = /^[/／]([^\s]+)\s*([\s\S]*)$/u.exec(text.trim());
  if (!m || m[1] === undefined) return null;
  return { word: fold(m[1]), rest: (m[2] ?? '').trim() };
}

function isBotRef(jid: string | undefined, bot: BotIdentity): boolean {
  return jid !== undefined && bot.ids.has(normalizeJid(jid));
}

function stripBotMentions(text: string, bot: BotIdentity): { text: string; mentioned: boolean } {
  let mentioned = false;
  let out = text;
  for (const id of bot.ids) {
    const re = new RegExp(`@${jidUser(id)}\\b`, 'g');
    if (re.test(out)) {
      mentioned = true;
      out = out.replace(re, ' ');
    }
  }
  const escaped = bot.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nameRe = new RegExp(`@${escaped}(?![\\p{L}\\p{N}])`, 'giu');
  if (nameRe.test(out)) {
    mentioned = true;
    out = out.replace(nameRe, ' ');
  }
  return { text: out.replace(/\s+/g, ' ').trim(), mentioned };
}

export function mentionsBot(msg: InboundMessage, bot: BotIdentity, textMention = stripBotMentions(msg.text ?? '', bot).mentioned): boolean {
  return msg.mentions.some(m => isBotRef(m, bot)) || textMention;
}

function targetFor(msg: InboundMessage, fallback: TargetRef): TargetRef {
  return msg.quoted ? { kind: 'quoted', waId: msg.quoted.messageId } : fallback;
}

function slashTarget(msg: InboundMessage, intent: Intent, rest: string): TargetRef {
  const fallback: TargetRef =
    intent === 'ask' ? { kind: 'none' } : intent === 'transcribe' || rest === '' ? { kind: 'previous' } : { kind: 'self' };
  return targetFor(msg, fallback);
}

export function classifyInteraction(msg: InboundMessage, opts: ClassifyOptions): Interaction {
  if (msg.fromMe) return { type: 'none' };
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

  const slash = msg.isForwarded ? null : parseSlash(instruction);

  if (opts.chatType === 'direct') {
    if (msg.kind === 'sticker' && !msg.quoted && instruction === '' && !mentioned) return { type: 'none' };
    if (msg.isForwarded) {
      return { type: 'request', intent: msg.kind === 'text' ? 'translate' : 'explain', instruction: '', target: { kind: 'self' } };
    }
    if (slash && opts.senderIsAdmin && ADMIN_COMMANDS[slash.word]) {
      return { type: 'admin', command: ADMIN_COMMANDS[slash.word]! };
    }
    if (slash && COMMANDS[slash.word]) {
      const intent = COMMANDS[slash.word]!;
      return { type: 'request', intent, instruction: slash.rest, target: slashTarget(msg, intent, slash.rest) };
    }
    if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, { kind: 'none' }) };
    if (msg.quoted) return { type: 'request', intent: instruction ? 'ask' : 'explain', instruction, target: targetFor(msg, { kind: 'none' }) };
    if (mentioned && instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' } };
    if (msg.kind === 'audio' || instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } };
    return { type: 'request', intent: 'ask', instruction, target: { kind: 'none' } };
  }

  // Group chat: silent unless explicitly invoked via slash command, @mention, or reply to bot.
  if (slash && COMMANDS[slash.word]) {
    const intent = COMMANDS[slash.word]!;
    return { type: 'request', intent, instruction: slash.rest, target: slashTarget(msg, intent, slash.rest) };
  }
  if (mentioned) {
    if (instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: targetFor(msg, { kind: 'previous' }) };
    return { type: 'request', intent: 'ask', instruction, target: targetFor(msg, { kind: 'none' }) };
  }
  if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, { kind: 'none' }) };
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
 * - Direct: inline `/t <text>` flips to opposite; text written in pt/zh replies in that language; otherwise `dmLang`.
 * - Group: `/t` or lone `@mention` flips to opposite of target (`pt ⇄ zh`); otherwise instruction language →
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
