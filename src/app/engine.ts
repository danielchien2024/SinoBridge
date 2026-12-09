import type { BudgetDenyReason, BudgetLedger, BudgetSnapshot } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { phoneJid } from '../domain/identity.ts';
import { classifyInteraction, resolveResponseLang } from '../domain/interaction.ts';
import { detectLang, estimateTokens, truncate } from '../domain/text.ts';
import type { AdminCommand, InboundCall, InboundMessage, Intent, Lang, PersonRef, StoredMessage, TargetRef, TranscriptStatus } from '../domain/types.ts';
import { retrieveContext } from '../memory/retrieval.ts';
import type { Store } from '../memory/store.ts';
import { audioUnavailableReply, budgetExceededReply, errorReply, monthlyAlertMessage, statusReply, truncatedNotice } from '../ops/replies.ts';
import { AuthService, type ParticipantChange } from './auth-service.ts';
import { LlmError, type Clock, type LlmPort, type Logger, type WhatsAppPort } from './ports.ts';
import { Transcriber } from './transcriber.ts';

export type MessageOutcome =
  | { status: 'ignored'; reason: string }
  | { status: 'duplicate'; messageId: number }
  | { status: 'stored_silent'; messageId: number }
  | { status: 'batched'; messageId: number }
  | { status: 'admin_handled'; command: AdminCommand }
  | { status: 'denied'; requestId: number; reason: string }
  | { status: 'replied'; requestId: number; responseWaId: string; responseLang: Lang; sources: number[]; costMicros: number }
  | { status: 'failed'; requestId: number; reason: string };

export interface RecoveryReport {
  staleReservationsSettled: number;
  staleTranscriptsRequeued: number;
  staleRequestsExpired: number;
}

const PAUSED_KV_KEY = 'bot_paused';
const MAX_BATCH_MESSAGES = 10;
const MAX_BATCH_WAIT_MS = 12_000;
const MAX_CONCURRENT_REQUESTS = 3;

interface PendingForwardBatch {
  chatId: string;
  senderId: string;
  messageIds: number[];
  lastMsg: InboundMessage;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Core application engine (completely offline-testable via WhatsAppPort & LlmPort).
 * Coordinates authorization, ingestion, silent tracking, passive & on-demand audio
 * transcription, DM forward batching, per-chat request queueing, context retrieval,
 * preventive budgeting, and replies.
 */
export class SinoBridgeEngine {
  readonly auth: AuthService;
  readonly transcriber: Transcriber;
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly pendingBatches = new Map<string, PendingForwardBatch>();
  private readonly chatChains = new Map<string, Promise<unknown>>();
  private activeRequests = 0;
  private readonly requestWaiters: Array<() => void> = [];

  constructor(deps: {
    store: Store;
    wa: WhatsAppPort;
    llm: LlmPort;
    budget: BudgetLedger;
    config: Config;
    clock: Clock;
    log: Logger;
  }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.llm = deps.llm;
    this.budget = deps.budget;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.auth = new AuthService(deps);
    this.transcriber = new Transcriber({
      ...deps,
      isPaused: () => this.isPaused(),
      isChatActive: async (chatId) => {
        const chat = this.store.getChat(chatId);
        return chat?.type === 'direct' ? true : this.auth.isGroupActive(chatId);
      },
      onMonthlyAlert: (snap) => this.notifyAdminsMonthlyAlert(snap),
    });
  }

  isPaused(): boolean {
    return this.store.getKv(PAUSED_KV_KEY) === '1';
  }

  /** Crash recovery executed on startup before processing new traffic. */
  recover(): RecoveryReport {
    const now = this.clock.now();
    const staleReservationsSettled = this.budget.reconcileStale(now);
    const staleTranscriptsRequeued = this.store.recoverStaleTranscripts(now - this.config.budget.reservationTtlMs);
    let staleRequestsExpired = 0;
    for (const req of this.store.pendingRequests()) {
      if (now - req.createdAt > this.config.limits.requestMaxAgeMs) {
        this.store.finishRequest(req.id, { status: 'expired', reason: 'stale_on_recovery' }, now);
        staleRequestsExpired++;
      }
    }
    this.log.info('engine.recovered', { staleReservationsSettled, staleTranscriptsRequeued, staleRequestsExpired });
    return { staleReservationsSettled, staleTranscriptsRequeued, staleRequestsExpired };
  }

  /** Rejects 1:1, group, and video calls when possible; silently ignores otherwise. */
  async onCall(call: InboundCall): Promise<boolean> {
    if (!this.config.rejectCalls) return false;
    try {
      const rejected = await this.wa.rejectCall(call.callId, call.from.jid);
      this.log.info('call.handled', { callId: call.callId, isGroup: call.isGroup, isVideo: call.isVideo, rejected });
      return rejected;
    } catch (err) {
      this.log.warn('call.reject_failed', {
        callId: call.callId,
        isGroup: call.isGroup,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async onParticipantsChanged(chatId: string, change?: ParticipantChange | readonly PersonRef[] | null): Promise<void> {
    await this.auth.onParticipantsChanged(chatId, change);
  }

  async onReconnect(): Promise<void> {
    await this.auth.onReconnect();
  }

  async processPendingLeaves(): Promise<string[]> {
    return this.auth.processPendingLeaves();
  }

  async drainTranscriptions(): Promise<number> {
    return this.transcriber.drainQueue();
  }

  /** Flushes all pending DM forward batches and waits for all queued requests to finish (shutdown/tests). */
  async flushBatches(): Promise<MessageOutcome[]> {
    const outcomes: MessageOutcome[] = [];
    for (const chatId of [...this.pendingBatches.keys()]) {
      const res = await this.flushChatBatch(chatId);
      if (res) outcomes.push(res);
    }
    if (this.chatChains.size > 0) {
      await Promise.all([...this.chatChains.values()]);
    }
    return outcomes;
  }

  /** Main entry point for every normalized inbound message. */
  async onMessage(msg: InboundMessage): Promise<MessageOutcome> {
    if (msg.fromMe) return { status: 'ignored', reason: 'from_me' };
    if (msg.chatId === 'status@broadcast') return { status: 'ignored', reason: 'status_broadcast' };

    const now = this.clock.now();
    let senderId: string;
    let senderIsAdmin = false;

    if (msg.chatType === 'direct') {
      const check = this.auth.checkDirectSender(msg.sender);
      if (!check.authorized) {
        this.log.debug('dm.ignored_unauthorized', { chatId: msg.chatId });
        return { status: 'ignored', reason: 'unauthorized_dm' };
      }
      senderId = check.identity.personId;
      senderIsAdmin = check.admin;
      this.store.ensureChat(msg.chatId, 'direct', msg.chatName ?? msg.senderName ?? null, now);
      this.store.setChatStatus(msg.chatId, 'active', null, null, now);
    } else {
      const status = await this.auth.checkGroupForMessage(msg.chatId, msg.chatName);
      if (status !== 'active') {
        this.log.debug('group.ignored_not_active', { chatId: msg.chatId, status });
        return { status: 'ignored', reason: `group_${status}` };
      }
      senderId = this.store.resolve(msg.sender, now).personId;
    }

    // Also learn identity of quoted sender if present.
    if (msg.quoted?.sender) this.store.resolve(msg.quoted.sender, now);

    const text = msg.text?.trim() ? msg.text : null;
    const lang = detectLang(text);
    const transcriptStatus = this.initialTranscriptStatus(msg);

    const inserted = this.store.insertMessage(
      {
        chatId: msg.chatId,
        waId: msg.messageId,
        senderId,
        senderName: msg.senderName ?? null,
        timestamp: msg.timestamp,
        kind: msg.kind,
        text,
        lang,
        quotedWaId: msg.quoted?.messageId ?? null,
        quotedText: msg.quoted?.text ?? null,
        isBot: false,
        isForwarded: msg.isForwarded,
        audioSeconds: msg.audio?.seconds ?? null,
        mediaRef: transcriptStatus === 'skipped' ? null : (msg.audio?.mediaRef ?? null),
        transcriptStatus,
      },
      now,
    );

    if (!inserted.inserted) return { status: 'duplicate', messageId: inserted.id };
    // Never let forwarded messages corrupt the sender's own language preference.
    if (!msg.isForwarded && lang !== 'und') this.store.bumpLang(senderId, msg.senderName ?? null, lang, now);

    // Offline catch-up messages are stored in memory (and passive audio queued), never answered interactively.
    if (msg.offline) {
      return { status: 'stored_silent', messageId: inserted.id };
    }

    const interaction = classifyInteraction(msg, {
      bot: this.wa.getBotIdentity(),
      chatType: msg.chatType,
      senderIsAdmin,
      dmLang: this.config.dmLang,
    });

    if (interaction.type === 'none') {
      return { status: 'stored_silent', messageId: inserted.id };
    }

    if (interaction.type === 'admin') {
      await this.handleAdminCommand(msg, interaction.command);
      return { status: 'admin_handled', command: interaction.command };
    }

    if (this.isPaused()) {
      return { status: 'ignored', reason: 'bot_paused' };
    }

    // Ignore very old requests (e.g. offline backlog replay after reconnect).
    if (now - msg.timestamp > this.config.limits.requestMaxAgeMs) {
      return { status: 'ignored', reason: 'stale_message' };
    }

    const instruction = truncate(interaction.instruction, this.config.limits.maxInstructionChars);

    // Temporal batching applies strictly to forwarded bursts in authorized DMs.
    // Non-forwarded messages flush any open batch ahead of themselves and execute independently in order.
    const batchWindowMs = this.config.limits.forwardBatchWindowMs;
    if (msg.chatType === 'direct' && batchWindowMs > 0) {
      if (msg.isForwarded) {
        return this.enqueueForwardBatch(msg, senderId, inserted.id, now, batchWindowMs);
      }
      if (this.pendingBatches.has(msg.chatId)) {
        void this.flushChatBatch(msg.chatId);
      }
    }

    const req = this.store.insertRequest(
      {
        chatId: msg.chatId,
        triggerMessageId: inserted.id,
        requesterId: senderId,
        intent: interaction.intent,
        instruction,
        targetKind: interaction.target.kind,
      },
      now,
    );
    if (!req.inserted) return { status: 'duplicate', messageId: inserted.id };

    return this.enqueueChatTask(msg.chatId, () =>
      this.executeRequest({
        requestId: req.id,
        triggerId: inserted.id,
        msg,
        senderId,
        intent: interaction.intent,
        instruction,
        targetRef: interaction.target,
      }),
    );
  }

  /** Serializes requests per chat and bounds global LLM concurrency without dropping requests. */
  private enqueueChatTask<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chatChains.get(chatId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.withRequestSlot(fn));
    this.chatChains.set(chatId, next);
    void next.finally(() => {
      if (this.chatChains.get(chatId) === next) this.chatChains.delete(chatId);
    });
    return next;
  }

  private async withRequestSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      await new Promise<void>((resolve) => this.requestWaiters.push(resolve));
    }
    this.activeRequests++;
    try {
      return await fn();
    } finally {
      this.activeRequests--;
      this.requestWaiters.shift()?.();
    }
  }

  private async enqueueForwardBatch(
    msg: InboundMessage,
    senderId: string,
    messageId: number,
    now: number,
    windowMs: number,
  ): Promise<MessageOutcome> {
    let batch = this.pendingBatches.get(msg.chatId);
    if (!batch) {
      batch = { chatId: msg.chatId, senderId, messageIds: [], lastMsg: msg, firstAt: now, timer: null };
      this.pendingBatches.set(msg.chatId, batch);
    }
    batch.messageIds.push(messageId);
    batch.lastMsg = msg;

    if (batch.messageIds.length >= MAX_BATCH_MESSAGES || now - batch.firstAt >= MAX_BATCH_WAIT_MS) {
      const flushed = await this.flushChatBatch(msg.chatId);
      return flushed ?? { status: 'batched', messageId };
    }

    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      void this.flushChatBatch(msg.chatId).catch((err) => {
        this.log.error('batch.flush_failed', { chatId: msg.chatId, error: err instanceof Error ? err.message : String(err) });
      });
    }, windowMs);
    batch.timer.unref?.();
    return { status: 'batched', messageId };
  }

  private flushChatBatch(chatId: string): Promise<MessageOutcome | null> {
    const batch = this.pendingBatches.get(chatId);
    if (!batch) return Promise.resolve(null);
    this.pendingBatches.delete(chatId);
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }

    return this.enqueueChatTask(chatId, () => this.runForwardBatch(batch));
  }

  private async runForwardBatch(batch: PendingForwardBatch): Promise<MessageOutcome> {
    if (this.isPaused()) return { status: 'ignored', reason: 'bot_paused' };
    const now = this.clock.now();
    const triggerId = batch.messageIds[batch.messageIds.length - 1]!;
    const triggerMsg = batch.lastMsg;
    const targetKind = batch.messageIds.length > 1 ? 'batch' : 'self';

    const req = this.store.insertRequest(
      {
        chatId: batch.chatId,
        triggerMessageId: triggerId,
        requesterId: batch.senderId,
        intent: 'explain',
        instruction: '',
        targetKind,
      },
      now,
    );
    if (!req.inserted) return { status: 'duplicate', messageId: triggerId };

    this.log.debug('batch.flushed', {
      chatId: batch.chatId,
      requestId: req.id,
      count: batch.messageIds.length,
    });

    return this.executeRequest({
      requestId: req.id,
      triggerId,
      msg: triggerMsg,
      senderId: batch.senderId,
      intent: 'explain',
      instruction: '',
      targetRef: { kind: 'self' },
      batchTargetIds: batch.messageIds,
    });
  }

  private initialTranscriptStatus(msg: InboundMessage): TranscriptStatus {
    if (msg.kind !== 'audio' || !msg.audio) return 'none';
    if (this.config.audio.mode === 'off') return 'skipped';
    if (msg.audio.seconds > this.config.audio.maxSeconds) return 'skipped';
    return this.config.audio.mode === 'eager' ? 'pending' : 'none';
  }

  private async handleAdminCommand(msg: InboundMessage, command: AdminCommand): Promise<void> {
    const now = this.clock.now();
    let reply: string;
    if (command === 'pause') {
      this.store.setKv(PAUSED_KV_KEY, '1', now);
      reply = 'SinoBridge pausado. Envie /retomar para reativar.';
    } else if (command === 'resume') {
      this.store.deleteKv(PAUSED_KV_KEY);
      reply = 'SinoBridge retomado.';
    } else {
      reply = statusReply({
        paused: this.isPaused(),
        budget: this.budget.snapshot(now),
        activeGroups: this.store.listChats(['active']).length,
        suspendedGroups: this.store.listChats(['suspended']).length,
        pendingLeaveGroups: this.store.listChats(['pending_leave']).length,
        pendingTranscripts: this.store.countTranscripts('pending'),
      });
    }
    await this.sendAndStoreReply(msg.chatId, reply, msg.messageId);
  }

  private async executeRequest(input: {
    requestId: number;
    triggerId: number;
    msg: InboundMessage;
    senderId: string;
    intent: Intent;
    instruction: string;
    targetRef: TargetRef;
    batchTargetIds?: readonly number[];
  }): Promise<MessageOutcome> {
    const now = this.clock.now();
    const { requestId, triggerId, msg, senderId, intent, instruction, targetRef, batchTargetIds } = input;

    if (!(await this.isChatStillAuthorized(msg))) {
      this.store.finishRequest(requestId, { status: 'denied', reason: 'group_unauthorized' }, now);
      return { status: 'denied', requestId, reason: 'group_unauthorized' };
    }

    const triggerMessage = this.store.getMessage(triggerId);
    if (!triggerMessage) {
      this.store.finishRequest(requestId, { status: 'failed', reason: 'trigger_missing' }, now);
      return { status: 'failed', requestId, reason: 'trigger_missing' };
    }

    // 1. Resolve target message(s) & prior continuation sources.
    const isBatch = Boolean(batchTargetIds && batchTargetIds.length > 0);
    let targets: StoredMessage[] = isBatch
      ? batchTargetIds!
          .map((id) => this.store.getMessage(id))
          .filter((m): m is StoredMessage => m !== null && m.chatId === msg.chatId)
      : [];
    if (!isBatch) {
      const single = this.resolveTarget(msg.chatId, triggerMessage, senderId, targetRef);
      if (single) targets = [single];
    }

    const targetImplicit = !isBatch && targetRef.kind === 'previous';
    const targetUnavailable = !isBatch && (targetRef.kind === 'quoted' || targetRef.kind === 'previous') && targets.length === 0;
    const ambiguousTarget =
      targetImplicit &&
      targets.length === 1 &&
      this.store.recentOtherSenders(msg.chatId, triggerMessage.id, senderId, triggerMessage.timestamp - 120_000).length >= 2;
    let requestAdmitted = false;
    let priorSourceIds: number[] = [];
    if (intent === 'continue' && triggerMessage.quotedWaId) {
      const quotedBotMsg = this.store.getMessageByWaId(msg.chatId, triggerMessage.quotedWaId);
      if (quotedBotMsg) {
        const priorReq = this.store.requestByResponseMessage(quotedBotMsg.id);
        if (priorReq) {
          priorSourceIds = [
            ...(priorReq.targetMessageId ? [priorReq.targetMessageId] : []),
            ...priorReq.sources,
            quotedBotMsg.id,
          ];
        } else {
          priorSourceIds = [quotedBotMsg.id];
        }
      }
    }

    // 2. Ensure target audio(s) are transcribed once (reusing existing transcripts & SHA-256 cache).
    let skippedAudioCount = 0;
    let failedAudioCount = 0;
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i]!;
      if (item.kind !== 'audio' || item.transcriptStatus === 'done') continue;

      if (item.transcriptStatus === 'skipped') {
        skippedAudioCount++;
        if (!isBatch && targets.length === 1) {
          const explicitlyTargeted = targetRef.kind !== 'previous' || intent === 'transcribe' || instruction === '';
          if (explicitlyTargeted) {
            const lang = resolveResponseLang({
              instruction,
              chatType: msg.chatType,
              dmLang: this.config.dmLang,
              requesterProfile: this.store.getProfile(senderId),
              targetLang: null,
            });
            const skipReason = this.config.audio.mode === 'off' ? 'disabled' : 'too_long';
            const reply = audioUnavailableReply(lang, skipReason);
            const sent = await this.sendAndStoreReply(msg.chatId, reply, msg.messageId);
            this.store.finishRequest(
              requestId,
              { status: 'done', reason: `audio_${skipReason}`, targetMessageId: item.id, responseLang: lang, responseMessageId: sent.id, sources: [item.id] },
              this.clock.now(),
            );
            return { status: 'replied', requestId, responseWaId: sent.waId, responseLang: lang, sources: [item.id], costMicros: 0 };
          }
          // Implicitly resolved previous message was a skipped audio, while user wrote an explicit instruction:
          // proceed to answer the instruction without hijacking it.
          targets = [];
          break;
        }
        continue;
      }

      const tr = await this.transcriber.ensureTranscribed(item.id);
      const updated = tr.message ?? item;
      targets[i] = updated;
      if (tr.status === 'done') requestAdmitted = true;
      if (tr.status === 'deferred_budget' && tr.budgetReason) {
        const lang = resolveResponseLang({
          instruction,
          chatType: msg.chatType,
          dmLang: this.config.dmLang,
          requesterProfile: this.store.getProfile(senderId),
          targetLang: null,
        });
        await this.maybeSendBudgetNotice(msg.chatId, lang, tr.budgetReason, msg.messageId);
        this.store.finishRequest(requestId, { status: 'denied', reason: tr.budgetReason, targetMessageId: updated.id, responseLang: lang }, this.clock.now());
        return { status: 'denied', requestId, reason: tr.budgetReason };
      }
      if (tr.status !== 'done') {
        failedAudioCount++;
      }
    }

    if (!(await this.isChatStillAuthorized(msg))) {
      this.store.finishRequest(requestId, { status: 'denied', reason: 'group_unauthorized', targetMessageId: targets[0]?.id ?? null }, this.clock.now());
      return { status: 'denied', requestId, reason: 'group_unauthorized' };
    }

    const primaryTarget = targets[0] ?? null;
    const extraTargets = targets.slice(1);
    const detectedTargetLang = targets.map((t) => t.transcriptLang ?? t.lang).find((l) => l === 'pt' || l === 'zh') ?? null;
    const targetLang = primaryTarget ? (detectedTargetLang ?? primaryTarget.lang) : detectLang(triggerMessage.quotedText);
    const responseLang = resolveResponseLang({
      instruction,
      chatType: msg.chatType,
      dmLang: this.config.dmLang,
      requesterProfile: this.store.getProfile(senderId),
      targetLang,
    });

    // If a batch consisted exclusively of skipped audios (and no explicit text instruction), inform user at 0 cost.
    if (isBatch && targets.length > 0 && skippedAudioCount === targets.length && instruction === '') {
      const skipReason = this.config.audio.mode === 'off' ? 'disabled' : 'too_long';
      const sent = await this.sendAndStoreReply(msg.chatId, audioUnavailableReply(responseLang, skipReason), msg.messageId);
      const ids = targets.map((t) => t.id);
      this.store.finishRequest(
        requestId,
        { status: 'done', reason: `audio_${skipReason}`, targetMessageId: primaryTarget?.id ?? null, responseLang, responseMessageId: sent.id, sources: ids },
        this.clock.now(),
      );
      return { status: 'replied', requestId, responseWaId: sent.waId, responseLang, sources: ids, costMicros: 0 };
    }

    // If all audio targets failed (on /transcrever or pure-audio forward batch with no text), avoid a pointless LLM reply.
    const allAudiosFailed =
      targets.length > 0 &&
      failedAudioCount > 0 &&
      (intent === 'transcribe' || (instruction === '' && targets.every((t) => t.kind === 'audio' && !t.transcript)));
    if (allAudiosFailed) {
      const sent = await this.sendAndStoreReply(msg.chatId, audioUnavailableReply(responseLang, 'unavailable'), msg.messageId);
      this.store.finishRequest(
        requestId,
        { status: 'failed', reason: 'audio_transcribe_failed', targetMessageId: primaryTarget?.id ?? null, responseLang, responseMessageId: sent.id },
        this.clock.now(),
      );
      return { status: 'failed', requestId, reason: 'audio_transcribe_failed' };
    }

    // 3. Direct zero-token reuse when the user asked purely for verbatim transcript(s).
    if (intent === 'transcribe' && instruction === '' && targets.length > 0 && targets.every((t) => t.kind === 'audio' && Boolean(t.transcript))) {
      const combined = targets.map((t) => t.transcript!).join('\n\n');
      const ids = targets.map((t) => t.id);
      const sent = await this.sendAndStoreReply(msg.chatId, combined, msg.messageId);
      this.store.finishRequest(
        requestId,
        {
          status: 'done',
          reason: 'transcript_reused',
          targetMessageId: primaryTarget?.id ?? null,
          responseLang,
          responseMessageId: sent.id,
          sources: ids,
          costMicros: 0,
        },
        this.clock.now(),
      );
      return { status: 'replied', requestId, responseWaId: sent.waId, responseLang, sources: ids, costMicros: 0 };
    }

    // 4. Optional cross-language query expansion (only when chat history exceeds the recent window).
    let expandedTerms: string[] = [];
    let totalCostMicros = 0;
    const exceedsRecentWindow = this.store.countMessages(msg.chatId) > this.config.retrieval.recentMessages + targets.length;
    const needsExpansion =
      exceedsRecentWindow && (intent === 'ask' || intent === 'explain' || intent === 'continue') && this.config.llm.models.expand !== '';
    const expandSeed = [instruction, ...targets.map((t) => t.text ?? t.transcript ?? '')].filter(Boolean).join(' ').trim();
    if (needsExpansion && expandSeed) {
      const exp = await this.tryExpandQuery(expandSeed, responseLang, requestId, requestAdmitted);
      expandedTerms = exp.terms;
      totalCostMicros += exp.costMicros;
      if (exp.admitted) requestAdmitted = true;
    }

    // 5. Selective context retrieval (isolated to chatId, capped by token budget, traceable).
    const ctx = retrieveContext(this.store, this.config.retrieval, {
      chatId: msg.chatId,
      triggerMessage,
      intent,
      instruction,
      target: primaryTarget,
      extraTargets,
      priorSourceIds,
      expandedTerms,
    });

    // 6. Call LLM with coherent preventive budget reservation, bounded retries, and truncation handling.
    // Once a direct request has started (admitted), continuation steps & retries complete without mid-flight cutoff.
    if (!(await this.isChatStillAuthorized(msg))) {
      this.store.finishRequest(
        requestId,
        { status: 'denied', reason: 'group_unauthorized', targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros },
        this.clock.now(),
      );
      return { status: 'denied', requestId, reason: 'group_unauthorized' };
    }

    const model = this.config.llm.models.respond;
    const estimatedInput =
      this.config.llm.promptOverheadTokens +
      ctx.estimatedTokens +
      estimateTokens(instruction) +
      estimateTokens(primaryTarget === null ? triggerMessage.quotedText : null);
    let respondMaxOutput = effectiveMaxOutputTokens('respond', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model });
    const maxAttempts = this.config.llm.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let reservation;
      try {
        reservation = this.budget.reserve({
          task: 'respond',
          model,
          passive: false,
          continuation: requestAdmitted || attempt > 1,
          estimate: { inputTokens: estimatedInput, outputTokens: respondMaxOutput },
          ref: `req:${requestId}#${attempt}`,
          now: this.clock.now(),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'pricing_error';
        this.store.finishRequest(requestId, { status: 'failed', reason, targetMessageId: primaryTarget?.id ?? null, responseLang }, this.clock.now());
        return { status: 'failed', requestId, reason };
      }

      if (!reservation.ok) {
        await this.maybeSendBudgetNotice(msg.chatId, responseLang, reservation.reason, msg.messageId);
        this.store.finishRequest(
          requestId,
          { status: 'denied', reason: reservation.reason, targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros },
          this.clock.now(),
        );
        return { status: 'denied', requestId, reason: reservation.reason };
      }
      requestAdmitted = true;

      try {
        const out = await this.llm.respond({
          chatId: msg.chatId,
          chatType: msg.chatType,
          chatName: msg.chatName ?? this.store.getChat(msg.chatId)?.name ?? null,
          intent,
          instruction,
          responseLang,
          requesterName: msg.senderName ?? null,
          target: primaryTarget,
          ...(targets.length > 1 ? { targets } : {}),
          quotedFallbackText: primaryTarget === null ? triggerMessage.quotedText : null,
          targetUnavailable,
          targetImplicit,
          ambiguousTarget,
          context: ctx.messages,
          model,
          maxOutputTokens: respondMaxOutput,
        });

        const settled = this.budget.settle(reservation.id, model, out.usage, this.clock.now());
        totalCostMicros += settled.actualMicros;
        if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);

        // If Gemini hit MAX_TOKENS, retry once with doubled output ceiling; if still truncated, append a clear notice.
        if (out.truncated) {
          this.log.warn('request.response_truncated', { requestId, chatId: msg.chatId, attempt, maxOutputTokens: respondMaxOutput });
          if (attempt < maxAttempts && respondMaxOutput < 8192) {
            respondMaxOutput = Math.min(8192, respondMaxOutput * 2);
            continue;
          }
        }

        // Stop immediately before sending if the group lost authorization while Gemini was responding.
        if (!(await this.isChatStillAuthorized(msg))) {
          this.store.finishRequest(
            requestId,
            {
              status: 'denied',
              reason: 'group_unauthorized',
              targetMessageId: primaryTarget?.id ?? null,
              responseLang,
              sources: ctx.sourceIds,
              model,
              costMicros: totalCostMicros,
            },
            this.clock.now(),
          );
          return { status: 'denied', requestId, reason: 'group_unauthorized' };
        }

        const finalText = out.truncated ? `${out.text}${truncatedNotice(responseLang)}` : out.text;
        const sent = await this.sendAndStoreReply(msg.chatId, finalText, msg.messageId);
        this.store.finishRequest(
          requestId,
          {
            status: 'done',
            reason: out.truncated ? 'truncated' : null,
            targetMessageId: primaryTarget?.id ?? null,
            responseLang,
            responseMessageId: sent.id,
            sources: ctx.sourceIds,
            model,
            costMicros: totalCostMicros,
          },
          this.clock.now(),
        );
        this.log.info('request.replied', {
          requestId,
          chatId: msg.chatId,
          intent,
          responseLang,
          targetCount: targets.length,
          sourceCount: ctx.sourceIds.length,
          truncated: out.truncated === true,
          costMicros: totalCostMicros,
          reply: finalText,
        });
        return { status: 'replied', requestId, responseWaId: sent.waId, responseLang, sources: ctx.sourceIds, costMicros: totalCostMicros };
      } catch (err) {
        const llmErr = err instanceof LlmError ? err : null;
        const possiblyBilled = llmErr ? llmErr.possiblyBilled : true;
        const retryable = llmErr ? llmErr.retryable : false;

        if (possiblyBilled) {
          const settled = this.budget.settleUnknown(reservation.id, this.clock.now());
          totalCostMicros += settled.actualMicros;
          if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);
        } else {
          this.budget.release(reservation.id, this.clock.now());
        }

        this.log.warn('request.llm_error', {
          requestId,
          attempt,
          retryable,
          possiblyBilled,
          error: err instanceof Error ? err.message : String(err),
        });

        if (!retryable || attempt === maxAttempts) {
          if (await this.isChatStillAuthorized(msg)) {
            await this.sendAndStoreReply(msg.chatId, errorReply(responseLang), msg.messageId);
          }
          this.store.finishRequest(
            requestId,
            {
              status: 'failed',
              reason: err instanceof Error ? err.message : 'llm_error',
              targetMessageId: primaryTarget?.id ?? null,
              responseLang,
              sources: ctx.sourceIds,
              model,
              costMicros: totalCostMicros,
            },
            this.clock.now(),
          );
          return { status: 'failed', requestId, reason: err instanceof Error ? err.message : 'llm_error' };
        }
      }
    }

    return { status: 'failed', requestId, reason: 'exhausted_attempts' };
  }

  private async isChatStillAuthorized(msg: InboundMessage): Promise<boolean> {
    if (msg.chatType === 'direct') return true;
    return this.auth.isGroupActive(msg.chatId);
  }

  private resolveTarget(chatId: string, trigger: StoredMessage, senderId: string, ref: TargetRef): StoredMessage | null {
    if (ref.kind === 'none') return null;
    if (ref.kind === 'self') return trigger;
    if (ref.kind === 'quoted') return this.store.getMessageByWaId(chatId, ref.waId);
    return this.store.findPreviousRelevant(chatId, trigger.id, senderId);
  }

  private async tryExpandQuery(
    text: string,
    lang: Lang,
    requestId: number,
    continuation: boolean,
  ): Promise<{ terms: string[]; costMicros: number; admitted: boolean }> {
    const model = this.config.llm.models.expand;
    const expandMaxOutput = effectiveMaxOutputTokens('expand', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model });
    let reservation;
    try {
      reservation = this.budget.reserve({
        task: 'expand',
        model,
        passive: false,
        continuation,
        estimate: { inputTokens: estimateTokens(text) + 150, outputTokens: expandMaxOutput },
        ref: `exp:${requestId}`,
        now: this.clock.now(),
      });
    } catch {
      return { terms: [], costMicros: 0, admitted: false };
    }
    if (!reservation.ok) return { terms: [], costMicros: 0, admitted: false };

    try {
      const out = await this.llm.expandQuery({ text, lang, model, maxOutputTokens: expandMaxOutput });
      const settled = this.budget.settle(reservation.id, model, out.usage, this.clock.now());
      if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);
      return { terms: out.terms, costMicros: settled.actualMicros, admitted: true };
    } catch (err) {
      const possiblyBilled = err instanceof LlmError ? err.possiblyBilled : true;
      if (possiblyBilled) {
        const settled = this.budget.settleUnknown(reservation.id, this.clock.now());
        if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);
        return { terms: [], costMicros: settled.actualMicros, admitted: true };
      }
      this.budget.release(reservation.id, this.clock.now());
      return { terms: [], costMicros: 0, admitted: false };
    }
  }

  private async sendAndStoreReply(chatId: string, text: string, replyToWaId?: string): Promise<{ id: number | null; waId: string }> {
    const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
    // In shadow mode, never contaminate real conversation history with unsent simulated replies.
    if (sent.suppressed) {
      return { id: null, waId: sent.waId };
    }
    const botId = [...this.wa.getBotIdentity().ids][0] ?? 'bot';
    const now = this.clock.now();
    const stored = this.store.insertMessage(
      {
        chatId,
        waId: sent.waId,
        senderId: botId,
        senderName: this.config.botName,
        timestamp: now,
        kind: 'text',
        text,
        lang: detectLang(text),
        quotedWaId: replyToWaId ?? null,
        quotedText: null,
        isBot: true,
        isForwarded: false,
        audioSeconds: null,
        mediaRef: null,
        transcriptStatus: 'none',
      },
      now,
    );
    return { id: stored.id, waId: sent.waId };
  }

  private async maybeSendBudgetNotice(chatId: string, lang: Lang, reason: BudgetDenyReason, replyToWaId: string): Promise<void> {
    const snap = this.budget.snapshot(this.clock.now());
    const period = reason === 'monthly_limit' ? snap.month : snap.day;
    const key = `budget_notice:${chatId}:${reason}:${period}`;
    if (!this.store.setKvOnce(key, '1', this.clock.now())) return;
    await this.sendAndStoreReply(chatId, budgetExceededReply(lang, reason), replyToWaId);
  }

  private async notifyAdminsMonthlyAlert(snap: BudgetSnapshot): Promise<void> {
    const msg = monthlyAlertMessage(snap);
    this.log.warn('budget.monthly_alert', { month: snap.month, monthSpentMicros: snap.monthSpentMicros });
    for (const admin of this.config.admins) {
      const jid = admin.includes('@') ? admin : phoneJid(admin);
      try {
        await this.wa.sendMessage(jid, msg);
      } catch (err) {
        this.log.warn('budget.alert_send_failed', { admin: jid, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
