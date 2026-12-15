import type { Config } from '../config.ts';
import { evaluateGroupAccess, isAuthorizer, type ResolvedPerson } from '../domain/authorization.ts';
import { normalizeJid, phoneJid, refIds } from '../domain/identity.ts';
import type { PersonRef, StoredMessage } from '../domain/types.ts';
import type { ChatRow, ChatStatus, ResolvedIdentity, Store } from '../memory/store.ts';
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
/** Window compensating for WhatsApp's eventually-consistent `groupMetadata` right after add/remove. */
const TRANSIENT_OVERRIDE_TTL_MS = 60_000;
/** Tolerance for network/audio-upload delay on a group's very first live evaluation. */
const FIRST_CHECK_ICE_SLACK_MS = 60_000;

interface TransientGroupState {
  removed: Map<string, number>;
  added: Map<string, { ref: PersonRef; expiresAt: number }>;
}

/**
 * Presence-based authorization manager:
 * - A group is active iff at least one confirmed authorizer is present.
 * - Uncertainty (missing metadata or unresolved LIDs with no confirmed authorizer) suspends without leaving.
 * - Unauthorized groups enter `pending_leave` immediately and are only left after `leaveConfirmDelayMs`
 *   plus a fresh re-confirmation showing still no authorizer.
 * - Direct messages are processed exclusively for authorizers; everyone else is ignored.
 */
export class AuthService {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly inFlightEval = new Map<string, Promise<ChatStatus>>();
  private readonly transient = new Map<string, TransientGroupState>();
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
    const identity = this.store.resolve(sender, this.clock.now());
    const person: ResolvedPerson = { jid: identity.jid, phone: identity.phone };
    const authorized = isAuthorizer(person, this.config.authorizers);
    return { authorized, admin: authorized && isAuthorizer(person, this.config.admins), identity };
  }

  get iceMemoryScope(): string | undefined {
    return this.config.iceId ? 'ice:' + this.config.iceId : undefined;
  }

  private resolveIce(now: number): ResolvedIdentity | null {
    const principal = this.config.iceId;
    if (!principal) return null;
    return this.store.resolve({ jid: principal.includes('@') ? principal : phoneJid(principal) }, now);
  }

  isIce(ref: PersonRef): boolean {
    const now = this.clock.now();
    const ice = this.resolveIce(now);
    if (!ice) return false;
    const resolved = this.store.resolve(ref, now);
    return resolved.jid === ice.jid || resolved.personId === ice.personId;
  }

  /** Project the resolved author for the model without changing the stored WhatsApp name. */
  contextMessage(message: StoredMessage): StoredMessage {
    return !message.isBot && this.isIce({ jid: message.senderId }) ? { ...message, senderName: 'ICE' } : message;
  }

  private async confirmIceGroup(chatId: string): Promise<boolean> {
    return !!this.config.iceId && await this.isChatAuthorized(chatId) && this.store.hasIcePresence(chatId, this.config.iceId);
  }

  async iceGroups(): Promise<ChatRow[]> {
    // Group activity and reconnects re-evaluate suspended groups independently of private requests.
    const groups = this.store.listGroups(['active']);
    const confirmed = await Promise.all(groups.map(group => this.confirmIceGroup(group.id)));
    return groups.filter((_, i) => confirmed[i]);
  }

  /** Authorize every original source of earlier private replies as well as the selected messages. */
  evidence(chatId: string, privateIce: boolean, groups: ReadonlyMap<string, string>) {
    const direct = this.store.getChat(chatId)?.type === 'direct';
    const checked = new Map<number, boolean>();
    const readable = (message: StoredMessage): boolean => {
      const known = checked.get(message.id);
      if (known !== undefined) return known;
      checked.set(message.id, false);
      let allowed = message.chatId === chatId;
      if (!allowed && privateIce && this.config.iceId) {
        allowed = groups.has(message.chatId) && this.store.hasIcePresence(message.chatId, this.config.iceId) &&
          this.store.wasVisible(message.id, this.config.iceId);
        if (!allowed && !message.isBot && this.store.getChat(message.chatId)?.type === 'direct') {
          allowed = this.isIce({ jid: message.chatId }) && this.isIce({ jid: message.senderId });
        }
      }
      if (allowed && message.isBot && direct) {
        const req = this.store.requestByResponseMessage(message.id);
        allowed = !!req && req.sources.every(id => {
          const original = this.store.getMessage(id);
          return !!original && readable(original);
        });
      }
      checked.set(message.id, allowed);
      return allowed;
    };
    return readable;
  }

  /** Recheck the actual origins before each attempt and before sending. */
  async canUseIceSources(chatId: string, groups: ReadonlyMap<string, string>, ids: readonly number[]): Promise<boolean> {
    if (!await this.isChatAuthorized(chatId) || !this.isIce({ jid: chatId })) return false;
    const sources = ids.map(id => this.store.getMessage(id));
    const origins = new Set(sources.map(m => m?.chatId));
    const used = [...groups.keys()].filter(id => origins.has(id));
    const confirmed = await Promise.all(used.map(id => this.confirmIceGroup(id)));
    if (confirmed.includes(false)) return false;
    const readable = this.evidence(chatId, true, groups);
    return this.isConnected() && sources.every(m => m && readable(m));
  }

  isConnected(): boolean {
    return this.wa.isConnected();
  }

  /** Single source of truth for whether a chat may process requests, call Gemini, or receive replies. */
  async isChatAuthorized(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    if (!chat) return false;
    if (chat.type === 'direct') return chat.status === 'active' && this.checkDirectSender({ jid: chatId }).authorized;
    return await this.isGroupActive(chatId) && await this.checkGroupForMessage(chatId) === 'active';
  }

  /** Checks whether a group is still authorized, awaiting any in-flight evaluation first. */
  async isGroupActive(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    await this.inFlightEval.get(chatId);
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    return chat?.status === 'active' && chat.evaluatedAt !== null;
  }

  /** Fast path for inbound group messages: awaits in-flight eval and reuses fresh status within TTL. */
  async checkGroupForMessage(chatId: string, chatName?: string, liveMessageTs?: number): Promise<ChatStatus> {
    if (!this.isConnected()) return 'suspended';
    await this.inFlightEval.get(chatId);
    if (!this.isConnected()) return 'suspended';
    const existing = this.store.getChat(chatId);
    const fresh = existing?.evaluatedAt != null && this.clock.now() - existing.evaluatedAt < STATUS_RECHECK_TTL_MS;
    if (fresh && (existing.status === 'active' || existing.status === 'pending_leave' || existing.status === 'unauthorized')) {
      if (chatName && existing.name !== chatName) this.store.ensureChat(chatId, 'group', chatName, this.clock.now());
      return existing.status;
    }
    return this.evaluateGroup(chatId, { chatName, liveMessageTs });
  }

  /** Evaluates a group's membership (serialized per chat) and persists its status. */
  async evaluateGroup(
    chatId: string,
    opts: { chatName?: string; liveMessageTs?: number; ignoreTransientOverrides?: boolean; trigger?: string } = {},
  ): Promise<ChatStatus> {
    return this.enqueueEval(chatId, () => this.runEvaluateGroup(chatId, opts));
  }

  /**
   * Handles membership changes (`remove`, `add`, `modify`):
   * - Bot self-removal or events on an already-`left` group preserve `left` without calling `groupMetadata`.
   * - `remove` records removed IDs and invalidates active freshness synchronously.
   * - `add` clears removals and records added IDs briefly so stale `groupMetadata` cannot delay reactivation.
   */
  async onParticipantsChanged(chatId: string, change?: ParticipantChange): Promise<ChatStatus> {
    if (!change) return this.evaluateGroup(chatId, { trigger: 'participants_changed' });
    const now = this.clock.now();

    if (change.action === 'remove') {
      if (change.participants.some(p => this.isIce(p)) || this.includesBot(change.participants, now)) this.store.setIcePresence(chatId, null, now);
      if (this.includesBot(change.participants, now)) {
        this.transient.delete(chatId);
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
      this.applyTransientChange(chatId, 'remove', change.participants, now);
      this.store.invalidateActiveGroups(chatId);
    } else if (change.action === 'add') {
      this.applyTransientChange(chatId, 'add', change.participants, now);
    } else if (this.store.getChat(chatId)?.status === 'left') {
      return 'left';
    }

    return this.evaluateGroup(chatId, { trigger: `participants_${change.action}` });
  }

  /** Invalidates active group freshness on disconnect/startup so stale presence is never trusted. */
  onDisconnect(): void {
    this.evalGeneration++;
    this.store.clearIcePresence();
    for (const s of this.transient.values()) s.added.clear();
    this.store.invalidateActiveGroups();
  }

  /** Invalidates active groups synchronously and re-evaluates all tracked groups on reconnect. */
  async onReconnect(): Promise<void> {
    for (const s of this.transient.values()) s.added.clear();
    this.store.invalidateActiveGroups();
    for (const g of this.store.listGroups(['active', 'suspended', 'pending_leave', 'unknown'])) {
      if (!this.isConnected()) return;
      await this.evaluateGroup(g.id, { trigger: 'reconnect' });
    }
  }

  /** Leaves groups whose confirmation window elapsed after a fresh re-check confirms still unauthorized. */
  async processPendingLeaves(): Promise<string[]> {
    if (this.config.unauthorizedGroupAction !== 'leave') return [];
    const now = this.clock.now();
    const left: string[] = [];

    for (const g of this.store.listGroups(['pending_leave'])) {
      if (g.leaveAfter === null || g.leaveAfter > now) continue;
      const rechecked = await this.evaluateGroup(g.id, { ignoreTransientOverrides: true, trigger: 'pending_leave_confirm' });
      if (rechecked !== 'pending_leave') continue;
      try {
        await this.wa.leaveGroup(g.id);
        this.transient.delete(g.id);
        this.store.setChatStatus(g.id, 'left', 'confirmed_unauthorized', null, this.clock.now());
        this.log.info('auth.group_left', { chatId: g.id });
        left.push(g.id);
      } catch (err) {
        this.log.error('auth.group_leave_failed', { chatId: g.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return left;
  }

  private async enqueueEval(chatId: string, fn: () => Promise<ChatStatus>): Promise<ChatStatus> {
    const prev = this.inFlightEval.get(chatId);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(fn);
    this.inFlightEval.set(chatId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightEval.get(chatId) === run) this.inFlightEval.delete(chatId);
    }
  }

  private async runEvaluateGroup(
    chatId: string,
    opts: { chatName?: string; liveMessageTs?: number; ignoreTransientOverrides?: boolean; trigger?: string },
  ): Promise<ChatStatus> {
    const now = this.clock.now();
    const gen = this.evalGeneration;
    const prev = this.store.ensureChat(chatId, 'group', opts.chatName ?? null, now);
    if (!this.isConnected()) return 'suspended';

    let rawParticipants: readonly PersonRef[] | null;
    let subject: string | null = null;
    try {
      const meta = await this.wa.getGroupMetadata(chatId);
      rawParticipants = meta?.participants ?? null;
      subject = meta?.name?.trim() || null;
    } catch (err) {
      this.log.warn('auth.metadata_error', { chatId, error: err instanceof Error ? err.message : String(err) });
      rawParticipants = null;
    }
    if (this.evalGeneration !== gen || !this.isConnected()) return 'suspended';
    if (subject && subject !== prev.name) this.store.ensureChat(chatId, 'group', subject, now);

    const { access, participantCount, staleRemovedFiltered, staleAddedMerged } = this.evaluateParticipants(
      chatId,
      rawParticipants,
      now,
      opts.ignoreTransientOverrides === true,
    );
    const ice = this.config.iceId;
    const canonicalIce = this.resolveIce(now);
    const firstLive = prev.status === 'unknown' && prev.evaluatedAt === null && opts.liveMessageTs !== undefined;
    const iceSince =
      firstLive && opts.liveMessageTs! <= now && now - opts.liveMessageTs! <= FIRST_CHECK_ICE_SLACK_MS
        ? opts.liveMessageTs!
        : now;
    this.store.setIcePresence(chatId, access.status === 'authorized' && canonicalIce &&
      access.authorizers.includes(canonicalIce.phone ?? canonicalIce.jid) ? ice : null, iceSince);
    const trigger = opts.trigger ?? 'evaluate';

    if (staleRemovedFiltered > 0 || staleAddedMerged > 0) {
      this.log.warn('auth.group_stale_metadata_adjusted', { chatId, staleRemovedFiltered, staleAddedMerged, trigger });
    }

    if (access.status === 'authorized') {
      this.store.setChatStatus(chatId, 'active', null, null, now);
      if (prev.status !== 'active' || opts.trigger) {
        this.log.info('auth.group_authorized', {
          chatId,
          prevStatus: prev.status,
          participantCount,
          authorizerCount: access.authorizers.length,
          trigger,
        });
      }
      return 'active';
    }

    if (access.status === 'uncertain') {
      this.store.setChatStatus(chatId, 'suspended', access.reason, null, now);
      this.log.warn('auth.group_suspended', { chatId, prevStatus: prev.status, reason: access.reason, participantCount, trigger });
      return 'suspended';
    }

    if (this.config.unauthorizedGroupAction === 'ignore') {
      this.store.setChatStatus(chatId, 'unauthorized', 'no_authorizer', null, now);
      this.log.info('auth.group_unauthorized_ignored', { chatId, prevStatus: prev.status, participantCount });
      return 'unauthorized';
    }

    const leaveAfter =
      prev.status === 'pending_leave' && prev.leaveAfter !== null ? prev.leaveAfter : now + this.config.leaveConfirmDelayMs;
    this.store.setChatStatus(chatId, 'pending_leave', 'no_authorizer', leaveAfter, now);
    if (prev.status !== 'pending_leave' || opts.trigger) {
      this.log.info('auth.group_pending_leave', { chatId, prevStatus: prev.status, participantCount, leaveAfter, trigger });
    }
    return 'pending_leave';
  }

  private evaluateParticipants(
    chatId: string,
    raw: readonly PersonRef[] | null,
    now: number,
    ignoreTransient: boolean,
  ) {
    if (raw === null) {
      return { access: evaluateGroupAccess(null, this.config.authorizers), participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }
    const { removed, added } = ignoreTransient ? { removed: null, added: [] } : this.activeTransient(chatId, now);
    if (raw.length === 0 && added.length === 0) {
      return { access: evaluateGroupAccess([], this.config.authorizers), participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }

    const botIds = this.wa.getBotIdentity().ids;
    const others: ResolvedPerson[] = [];
    const seen = new Set<string>();
    let staleRemovedFiltered = 0;
    let staleAddedMerged = 0;

    for (const p of raw) {
      const resolved = this.store.resolve(p, now);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k))) continue;
      if (removed && keys.some((k) => removed.has(k))) {
        staleRemovedFiltered++;
        continue;
      }
      for (const k of keys) seen.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
    }

    for (const p of added) {
      const resolved = this.store.resolve(p, now);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k) || seen.has(k) || (removed?.has(k) ?? false))) continue;
      for (const k of keys) seen.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
      staleAddedMerged++;
    }

    if (others.length === 0) {
      return { access: { status: 'unauthorized' as const }, participantCount: 0, staleRemovedFiltered, staleAddedMerged };
    }
    return { access: evaluateGroupAccess(others, this.config.authorizers), participantCount: others.length, staleRemovedFiltered, staleAddedMerged };
  }

  private includesBot(refs: readonly PersonRef[], now: number): boolean {
    const botIds = this.wa.getBotIdentity().ids;
    return botIds.size > 0 && refs.some((ref) => this.identityKeys(ref, this.store.resolve(ref, now)).some((k) => botIds.has(k)));
  }

  private identityKeys(ref: PersonRef, resolved: ResolvedIdentity): string[] {
    const ids = refIds(ref);
    const out = [normalizeJid(resolved.jid), normalizeJid(resolved.personId)];
    if (ids.lid) out.push(ids.lid);
    if (resolved.phone) out.push(resolved.phone, phoneJid(resolved.phone));
    return out;
  }

  private applyTransientChange(chatId: string, action: 'add' | 'remove', refs: readonly PersonRef[], now: number): void {
    if (refs.length === 0) return;
    let state = this.transient.get(chatId);
    if (!state) {
      state = { removed: new Map(), added: new Map() };
      this.transient.set(chatId, state);
    }
    const expiresAt = now + TRANSIENT_OVERRIDE_TTL_MS;
    for (const ref of refs) {
      const resolved = this.store.resolve(ref, now);
      const keys = this.identityKeys(ref, resolved);
      if (action === 'remove') {
        for (const k of keys) state.removed.set(k, expiresAt);
        for (const [personId, entry] of state.added) {
          if (this.identityKeys(entry.ref, this.store.resolve(entry.ref, now)).some((k) => keys.includes(k))) {
            state.added.delete(personId);
          }
        }
      } else {
        for (const k of keys) state.removed.delete(k);
        state.added.set(resolved.personId, { ref, expiresAt });
      }
    }
  }

  private activeTransient(chatId: string, now: number): { removed: Set<string> | null; added: PersonRef[] } {
    const state = this.transient.get(chatId);
    if (!state) return { removed: null, added: [] };
    const removed = new Set<string>();
    for (const [k, exp] of state.removed) {
      if (exp > now) removed.add(k);
      else state.removed.delete(k);
    }
    const added: PersonRef[] = [];
    for (const [k, entry] of state.added) {
      if (entry.expiresAt > now) added.push(entry.ref);
      else state.added.delete(k);
    }
    if (state.removed.size === 0 && state.added.size === 0) this.transient.delete(chatId);
    return { removed: removed.size > 0 ? removed : null, added };
  }
}
