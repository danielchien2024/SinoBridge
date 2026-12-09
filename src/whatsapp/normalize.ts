// Portions adapted from WispBot (https://github.com/najibelmokhtari/wispbot)
// Copyright (c) 2026 Najib El Mokhtari — MIT License (see THIRD_PARTY_NOTICES.md)

import {
  BufferJSON,
  getContentType,
  normalizeMessageContent,
  type Contact,
  type GroupParticipant,
  type LIDMapping,
  type WACallEvent,
  type WAContextInfo,
  type WAMessage,
  type WAMessageContent,
  type WAMessageKey,
} from 'baileys';
import { isGroupJid, isLidJid, normalizeJid, phoneFromJid } from '../domain/identity.ts';
import type { AudioInfo, InboundCall, InboundMessage, MessageKind, PersonRef, QuotedRef } from '../domain/types.ts';

const IGNORED_CONTENT_TYPES = new Set<string>([
  'protocolMessage',
  'reactionMessage',
  'encReactionMessage',
  'senderKeyDistributionMessage',
  'fastRatchetKeySenderKeyDistributionMessage',
  'messageContextInfo',
  'pollUpdateMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'call',
  'bcallMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
]);

/** Converts Baileys v7 JID + optional alternate JID (LID or PN) into a clean PersonRef. */
export function buildPersonRef(primaryJid: string, altJid?: string | null): PersonRef {
  const jid = normalizeJid(primaryJid);
  const alt = altJid ? normalizeJid(altJid) : null;
  const phone = phoneFromJid(jid) ?? (alt ? phoneFromJid(alt) : null);
  const lid = isLidJid(jid) ? jid : alt && isLidJid(alt) ? alt : null;
  return {
    jid,
    ...(phone ? { phone } : {}),
    ...(lid ? { lid } : {}),
  };
}

/** Normalizes Baileys v7 GroupParticipant entries (preserving both phoneNumber and LID). */
export function normalizeGroupParticipants(participants: readonly (GroupParticipant | string)[]): PersonRef[] {
  const out: PersonRef[] = [];
  for (const p of participants) {
    if (typeof p === 'string') {
      if (p) out.push(buildPersonRef(p));
      continue;
    }
    if (!p?.id) continue;
    const jid = normalizeJid(p.id);
    const lid = p.lid ? normalizeJid(p.lid) : isLidJid(jid) ? jid : null;
    const phone =
      (p.phoneNumber ? phoneFromJid(p.phoneNumber) : null) ??
      phoneFromJid(jid);
    out.push({
      jid,
      ...(phone ? { phone } : {}),
      ...(lid ? { lid } : {}),
    });
  }
  return out;
}

/** Extracts PersonRefs with both LID and phone from Baileys contacts, lid-mappings, or message keys. */
export function extractIdentityRefsFromContacts(contacts: readonly Partial<Contact>[]): PersonRef[] {
  const out: PersonRef[] = [];
  for (const c of contacts) {
    const id = c.id ? normalizeJid(c.id) : null;
    const lid = c.lid ? normalizeJid(c.lid) : id && isLidJid(id) ? id : null;
    const phone = (c.phoneNumber ? phoneFromJid(c.phoneNumber) : null) ?? (id ? phoneFromJid(id) : null);
    if (lid && phone) out.push({ jid: lid, lid, phone });
  }
  return out;
}

export function extractIdentityRefFromLidMapping(mapping: LIDMapping): PersonRef | null {
  const lid = mapping.lid ? normalizeJid(mapping.lid) : null;
  const phone = mapping.pn ? phoneFromJid(mapping.pn) : null;
  if (!lid || !phone) return null;
  return { jid: lid, lid, phone };
}

export function extractIdentityRefsFromKey(key: WAMessageKey): PersonRef[] {
  const out: PersonRef[] = [];
  if (key.participant && key.participantAlt) {
    const ref = buildPersonRef(key.participant, key.participantAlt);
    if (ref.lid && ref.phone) out.push(ref);
  }
  if (key.remoteJid && key.remoteJidAlt && !isGroupJid(key.remoteJid)) {
    const ref = buildPersonRef(key.remoteJid, key.remoteJidAlt);
    if (ref.lid && ref.phone) out.push(ref);
  }
  return out;
}

function toTimestampMs(raw: WAMessage['messageTimestamp'], fallbackMs: number): number {
  if (raw === null || raw === undefined) return fallbackMs;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    return n > 1e12 ? n : n * 1000;
  }
  if (typeof raw === 'object' && 'toNumber' in raw && typeof raw.toNumber === 'function') {
    const n = raw.toNumber();
    return n > 1e12 ? n : n * 1000;
  }
  return fallbackMs;
}

function extractTextFromContent(content: WAMessageContent): string {
  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ''
  );
}

function extractContextInfo(content: WAMessageContent): WAContextInfo | undefined {
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.stickerMessage?.contextInfo ??
    undefined
  );
}

function mapKind(contentType: string): MessageKind {
  if (contentType === 'conversation' || contentType === 'extendedTextMessage') return 'text';
  if (contentType === 'audioMessage') return 'audio';
  if (contentType === 'imageMessage') return 'image';
  if (contentType === 'videoMessage') return 'video';
  if (contentType === 'documentMessage') return 'document';
  if (contentType === 'stickerMessage') return 'sticker';
  return 'other';
}

function extractQuoted(ctx: WAContextInfo | undefined): QuotedRef | undefined {
  if (!ctx?.stanzaId || !ctx.quotedMessage) return undefined;
  const unwrapped = normalizeMessageContent(ctx.quotedMessage);
  const quotedText = unwrapped ? extractTextFromContent(unwrapped).trim() : '';
  return {
    messageId: ctx.stanzaId,
    ...(ctx.participant ? { sender: buildPersonRef(ctx.participant) } : {}),
    ...(quotedText ? { text: quotedText } : {}),
  };
}

/**
 * Serializes only the minimal WhatsApp download pointer (key + audioMessage metadata, never audio bytes)
 * so pending transcriptions survive restarts, 503 retries, and budget deferrals. Purged to NULL once done.
 */
export function serializeAudioMediaRef(raw: WAMessage): string | null {
  const inner = normalizeMessageContent(raw.message);
  if (!inner?.audioMessage || !raw.key) return null;
  const { contextInfo: _ctx, waveform: _wf, ...audioMeta } = inner.audioMessage;
  return JSON.stringify({ key: raw.key, message: { audioMessage: audioMeta } }, BufferJSON.replacer);
}

/** Restores a minimal WAMessage download descriptor from a persisted `media_ref` string. */
export function deserializeAudioMediaRef(mediaRef: string): WAMessage | null {
  if (!mediaRef.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(mediaRef, BufferJSON.reviver) as WAMessage;
    return parsed?.key && parsed?.message?.audioMessage ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a Baileys v7 WAMessage into a transport-agnostic InboundMessage.
 * Returns null for non-content/protocol/status/newsletter messages.
 */
export function normalizeMessage(
  raw: WAMessage,
  opts: { chatName?: string; mediaRef?: string; offline?: boolean; nowMs?: number } = {},
): InboundMessage | null {
  const remoteJid = raw.key?.remoteJid;
  const messageId = raw.key?.id;
  if (!remoteJid || !messageId) return null;
  if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter') || raw.isGroupStatus) return null;
  if (!raw.message) return null;

  const content = normalizeMessageContent(raw.message);
  if (!content) return null;

  const contentType = getContentType(content);
  if (!contentType || IGNORED_CONTENT_TYPES.has(contentType)) return null;

  const chatId = normalizeJid(remoteJid);
  const group = isGroupJid(chatId);
  const senderPrimary = group ? (raw.key.participant ?? chatId) : chatId;
  const senderAlt = group ? raw.key.participantAlt : raw.key.remoteJidAlt;
  const sender = buildPersonRef(senderPrimary, senderAlt);

  const kind = mapKind(contentType);
  const text = extractTextFromContent(content);
  const ctx = extractContextInfo(content);
  const mentions = (ctx?.mentionedJid ?? []).map(normalizeJid);
  const isForwarded = ctx?.isForwarded === true || (ctx?.forwardingScore ?? 0) > 0;
  const quoted = extractQuoted(ctx);

  let audio: AudioInfo | undefined;
  const audioMediaRef = kind === 'audio' && content.audioMessage ? (opts.mediaRef ?? serializeAudioMediaRef(raw)) : null;
  if (kind === 'audio' && content.audioMessage && audioMediaRef) {
    const rawMime = content.audioMessage.mimetype ?? 'audio/ogg';
    const cleanMime = rawMime.split(';')[0]?.trim() || 'audio/ogg';
    audio = {
      seconds: Math.max(1, Number(content.audioMessage.seconds ?? 1)),
      mimeType: cleanMime,
      mediaRef: audioMediaRef,
    };
  }

  return {
    chatId,
    chatType: group ? 'group' : 'direct',
    ...(opts.chatName ? { chatName: opts.chatName } : {}),
    messageId,
    sender,
    ...(raw.pushName ? { senderName: raw.pushName } : {}),
    timestamp: toTimestampMs(raw.messageTimestamp, opts.nowMs ?? Date.now()),
    kind,
    ...(text ? { text } : {}),
    ...(audio ? { audio } : {}),
    ...(quoted ? { quoted } : {}),
    mentions,
    isForwarded,
    fromMe: raw.key.fromMe === true,
    ...(opts.offline ? { offline: true } : {}),
  };
}

/** Normalizes a Baileys v7 WACallEvent into an InboundCall (only for active incoming offers). */
export function normalizeCall(ev: WACallEvent): InboundCall | null {
  if (ev.status !== 'offer' || ev.offline) return null;
  const from = buildPersonRef(ev.from, ev.callerPn);
  const chatId = normalizeJid(ev.groupJid ?? ev.chatId);
  return {
    callId: ev.id,
    from,
    chatId,
    isGroup: ev.isGroup === true || isGroupJid(chatId),
    isVideo: ev.isVideo === true,
  };
}
