import { detectLang, fold, hasHan, otherLang } from './text.ts';
import { jidUser, normalizeJid, refIds } from './identity.ts';
import type { AdminCommand, ChatType, InboundMessage, Intent, Lang, TargetRef } from './types.ts';

/**
 * Deterministic interaction rules (no AI involved):
 * - Group: bot @mention, reply to a bot message, or a slash command.
 * - Direct (authorized senders only): every message is a request.
 * - A lone mention means "help me understand" the quoted (or previous relevant) message.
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
  /** Sender is an administrator (only meaningful in direct chats). */
  senderIsAdmin: boolean;
  /** Preferred language in direct chats (default pt). */
  dmLang: Lang;
}

const COMMANDS: Record<string, Intent> = {
  t: 'translate', tr: 'translate', traduzir: 'translate', traduz: 'translate', traduza: 'translate',
  traducao: 'translate', translate: 'translate', '翻译': 'translate', '翻譯': 'translate', '译': 'translate',
  transcrever: 'transcribe', transcreva: 'transcribe', transcricao: 'transcribe', transcribe: 'transcribe',
  '转写': 'transcribe', '转录': 'transcribe', '听写': 'transcribe',
  e: 'explain', explicar: 'explain', explica: 'explain', explique: 'explain', explain: 'explain',
  '解释': 'explain', '解釋': 'explain',
  p: 'ask', perguntar: 'ask', pergunta: 'ask', ask: 'ask', sb: 'ask', '问': 'ask', '問': 'ask',
};

const ADMIN_COMMANDS: Record<string, AdminCommand> = {
  status: 'status', '状态': 'status',
  pausar: 'pause', pause: 'pause', '暂停': 'pause',
  retomar: 'resume', resume: 'resume', '恢复': 'resume',
};

/** Leading natural-language keywords (after a mention) that make the intent explicit. */
const KEYWORD_INTENTS: ReadonlyArray<[RegExp, Intent]> = [
  [/^(traduz\w*|traducao|translate)\b/u, 'translate'],
  [/^(翻译|翻譯)/u, 'translate'],
  [/^(transcrev\w*|transcri\w*|transcribe)\b/u, 'transcribe'],
  [/^(转写|转录|听写)/u, 'transcribe'],
  [/^(explic\w*|explain)\b/u, 'explain'],
  [/^(解释|解釋|什么意思|啥意思)/u, 'explain'],
];

/** Short target-language directives (e.g. "/t pt", "/t em chines") that still refer to a prior message. */
const LANG_DIRECTIVE = /^(em\s+|para\s+|pro\s+|pra\s+|in\s+|to\s+)?(pt|pt-br|portugues|zh|zh-cn|chines|mandarim|中文|汉语|普通话|葡语|葡萄牙语)$/u;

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
    const user = jidUser(id);
    const re = new RegExp(`@${user}\\b`, 'g');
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

function keywordIntent(instruction: string): Intent | null {
  const folded = fold(instruction);
  for (const [re, intent] of KEYWORD_INTENTS) if (re.test(folded)) return intent;
  return null;
}

function targetFor(msg: InboundMessage, fallback: TargetRef): TargetRef {
  return msg.quoted ? { kind: 'quoted', waId: msg.quoted.messageId } : fallback;
}

export function classifyInteraction(msg: InboundMessage, opts: ClassifyOptions): Interaction {
  if (msg.fromMe) return { type: 'none' };
  const { bot } = opts;
  const raw = (msg.text ?? '').trim();
  const mentionedById = msg.mentions.some((m) => isBotRef(m, bot));
  const stripped = stripBotMentions(raw, bot);
  const mentioned = mentionedById || stripped.mentioned;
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
    if (msg.isForwarded) {
      return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } };
    }
    if (slash && opts.senderIsAdmin) {
      const admin = ADMIN_COMMANDS[slash.word];
      if (admin) return { type: 'admin', command: admin };
    }
    if (slash) {
      const intent = COMMANDS[slash.word];
      if (intent) return { type: 'request', intent, instruction: slash.rest, target: targetFor(msg, { kind: 'self' }) };
    }
    if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, { kind: 'none' }) };
    if (msg.quoted) {
      return { type: 'request', intent: keywordIntent(instruction) ?? (instruction ? 'ask' : 'explain'), instruction, target: targetFor(msg, { kind: 'none' }) };
    }
    // Audio/media without text, or text in a foreign language: explain it in dmLang.
    const lang = detectLang(raw);
    if (msg.kind === 'audio' || raw === '' || (lang !== 'und' && lang !== opts.dmLang)) {
      return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } };
    }
    return { type: 'request', intent: keywordIntent(instruction) ?? 'ask', instruction, target: { kind: 'none' } };
  }

  // Group chat.
  if (slash) {
    const intent = COMMANDS[slash.word];
    if (intent) {
      const refersToPrevious =
        intent === 'transcribe' || slash.rest === '' || LANG_DIRECTIVE.test(fold(slash.rest));
      const fallback: TargetRef = intent === 'ask' ? { kind: 'none' } : refersToPrevious ? { kind: 'previous' } : { kind: 'self' };
      return { type: 'request', intent, instruction: slash.rest, target: targetFor(msg, fallback) };
    }
  }
  if (mentioned) {
    if (instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: targetFor(msg, { kind: 'previous' }) };
    const kw = keywordIntent(instruction);
    if (kw) return { type: 'request', intent: kw, instruction, target: targetFor(msg, { kind: 'previous' }) };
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
  /** True when the target content mixes pt and zh substantially or spans bilingual messages. */
  targetBilingual?: boolean;
  /** Dominant language of recent conversation context (fallback for bilingual/ambiguous group targets). */
  contextLang?: Lang | 'und' | null;
}

const PT_REPORTED_SPEECH = /\b(disse|falou|escreveu|mandou|enviou|como\s+(se\s+)?diz)\b[^.?!]{0,30}\b(em|no)\s+(chines|mandarim|portugues|pt(?:-br)?|zh)\b/u;
const EXPLICIT_ZH_PT = /\b(respond\w*|explic\w*|traduz\w*|fal\w*|escrev\w*|resum\w*|diz|diga|pode\s+\w+)?\s*(em|para|pro|pra)\s+(chines|mandarim|zh(?:-cn|-hans)?)\b/u;
const EXPLICIT_PT_PT = /\b(respond\w*|explic\w*|traduz\w*|fal\w*|escrev\w*|resum\w*|diz|diga|pode\s+\w+)?\s*(em|para|pro|pra)\s+(portugues|pt(?:-br)?)\b/u;
const EXPLICIT_ZH_CN = /(?:用|以|翻成|翻译成|换成|改为|转成)(?:简体)?(?:中文|汉语|普通话)/u;
const EXPLICIT_PT_CN = /(?:用|以|翻成|翻译成|换成|改为|转成)(?:巴西)?(?:葡语|葡萄牙语|葡文)/u;
const BARE_ZH_DIRECTIVE = /^(?:em\s+|para\s+|pro\s+|pra\s+|in\s+|to\s+)?(?:zh(?:-cn|-hans)?|chines|mandarim|中文|汉语|普通话)$/u;
const BARE_PT_DIRECTIVE = /^(?:em\s+|para\s+|pro\s+|pra\s+|in\s+|to\s+)?(?:pt(?:-br)?|portugues|葡语|葡萄牙语|葡文)$/u;

/**
 * Detects explicit output-language instructions (e.g. "responda em chinês", "/t pt", "用葡语解释"),
 * ignoring reported-speech mentions like "o que ele falou em chinês?".
 */
export function explicitResponseLang(instruction: string): Lang | null {
  const raw = instruction.trim();
  if (!raw) return null;
  if (EXPLICIT_PT_CN.test(raw)) return 'pt';
  if (EXPLICIT_ZH_CN.test(raw)) return 'zh';
  const f = fold(raw);
  if (BARE_PT_DIRECTIVE.test(f)) return 'pt';
  if (BARE_ZH_DIRECTIVE.test(f)) return 'zh';
  if (PT_REPORTED_SPEECH.test(f)) return null;
  const zhMatch = EXPLICIT_ZH_PT.exec(f);
  const ptMatch = EXPLICIT_PT_PT.exec(f);
  if (zhMatch && ptMatch) return zhMatch.index > ptMatch.index ? 'zh' : 'pt';
  if (zhMatch) return 'zh';
  if (ptMatch) return 'pt';
  return null;
}

function dominantProfileLang(p: LangProfile | null): Lang | null {
  if (!p || p.pt + p.zh < 3) return null;
  if (p.zh / (p.pt + p.zh) >= 0.6) return 'zh';
  if (p.pt / (p.pt + p.zh) >= 0.6) return 'pt';
  return null;
}

/**
 * Response language priority:
 * 1. Explicit output-language directive ("responda em chinês", "/t pt", "用葡语解释") — always wins.
 * 2. Group translation/comprehension (`translate` | `explain`):
 *    - Prioritize the opposite of the discussed content (`pt` ⇄ `zh`) when unambiguous.
 *    - When bilingual or ambiguous, use context (instruction language → requester profile → opposite of recent context → `dmLang`).
 * 3. Questions, continuations, verbatim transcriptions, and direct chats:
 *    - Instruction language (flipping inline DM `/t <text>` to the opposite language) → `dmLang` (DM) / requester profile (groups) → opposite of target → `pt`.
 */
export function resolveResponseLang(input: ResponseLangInput): Lang {
  const text = input.instruction.trim();
  const explicit = explicitResponseLang(text);
  if (explicit) return explicit;

  const instructionLang = detectLang(text);
  const meaningful = hasHan(text) || text.replace(/[^\p{L}]/gu, '').length >= 3;
  const profileLang = dominantProfileLang(input.requesterProfile);

  if (input.chatType === 'group' && (input.intent === 'translate' || input.intent === 'explain')) {
    if (!input.targetBilingual && (input.targetLang === 'pt' || input.targetLang === 'zh')) {
      return otherLang(input.targetLang);
    }
    if (meaningful && instructionLang !== 'und') return instructionLang;
    if (profileLang) return profileLang;
    if (input.contextLang === 'pt' || input.contextLang === 'zh') return otherLang(input.contextLang);
    return input.dmLang;
  }

  if (meaningful && instructionLang !== 'und') {
    if (
      input.chatType === 'direct' &&
      input.intent === 'translate' &&
      !input.targetBilingual &&
      (input.targetLang === 'pt' || input.targetLang === 'zh')
    ) {
      return otherLang(input.targetLang);
    }
    return instructionLang;
  }
  if (input.chatType === 'direct') return input.dmLang;
  if (profileLang) return profileLang;
  if (input.targetLang === 'pt' || input.targetLang === 'zh') return otherLang(input.targetLang);
  return 'pt';
}
