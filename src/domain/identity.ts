import type { PersonRef } from './types.ts';

/**
 * WhatsApp identifier helpers.
 * - Phone JID: `5511999999999@s.whatsapp.net` (legacy `@c.us`), optional device suffix `:12`.
 * - LID: `123456789012345@lid` (privacy identifier; may hide the phone number).
 * - Group: `<id>@g.us`.
 */

export function normalizeJid(jid: string): string {
  const trimmed = jid.trim().toLowerCase();
  const at = trimmed.indexOf('@');
  if (at < 0) return trimmed;
  let user = trimmed.slice(0, at);
  let server = trimmed.slice(at + 1);
  const colon = user.indexOf(':');
  if (colon >= 0) user = user.slice(0, colon);
  if (server === 'c.us') server = 's.whatsapp.net';
  return `${user}@${server}`;
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us');
}

export function isLidJid(jid: string): boolean {
  return normalizeJid(jid).endsWith('@lid');
}

export function isPhoneJid(jid: string): boolean {
  return normalizeJid(jid).endsWith('@s.whatsapp.net');
}

/** Digits only; returns null if not a plausible E.164 number (8–15 digits). */
export function normalizePhone(value: string): string | null {
  const digits = value.replace(/[\s+\-().]/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

/**
 * Returns the 12↔13-digit alternate form ONLY for Brazilian mobile numbers
 * migrated under ANATEL's 9th-digit rule (`55 + DDD(11–99) + [9]? + [6–9]XXXXXXX`).
 *
 * Strictly returns null for:
 * - non-Brazilian numbers,
 * - invalid DDDs (containing 0),
 * - Brazilian landlines (`2–5`) and post-2016 `9[0–5]` mobile numbers whose 8-digit
 *   form could collide with a distinct landline subscriber.
 */
export function brazilianMobileAlternate(phone: string): string | null {
  const m13 = /^55([1-9][1-9])9([6-9]\d{7})$/.exec(phone);
  if (m13) return `55${m13[1]}${m13[2]}`;
  const m12 = /^55([1-9][1-9])([6-9]\d{7})$/.exec(phone);
  if (m12) return `55${m12[1]}9${m12[2]}`;
  return null;
}

export function phoneFromJid(jid: string): string | null {
  const n = normalizeJid(jid);
  if (!n.endsWith('@s.whatsapp.net')) return null;
  return normalizePhone(n.slice(0, n.indexOf('@')));
}

export function phoneJid(phone: string): string {
  return `${phone}@s.whatsapp.net`;
}

export function jidUser(jid: string): string {
  const n = normalizeJid(jid);
  const at = n.indexOf('@');
  return at < 0 ? n : n.slice(0, at);
}

/** Extracts every identifier a PersonRef carries, normalized. */
export function refIds(ref: PersonRef): { phone: string | null; lid: string | null; jid: string } {
  const jid = normalizeJid(ref.jid);
  const phone = (ref.phone ? normalizePhone(ref.phone) : null) ?? phoneFromJid(jid);
  const lid = ref.lid ? normalizeJid(ref.lid) : isLidJid(jid) ? jid : null;
  return { phone, lid, jid };
}
