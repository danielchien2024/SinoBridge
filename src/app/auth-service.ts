import type { Config } from '../config.ts';
import { evaluateGroupAccess, isAuthorizer, type ResolvedPerson } from '../domain/authorization.ts';
import { normalizeJid } from '../domain/identity.ts';
import type { PersonRef } from '../domain/types.ts';
import type { ChatStatus, ResolvedIdentity, Store } from '../memory/store.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

export interface DirectAuthResult {
  authorized: boolean;
  admin: boolean;
  identity: ResolvedIdentity;
}

/**
 * Presence-based authorization manager:
 * - A group is active iff at least one confirmed authorizer is present.
 * - Any uncertainty (missing metadata or unresolved LIDs with no confirmed authorizer)
 *   suspends processing and never triggers leaving.
 * - Unauthorized groups enter `pending_leave` and are only left after `leaveConfirmDelayMs`
 *   AND a fresh re-confirmation showing still no authorizer.
 * - Direct messages are processed exclusively for authorizers; everyone else is ignored.
 */
export class AuthService {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;

  constructor(deps: { store: Store; wa: WhatsAppPort; config: Config; clock: Clock; log: Logger }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
  }

  /** Persists LID↔phone links whenever the transport reports contacts or participants. */
  registerIdentities(refs: readonly PersonRef[]): void {
    const now = this.clock.now();
    for (const ref of refs) this.store.resolve(ref, now);
  }

  checkDirectSender(sender: PersonRef): DirectAuthResult {
    const now = this.clock.now();
    const identity = this.store.resolve(sender, now);
    const person: ResolvedPerson = { jid: identity.jid, phone: identity.phone };
    const authorized = isAuthorizer(person, this.config.authorizers);
    const admin = authorized && isAuthorizer(person, this.config.admins);
    return { authorized, admin, identity };
  }

  /**
   * Fast path for inbound group messages: returns cached `active` status,
   * otherwise evaluates group membership before allowing storage or processing.
   */
  async checkGroupForMessage(chatId: string, chatName?: string): Promise<ChatStatus> {
    const existing = this.store.getChat(chatId);
    if (existing?.status === 'active') return 'active';
    return this.evaluateGroup(chatId, chatName);
  }

  /**
   * Evaluates a group's membership and transitions its persisted status.
   * When `provided` is omitted, fetches participants from `WhatsAppPort`.
   */
  async evaluateGroup(chatId: string, chatName?: string, provided?: readonly PersonRef[] | null): Promise<ChatStatus> {
    const now = this.clock.now();
    const prev = this.store.ensureChat(chatId, 'group', chatName ?? null, now);

    let rawParticipants: readonly PersonRef[] | null;
    if (provided !== undefined) {
      rawParticipants = provided;
    } else {
      try {
        rawParticipants = await this.wa.getGroupParticipants(chatId);
      } catch (err) {
        this.log.warn('auth.metadata_error', { chatId, error: err instanceof Error ? err.message : String(err) });
        rawParticipants = null;
      }
    }

    const access = this.evaluateParticipants(rawParticipants, now);

    if (access.status === 'authorized') {
      this.store.setChatStatus(chatId, 'active', null, null, now);
      if (prev.status !== 'active') {
        this.log.info('auth.group_authorized', { chatId, prevStatus: prev.status, authorizerCount: access.authorizers.length });
      }
      return 'active';
    }

    if (access.status === 'uncertain') {
      this.store.setChatStatus(chatId, 'suspended', access.reason, null, now);
      this.log.warn('auth.group_suspended', { chatId, reason: access.reason });
      return 'suspended';
    }

    // Unauthorized (every non-bot participant resolved and none is an authorizer).
    if (this.config.unauthorizedGroupAction === 'ignore') {
      this.store.setChatStatus(chatId, 'unauthorized', 'no_authorizer', null, now);
      this.log.info('auth.group_unauthorized_ignored', { chatId });
      return 'unauthorized';
    }

    // Preserve existing confirmation deadline if already pending_leave.
    const leaveAfter =
      prev.status === 'pending_leave' && prev.leaveAfter !== null ? prev.leaveAfter : now + this.config.leaveConfirmDelayMs;
    this.store.setChatStatus(chatId, 'pending_leave', 'no_authorizer', leaveAfter, now);
    if (prev.status !== 'pending_leave') {
      this.log.info('auth.group_pending_leave', { chatId, leaveAfter });
    }
    return 'pending_leave';
  }

  /** Re-evaluates a group immediately when participants join, leave, or are updated. */
  async onParticipantsChanged(chatId: string, participants?: readonly PersonRef[] | null): Promise<ChatStatus> {
    return this.evaluateGroup(chatId, undefined, participants);
  }

  /** Re-evaluates all tracked groups after a reconnect so stale authorizations cannot linger. */
  async onReconnect(): Promise<void> {
    const groups = this.store.listChats(['active', 'suspended', 'pending_leave', 'unknown'], 'group');
    for (const g of groups) {
      await this.evaluateGroup(g.id);
    }
  }

  /**
   * Processes groups whose confirmation delay has elapsed: re-fetches participants
   * freshly and only leaves if still confirmed unauthorized.
   */
  async processPendingLeaves(): Promise<string[]> {
    if (this.config.unauthorizedGroupAction !== 'leave') return [];
    const now = this.clock.now();
    const pending = this.store.listChats(['pending_leave'], 'group');
    const left: string[] = [];

    for (const g of pending) {
      if (g.leaveAfter === null || g.leaveAfter > now) continue;
      // Fresh re-confirmation right before leaving.
      const rechecked = await this.evaluateGroup(g.id);
      if (rechecked !== 'pending_leave') continue;
      try {
        await this.wa.leaveGroup(g.id);
        this.store.setChatStatus(g.id, 'left', 'confirmed_unauthorized', null, this.clock.now());
        this.log.info('auth.group_left', { chatId: g.id });
        left.push(g.id);
      } catch (err) {
        this.log.error('auth.group_leave_failed', { chatId: g.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return left;
  }

  private evaluateParticipants(raw: readonly PersonRef[] | null, now: number) {
    if (raw === null) return evaluateGroupAccess(null, this.config.authorizers);
    if (raw.length === 0) return evaluateGroupAccess([], this.config.authorizers);

    const botIds = this.wa.getBotIdentity().ids;
    const others: ResolvedPerson[] = [];
    for (const p of raw) {
      const resolved = this.store.resolve(p, now);
      if (botIds.has(normalizeJid(resolved.jid)) || botIds.has(normalizeJid(resolved.personId))) continue;
      others.push({ jid: resolved.jid, phone: resolved.phone });
    }
    // Bot is the only remaining member in the group -> confirmed unauthorized.
    if (others.length === 0) return { status: 'unauthorized' as const };
    return evaluateGroupAccess(others, this.config.authorizers);
  }
}
