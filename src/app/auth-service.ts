import type { Config } from '../config.ts';
import { evaluateGroupAccess, isAuthorizer, type ResolvedPerson } from '../domain/authorization.ts';
import { normalizeJid, phoneJid, refIds } from '../domain/identity.ts';
import type { PersonRef } from '../domain/types.ts';
import type { ChatStatus, ResolvedIdentity, Store } from '../memory/store.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

export interface DirectAuthResult {
  authorized: boolean;
  admin: boolean;
  identity: ResolvedIdentity;
}

export interface ParticipantChange {
  action: 'add' | 'remove' | 'modify';
  participants: readonly PersonRef[];
}

/** Re-verify cached group status periodically even if a WhatsApp participant event is missed. */
const STATUS_RECHECK_TTL_MS = 2 * 60_000;

/**
 * Window during which participants explicitly reported as removed are excluded
 * if WhatsApp's eventually-consistent `groupMetadata` still echoes them.
 */
const RECENTLY_REMOVED_TTL_MS = 60_000;

/**
 * Presence-based authorization manager:
 * - A group is active iff at least one confirmed authorizer is present.
 * - Any uncertainty (missing metadata or unresolved LIDs with no confirmed authorizer)
 *   suspends processing and never triggers leaving.
 * - Unauthorized groups enter `pending_leave` immediately (ceasing all ingestion and replies)
 *   and are only left after `leaveConfirmDelayMs` AND a fresh re-confirmation showing still no authorizer.
 * - Direct messages are processed exclusively for authorizers; everyone else is ignored.
 */
export class AuthService {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly inFlightEval = new Map<string, Promise<ChatStatus>>();
  private readonly recentlyRemoved = new Map<string, Map<string, number>>();
  private readonly recentlyAdded = new Map<string, Map<string, { ref: PersonRef; expiresAt: number }>>();
  private evalGeneration = 0;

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

  /** Returns false only when the transport explicitly reports being disconnected. */
  isConnected(): boolean {
    return this.wa.isConnected ? this.wa.isConnected() : true;
  }

  /**
   * Single source of truth for whether a chat may currently process requests,
   * invoke Gemini, or receive replies/notices.
   */
  async isChatAuthorized(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    if (!chat) return false;
    if (chat.type === 'direct') return chat.status === 'active';
    return this.isGroupActive(chatId);
  }

  /** Checks whether a group is still authorized, awaiting any in-flight evaluation first. */
  async isGroupActive(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    const inflight = this.inFlightEval.get(chatId);
    if (inflight) await inflight;
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    return chat?.status === 'active' && chat.evaluatedAt !== null;
  }

  /**
   * Fast path for inbound group messages:
   * - Fails closed while disconnected without corrupting persisted chat status.
   * - Awaits any in-flight evaluation for this group first (never serves stale status).
   * - Reuses fresh cached `active` / `pending_leave` / `unauthorized` status within TTL
   *   (avoids redundant metadata fetches and stale reactivation after removal).
   * - Otherwise evaluates group membership before allowing storage or processing.
   */
  async checkGroupForMessage(chatId: string, chatName?: string): Promise<ChatStatus> {
    if (!this.isConnected()) return 'suspended';
    const inflight = this.inFlightEval.get(chatId);
    if (inflight) await inflight;
    if (!this.isConnected()) return 'suspended';
    const existing = this.store.getChat(chatId);
    const fresh = existing?.evaluatedAt !== null && existing?.evaluatedAt !== undefined && this.clock.now() - existing.evaluatedAt < STATUS_RECHECK_TTL_MS;
    if (fresh && (existing.status === 'active' || existing.status === 'pending_leave' || existing.status === 'unauthorized')) {
      return existing.status;
    }
    return this.evaluateGroup(chatId, chatName);
  }

  /**
   * Evaluates a group's membership (serialized per chat) and transitions its persisted status.
   * When `provided` is omitted, fetches participants from `WhatsAppPort`.
   */
  async evaluateGroup(
    chatId: string,
    chatName?: string,
    provided?: readonly PersonRef[] | null,
    opts: { ignoreTransientOverrides?: boolean; trigger?: string } = {},
  ): Promise<ChatStatus> {
    return this.enqueueEval(chatId, () => this.runEvaluateGroup(chatId, chatName, provided, opts));
  }

  private async enqueueEval(chatId: string, fn: () => Promise<ChatStatus>): Promise<ChatStatus> {
    const prev = this.inFlightEval.get(chatId);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(fn);
    this.inFlightEval.set(chatId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightEval.get(chatId) === run) {
        this.inFlightEval.delete(chatId);
      }
    }
  }

  /**
   * Re-evaluates a group immediately when membership changes (`remove`, `add`, `modify`).
   * - If the bot itself left/was removed (or the group is already `left`), marks/preserves `left`
   *   without issuing a `groupMetadata` query that would fail with `forbidden`.
   * - On `remove`, records removed participants and invalidates cached active freshness synchronously.
   * - On `add`, clears removal filter and records added participants briefly so stale `groupMetadata`
   *   never delays reactivation after an authorizer rejoins.
   */
  async onParticipantsChanged(
    chatId: string,
    change?: ParticipantChange | readonly PersonRef[] | null,
  ): Promise<ChatStatus> {
    const now = this.clock.now();
    if (change && !Array.isArray(change) && 'action' in change) {
      if (change.action === 'remove') {
        if (this.includesBot(change.participants, now)) {
          this.recentlyRemoved.delete(chatId);
          this.recentlyAdded.delete(chatId);
          return this.enqueueEval(chatId, async () => {
            const existing = this.store.ensureChat(chatId, 'group', null, now);
            if (existing.status !== 'left') {
              this.store.setChatStatus(chatId, 'left', 'bot_removed', null, this.clock.now());
              this.log.info('auth.group_bot_removed', { chatId, prevStatus: existing.status });
            }
            return 'left';
          });
        }
        if (this.store.getChat(chatId)?.status === 'left') return 'left';
        this.clearAdded(chatId, change.participants);
        this.recordRemoved(chatId, change.participants, now);
        this.store.invalidateActiveGroups(chatId);
      } else if (change.action === 'add') {
        this.clearRemoved(chatId, change.participants);
        this.recordAdded(chatId, change.participants, now);
      } else if (this.store.getChat(chatId)?.status === 'left') {
        return 'left';
      }
      return this.evaluateGroup(chatId, undefined, undefined, { trigger: `participants_${change.action}` });
    }
    return this.evaluateGroup(chatId, undefined, change as readonly PersonRef[] | null | undefined, {
      trigger: 'participants_changed',
    });
  }

  /**
   * Invalidates cached active group authorizations synchronously upon transport disconnect
   * (or startup) so no in-flight work or queued transcription runs on stale presence.
   */
  onDisconnect(): void {
    this.evalGeneration++;
    this.recentlyAdded.clear();
    this.store.invalidateActiveGroups();
  }

  /**
   * Invalidates all cached active authorizations synchronously before re-evaluating every
   * tracked group, so inbound messages arriving mid-reconnect cannot run on stale status.
   */
  async onReconnect(): Promise<void> {
    this.recentlyAdded.clear();
    this.store.invalidateActiveGroups();
    const groups = this.store.listChats(['active', 'suspended', 'pending_leave', 'unknown'], 'group');
    for (const g of groups) {
      if (!this.isConnected()) return;
      await this.evaluateGroup(g.id, undefined, undefined, { trigger: 'reconnect' });
    }
  }

  /**
   * Processes groups whose confirmation delay has elapsed: re-fetches participants
   * freshly (ignoring any short-lived removal filter) and only leaves if still confirmed unauthorized.
   */
  async processPendingLeaves(): Promise<string[]> {
    if (this.config.unauthorizedGroupAction !== 'leave') return [];
    const now = this.clock.now();
    const pending = this.store.listChats(['pending_leave'], 'group');
    const left: string[] = [];

    for (const g of pending) {
      if (g.leaveAfter === null || g.leaveAfter > now) continue;
      const rechecked = await this.evaluateGroup(g.id, undefined, undefined, {
        ignoreTransientOverrides: true,
        trigger: 'pending_leave_confirm',
      });
      if (rechecked !== 'pending_leave') continue;
      try {
        await this.wa.leaveGroup(g.id);
        this.recentlyRemoved.delete(g.id);
        this.recentlyAdded.delete(g.id);
        this.store.setChatStatus(g.id, 'left', 'confirmed_unauthorized', null, this.clock.now());
        this.log.info('auth.group_left', { chatId: g.id });
        left.push(g.id);
      } catch (err) {
        this.log.error('auth.group_leave_failed', { chatId: g.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return left;
  }

  private async runEvaluateGroup(
    chatId: string,
    chatName: string | undefined,
    provided: readonly PersonRef[] | null | undefined,
    opts: { ignoreTransientOverrides?: boolean; trigger?: string },
  ): Promise<ChatStatus> {
    const now = this.clock.now();
    const gen = this.evalGeneration;
    const prev = this.store.ensureChat(chatId, 'group', chatName ?? null, now);

    let rawParticipants: readonly PersonRef[] | null;
    if (provided !== undefined) {
      rawParticipants = provided;
    } else if (!this.isConnected()) {
      return 'suspended';
    } else {
      try {
        rawParticipants = await this.wa.getGroupParticipants(chatId);
      } catch (err) {
        this.log.warn('auth.metadata_error', { chatId, error: err instanceof Error ? err.message : String(err) });
        rawParticipants = null;
      }
      // A disconnect happened while fetching metadata: never cache stale presence as active.
      if (this.evalGeneration !== gen || !this.isConnected()) {
        return 'suspended';
      }
    }

    const { access, participantCount, staleRemovedFiltered, staleAddedMerged } = this.evaluateParticipants(
      chatId,
      rawParticipants,
      now,
      opts.ignoreTransientOverrides === true,
    );

    if (staleRemovedFiltered > 0 || staleAddedMerged > 0) {
      this.log.warn('auth.group_stale_metadata_adjusted', {
        chatId,
        staleRemovedFiltered,
        staleAddedMerged,
        trigger: opts.trigger ?? 'evaluate',
      });
    }

    if (access.status === 'authorized') {
      this.store.setChatStatus(chatId, 'active', null, null, now);
      if (prev.status !== 'active' || opts.trigger) {
        this.log.info('auth.group_authorized', {
          chatId,
          prevStatus: prev.status,
          participantCount,
          authorizerCount: access.authorizers.length,
          trigger: opts.trigger ?? 'evaluate',
        });
      }
      return 'active';
    }

    if (access.status === 'uncertain') {
      this.store.setChatStatus(chatId, 'suspended', access.reason, null, now);
      this.log.warn('auth.group_suspended', {
        chatId,
        prevStatus: prev.status,
        reason: access.reason,
        participantCount,
        trigger: opts.trigger ?? 'evaluate',
      });
      return 'suspended';
    }

    // Unauthorized (every non-bot participant resolved and none is an authorizer).
    if (this.config.unauthorizedGroupAction === 'ignore') {
      this.store.setChatStatus(chatId, 'unauthorized', 'no_authorizer', null, now);
      this.log.info('auth.group_unauthorized_ignored', { chatId, prevStatus: prev.status, participantCount });
      return 'unauthorized';
    }

    // Preserve existing confirmation deadline if already pending_leave.
    const leaveAfter =
      prev.status === 'pending_leave' && prev.leaveAfter !== null ? prev.leaveAfter : now + this.config.leaveConfirmDelayMs;
    this.store.setChatStatus(chatId, 'pending_leave', 'no_authorizer', leaveAfter, now);
    if (prev.status !== 'pending_leave' || opts.trigger) {
      this.log.info('auth.group_pending_leave', {
        chatId,
        prevStatus: prev.status,
        participantCount,
        leaveAfter,
        trigger: opts.trigger ?? 'evaluate',
      });
    }
    return 'pending_leave';
  }

  private evaluateParticipants(
    chatId: string,
    raw: readonly PersonRef[] | null,
    now: number,
    ignoreTransientOverrides: boolean,
  ) {
    if (raw === null) {
      return { access: evaluateGroupAccess(null, this.config.authorizers), participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }
    const addedRefs = ignoreTransientOverrides ? [] : this.activeAddedRefs(chatId, now);
    if (raw.length === 0 && addedRefs.length === 0) {
      return { access: evaluateGroupAccess([], this.config.authorizers), participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }

    const botIds = this.wa.getBotIdentity().ids;
    const removedSet = ignoreTransientOverrides ? null : this.activeRemovedKeys(chatId, now);
    const others: ResolvedPerson[] = [];
    const seenKeys = new Set<string>();
    let staleRemovedFiltered = 0;
    let staleAddedMerged = 0;

    for (const p of raw) {
      const resolved = this.store.resolve(p, now);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k))) continue;
      if (removedSet && keys.some((k) => removedSet.has(k))) {
        staleRemovedFiltered++;
        continue;
      }
      for (const k of keys) seenKeys.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
    }

    // Merge recently added participants omitted by eventually-consistent groupMetadata.
    for (const p of addedRefs) {
      const resolved = this.store.resolve(p, now);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k) || seenKeys.has(k))) continue;
      if (removedSet && keys.some((k) => removedSet.has(k))) continue;
      for (const k of keys) seenKeys.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
      staleAddedMerged++;
    }

    if (others.length === 0) {
      return { access: { status: 'unauthorized' as const }, participantCount: 0, staleRemovedFiltered, staleAddedMerged };
    }
    return {
      access: evaluateGroupAccess(others, this.config.authorizers),
      participantCount: others.length,
      staleRemovedFiltered,
      staleAddedMerged,
    };
  }

  private includesBot(refs: readonly PersonRef[], now: number): boolean {
    const botIds = this.wa.getBotIdentity().ids;
    if (botIds.size === 0) return false;
    return refs.some((ref) => {
      const resolved = this.store.resolve(ref, now);
      return this.identityKeys(ref, resolved).some((k) => botIds.has(k));
    });
  }

  private identityKeys(ref: PersonRef, resolved: ResolvedIdentity): string[] {
    const ids = refIds(ref);
    const out = [normalizeJid(resolved.jid), normalizeJid(resolved.personId)];
    if (ids.lid) out.push(ids.lid);
    if (resolved.phone) out.push(resolved.phone, phoneJid(resolved.phone));
    return out;
  }

  private recordRemoved(chatId: string, refs: readonly PersonRef[], now: number): void {
    if (refs.length === 0) return;
    let map = this.recentlyRemoved.get(chatId);
    if (!map) {
      map = new Map();
      this.recentlyRemoved.set(chatId, map);
    }
    const expiresAt = now + RECENTLY_REMOVED_TTL_MS;
    for (const ref of refs) {
      const resolved = this.store.resolve(ref, now);
      for (const k of this.identityKeys(ref, resolved)) {
        map.set(k, expiresAt);
      }
    }
  }

  private clearRemoved(chatId: string, refs: readonly PersonRef[]): void {
    const map = this.recentlyRemoved.get(chatId);
    if (!map || refs.length === 0) return;
    const now = this.clock.now();
    for (const ref of refs) {
      const resolved = this.store.resolve(ref, now);
      for (const k of this.identityKeys(ref, resolved)) {
        map.delete(k);
      }
    }
    if (map.size === 0) this.recentlyRemoved.delete(chatId);
  }

  private activeRemovedKeys(chatId: string, now: number): Set<string> | null {
    const map = this.recentlyRemoved.get(chatId);
    if (!map) return null;
    const active = new Set<string>();
    for (const [k, exp] of map) {
      if (exp > now) active.add(k);
      else map.delete(k);
    }
    if (map.size === 0) this.recentlyRemoved.delete(chatId);
    return active.size > 0 ? active : null;
  }

  private recordAdded(chatId: string, refs: readonly PersonRef[], now: number): void {
    if (refs.length === 0) return;
    let map = this.recentlyAdded.get(chatId);
    if (!map) {
      map = new Map();
      this.recentlyAdded.set(chatId, map);
    }
    const expiresAt = now + RECENTLY_REMOVED_TTL_MS;
    for (const ref of refs) {
      const resolved = this.store.resolve(ref, now);
      map.set(resolved.personId, { ref, expiresAt });
    }
  }

  private clearAdded(chatId: string, refs: readonly PersonRef[]): void {
    const map = this.recentlyAdded.get(chatId);
    if (!map || refs.length === 0) return;
    const now = this.clock.now();
    const removeKeys = new Set<string>();
    for (const ref of refs) {
      const resolved = this.store.resolve(ref, now);
      for (const k of this.identityKeys(ref, resolved)) removeKeys.add(k);
    }
    for (const [personId, entry] of map) {
      const resolved = this.store.resolve(entry.ref, now);
      if (this.identityKeys(entry.ref, resolved).some((k) => removeKeys.has(k))) {
        map.delete(personId);
      }
    }
    if (map.size === 0) this.recentlyAdded.delete(chatId);
  }

  private activeAddedRefs(chatId: string, now: number): PersonRef[] {
    const map = this.recentlyAdded.get(chatId);
    if (!map) return [];
    const active: PersonRef[] = [];
    for (const [personId, entry] of map) {
      if (entry.expiresAt > now) active.push(entry.ref);
      else map.delete(personId);
    }
    if (map.size === 0) this.recentlyAdded.delete(chatId);
    return active;
  }
}
