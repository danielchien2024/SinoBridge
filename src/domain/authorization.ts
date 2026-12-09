import { brazilianMobileAlternate } from './identity.ts';

/**
 * Presence-based authorization (pure).
 * A group is served iff at least one *confirmed* authorizer is a participant.
 * Uncertainty (missing metadata or unresolved identities without a confirmed
 * authorizer) never authorizes and never triggers leaving: it suspends.
 */

export interface ResolvedPerson {
  /** Normalized JID as seen in the group (phone JID or LID). */
  jid: string;
  /** Phone digits, or null when the identity could not be resolved. */
  phone: string | null;
}

export type GroupAccess =
  | { status: 'authorized'; authorizers: string[] }
  | { status: 'unauthorized' }
  | { status: 'uncertain'; reason: 'metadata_unavailable' | 'no_participants' | 'unresolved_identities' };

/** Checks whether a phone digit string matches `authorizers` (including safe BR 9th-digit mobile alternate). */
export function hasAuthorizedPhone(phone: string, authorizers: ReadonlySet<string>): boolean {
  if (authorizers.has(phone)) return true;
  const alt = brazilianMobileAlternate(phone);
  return alt !== null && authorizers.has(alt);
}

/** `authorizers` holds phone digits and/or LID JIDs. */
export function isAuthorizer(person: ResolvedPerson, authorizers: ReadonlySet<string>): boolean {
  return (person.phone !== null && hasAuthorizedPhone(person.phone, authorizers)) || authorizers.has(person.jid);
}

export function evaluateGroupAccess(
  participants: readonly ResolvedPerson[] | null,
  authorizers: ReadonlySet<string>,
): GroupAccess {
  if (participants === null) return { status: 'uncertain', reason: 'metadata_unavailable' };
  if (participants.length === 0) return { status: 'uncertain', reason: 'no_participants' };
  const found = participants.filter((p) => isAuthorizer(p, authorizers)).map((p) => p.phone ?? p.jid);
  if (found.length > 0) return { status: 'authorized', authorizers: found };
  if (participants.some((p) => p.phone === null && !authorizers.has(p.jid))) {
    return { status: 'uncertain', reason: 'unresolved_identities' };
  }
  return { status: 'unauthorized' };
}
