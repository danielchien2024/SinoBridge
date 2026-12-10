import type { BudgetDenyReason, BudgetLedger, BudgetSnapshot, ReserveInput } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens, type TokenUsage } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { phoneJid } from '../domain/identity.ts';
import { classifyInteraction, resolveResponseLang } from '../domain/interaction.ts';
import { detectLang, estimateTokens, isBilingual, truncate } from '../domain/text.ts';
import type { AdminCommand, InboundCall, InboundMessage, Intent, Lang, PersonRef, StoredMessage, TargetRef, TranscriptStatus } from '../domain/types.ts';
import { retrieveContext } from '../memory/retrieval.ts';
import type { Store } from '../memory/store.ts';
import { audioUnavailableReply, budgetExceededReply, errorReply, monthlyAlertMessage, statusReply, truncatedNotice } from '../ops/replies.ts';
import { AuthService, type ParticipantChange } from './auth-service.ts';
import { LlmError, type Clock, type LlmPort, type Logger, type RespondOutput, type WhatsAppPort } from './ports.ts';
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
  private stopping = false;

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
      isPaused: () => this.stopping || this.isPaused() || !this.auth.isConnected(),
      isChatActive: (chatId) => this.auth.isChatAuthorized(chatId),
      onMonthlyAlert: (snap) => this.notifyAdminsMonthlyAlert(snap),
    });
  }

  isPaused(): boolean {
    return this.store.getKv(PAUSED_KV_KEY) === '1';
  }

  /**
   * Startup recovery (single operational instance):
   * immediately reconciles every orphaned reservation, transcription, and pending request,
   * and invalidates cached active group authorizations until presence is re-verified.
   */
  recover(): RecoveryReport {
    const now = this.clock.now();
    this.auth.onDisconnect();
    const staleReservationsSettled = this.budget.reconcileStale(now);
    const targetStatus: TranscriptStatus = this.config.audio.mode === 'eager' ? 'pending' : 'none';
    const staleTranscriptsRequeued = this.store.recoverStaleTranscripts(targetStatus);
    const staleRequestsExpired = this.store.expirePendingRequests(now, 'interrupted_on_restart');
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

  onDisconnect(): void {
    this.auth.onDisconnect();
  }

  async onReconnect(): Promise<void> {
    await this.auth.onReconnect();
  }

  /** Stops accepting new messages and new passive transcriptions while letting in-flight work finish. */
  beginShutdown(): void {
    this.stopping = true;
  }

  async processPendingLeaves(): Promise<string[]> {
    return this.auth.processPendingLeaves();
  }

  async drainTranscriptions(): Promise<number> {
    return this.transcriber.drainQueue();
  }

  /** Flushes all pending DM forward batches and waits for queued requests and active transcriptions to settle. */
  async flushBatches(): Promise<MessageOutcome[]> {
    const outcomes: MessageOutcome[] = [];
    const results = await Promise.allSettled([...this.pendingBatches.keys()].map((chatId) => this.flushChatBatch(chatId)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) outcomes.push(r.value);
    }
    while (this.chatChains.size > 0) {
      await Promise.allSettled([...this.chatChains.values()]);
    }
    await this.transcriber.waitForInFlight();
    return outcomes;
  }

  /** Main entry point for every normalized inbound message. */
  async onMessage(msg: InboundMessage): Promise<MessageOutcome> {
    if (this.stopping) return { status: 'ignored', reason: 'shutting_down' };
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
    const cleanup = () => {
      if (this.chatChains.get(chatId) === next) this.chatChains.delete(chatId);
    };
    next.then(cleanup, cleanup);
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
      void this.flushChatBatch(msg.chatId);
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

    return this.enqueueChatTask(chatId, () => this.runForwardBatch(batch)).catch((err) => {
      this.log.error('batch.flush_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
  }

  private async runForwardBatch(batch: PendingForwardBatch): Promise<MessageOutcome> {
    if (this.isPaused()) return { status: 'ignored', reason: 'bot_paused' };
    if (!(await this.auth.isChatAuthorized(batch.chatId))) {
      return { status: 'ignored', reason: this.unauthorizedReason() };
    }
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
      reply = `${this.config.botName} pausado. Envie /retomar para reativar.`;
    } else if (command === 'resume') {
      this.store.deleteKv(PAUSED_KV_KEY);
      reply = `${this.config.botName} retomado.`;
    } else {
      reply = statusReply({
        botName: this.config.botName,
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
    try {
      return await this.runRequest(input);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unexpected_error';
      this.log.error('request.unexpected_error', { requestId: input.requestId, chatId: input.msg.chatId, error: reason });
      if (this.store.getRequest(input.requestId)?.status === 'pending') {
        this.store.finishRequest(input.requestId, { status: 'failed', reason }, this.clock.now());
      }
      return { status: 'failed', requestId: input.requestId, reason };
    }
  }

  private async runRequest(input: {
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

    if (!(await this.auth.isChatAuthorized(msg.chatId))) {
      return this.denyUnauthorized(requestId, {});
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
    const referencedBotMsg =
      intent === 'continue' && triggerMessage.quotedWaId
        ? this.store.getMessageByWaId(msg.chatId, triggerMessage.quotedWaId)
        : intent === 'ask' && targets.length === 0
          ? this.store.recentBefore(msg.chatId, triggerMessage.id, 2).findLast((m) => m.isBot) ?? null
          : null;
    if (referencedBotMsg) {
      const priorReq = this.store.requestByResponseMessage(referencedBotMsg.id);
      priorSourceIds = priorReq
        ? [...(priorReq.targetMessageId ? [priorReq.targetMessageId] : []), ...priorReq.sources, referencedBotMsg.id]
        : [referencedBotMsg.id];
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
              intent,
              instruction,
              chatType: msg.chatType,
              dmLang: this.config.dmLang,
              requesterProfile: this.store.getProfile(senderId),
              targetLang: null,
            });
            const skipReason = this.config.audio.mode === 'off' ? 'disabled' : 'too_long';
            return this.finishWithReply({
              requestId,
              chatId: msg.chatId,
              replyToWaId: msg.messageId,
              text: audioUnavailableReply(lang, skipReason),
              reason: `audio_${skipReason}`,
              targetMessageId: item.id,
              responseLang: lang,
              sources: [item.id],
              costMicros: 0,
            });
          }
          // Implicitly resolved previous message was a skipped audio, while user wrote an explicit instruction:
          // proceed to answer the instruction without hijacking it.
          targets = [];
          break;
        }
        continue;
      }

      const tr = await this.transcriber.ensureTranscribed(item.id);
      if (tr.status === 'unauthorized') {
        return this.denyUnauthorized(requestId, { targetMessageId: item.id });
      }
      const updated = tr.message ?? item;
      targets[i] = updated;
      if (tr.status === 'done') requestAdmitted = true;
      if (tr.status === 'deferred_budget' && tr.budgetReason) {
        const lang = resolveResponseLang({
          intent,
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

    const primaryTarget = targets[0] ?? null;
    const extraTargets = targets.slice(1);
    const isSelfInline = targetRef.kind === 'self' && instruction !== '';
    const targetTexts = targets.map((t) =>
      isSelfInline && t.id === triggerMessage.id ? instruction : (t.transcript ?? t.text ?? ''),
    );
    const targetLangs = targets.map((t) =>
      isSelfInline && t.id === triggerMessage.id ? detectLang(instruction) : (t.transcriptLang ?? t.lang),
    );
    const hasPtTarget = targetLangs.includes('pt');
    const hasZhTarget = targetLangs.includes('zh');
    const detectedTargetLang = targetLangs.find((l) => l === 'pt' || l === 'zh') ?? null;
    const fallbackQuotedText = primaryTarget === null ? triggerMessage.quotedText : null;
    const targetLang = primaryTarget ? (detectedTargetLang ?? primaryTarget.lang) : detectLang(fallbackQuotedText);
    let targetBilingual =
      (hasPtTarget && hasZhTarget) ||
      targetTexts.some((txt) => isBilingual(txt)) ||
      (fallbackQuotedText ? isBilingual(fallbackQuotedText) : false);

    let contextLang: Lang | 'und' | null = null;
    if (msg.chatType === 'group' && (targetBilingual || ambiguousTarget || targetLang === 'und' || !targetLang)) {
      const recent = this.store.recentBefore(msg.chatId, triggerMessage.id, 6).filter((m) => !m.isBot);
      const recentScope = ambiguousTarget
        ? recent.filter((m) => m.senderId !== senderId && m.timestamp >= triggerMessage.timestamp - 120_000)
        : recent;
      let ptCount = 0;
      let zhCount = 0;
      for (const m of recentScope) {
        const l = m.transcriptLang ?? m.lang;
        if (l === 'pt') ptCount++;
        else if (l === 'zh') zhCount++;
      }
      if (ambiguousTarget && ptCount > 0 && zhCount > 0) targetBilingual = true;
      if (ptCount > zhCount) contextLang = 'pt';
      else if (zhCount > ptCount) contextLang = 'zh';
    }

    const responseLang = resolveResponseLang({
      intent,
      instruction,
      chatType: msg.chatType,
      dmLang: this.config.dmLang,
      requesterProfile: this.store.getProfile(senderId),
      targetLang,
      targetBilingual,
      contextLang,
    });

    // If a batch consisted exclusively of skipped audios (and no explicit text instruction), inform user at 0 cost.
    if (isBatch && targets.length > 0 && skippedAudioCount === targets.length && instruction === '') {
      const skipReason = this.config.audio.mode === 'off' ? 'disabled' : 'too_long';
      return this.finishWithReply({
        requestId,
        chatId: msg.chatId,
        replyToWaId: msg.messageId,
        text: audioUnavailableReply(responseLang, skipReason),
        reason: `audio_${skipReason}`,
        targetMessageId: primaryTarget?.id ?? null,
        responseLang,
        sources: targets.map((t) => t.id),
        costMicros: 0,
      });
    }

    // If all audio targets failed (on /transcrever or pure-audio forward batch with no text), avoid a pointless LLM reply.
    const allAudiosFailed =
      targets.length > 0 &&
      failedAudioCount > 0 &&
      (intent === 'transcribe' || (instruction === '' && targets.every((t) => t.kind === 'audio' && !t.transcript)));
    if (allAudiosFailed) {
      const sent = await this.sendAndStoreReply(msg.chatId, audioUnavailableReply(responseLang, 'unavailable'), msg.messageId);
      if (sent.status === 'unauthorized') {
        return this.denyUnauthorized(requestId, { targetMessageId: primaryTarget?.id ?? null, responseLang });
      }
      this.store.finishRequest(
        requestId,
        {
          status: 'failed',
          reason: 'audio_transcribe_failed',
          targetMessageId: primaryTarget?.id ?? null,
          responseLang,
          responseMessageId: sent.status === 'sent' ? sent.id : null,
        },
        this.clock.now(),
      );
      return { status: 'failed', requestId, reason: 'audio_transcribe_failed' };
    }

    // 3. Direct zero-token reuse when the user asked purely for verbatim transcript(s).
    if (intent === 'transcribe' && instruction === '' && targets.length > 0 && targets.every((t) => t.kind === 'audio' && Boolean(t.transcript))) {
      return this.finishWithReply({
        requestId,
        chatId: msg.chatId,
        replyToWaId: msg.messageId,
        text: targets.map((t) => t.transcript!).join('\n\n'),
        reason: 'transcript_reused',
        targetMessageId: primaryTarget?.id ?? null,
        responseLang,
        sources: targets.map((t) => t.id),
        costMicros: 0,
      });
    }

    // 4. Optional cross-language query expansion (only when chat history exceeds the recent window).
    let expandedTerms: string[] = [];
    let totalCostMicros = 0;
    const exceedsRecentWindow = this.store.countMessages(msg.chatId) > this.config.retrieval.recentMessages + targets.length;
    const needsExpansion =
      exceedsRecentWindow && (intent === 'ask' || intent === 'explain' || intent === 'continue') && this.config.llm.models.expand !== '';
    const expandSeed = [instruction, ...targets.map((t) => t.text ?? t.transcript ?? '')].filter(Boolean).join(' ').trim();
    if (needsExpansion && expandSeed) {
      const exp = await this.tryExpandQuery(msg.chatId, expandSeed, responseLang, requestId, requestAdmitted);
      if (exp.unauthorized) {
        return this.denyUnauthorized(requestId, { targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros });
      }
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

    // 6. Call LLM via centralized auth + preventive budget boundary, with bounded retries and truncation handling.
    // Once a direct request has started (admitted), continuation steps & retries complete without mid-flight cutoff.
    const model = this.config.llm.models.respond;
    const estimatedInput =
      this.config.llm.promptOverheadTokens +
      ctx.estimatedTokens +
      estimateTokens(instruction) +
      estimateTokens(primaryTarget === null ? triggerMessage.quotedText : null);
    let respondMaxOutput = effectiveMaxOutputTokens('respond', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model });
    const maxAttempts = this.config.llm.maxAttempts;

    let finalOut: RespondOutput | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const step = await this.callAuthorizedLlm(
        msg.chatId,
        {
          task: 'respond',
          model,
          passive: false,
          continuation: requestAdmitted || attempt > 1,
          estimate: { inputTokens: estimatedInput, outputTokens: respondMaxOutput },
          ref: `req:${requestId}#${attempt}`,
          now: this.clock.now(),
        },
        () =>
          this.llm.respond({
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
          }),
      );

      if (!step.ok) {
        if (step.kind === 'unauthorized') {
          return this.denyUnauthorized(requestId, {
            targetMessageId: primaryTarget?.id ?? null,
            responseLang,
            sources: ctx.sourceIds,
            model,
            costMicros: totalCostMicros,
          });
        }
        if (step.kind === 'config_error') {
          this.store.finishRequest(
            requestId,
            { status: 'failed', reason: step.reason, targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros },
            this.clock.now(),
          );
          return { status: 'failed', requestId, reason: step.reason };
        }
        if (step.kind === 'budget_denied') {
          await this.maybeSendBudgetNotice(msg.chatId, responseLang, step.reason, msg.messageId);
          this.store.finishRequest(
            requestId,
            { status: 'denied', reason: step.reason, targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros },
            this.clock.now(),
          );
          return { status: 'denied', requestId, reason: step.reason };
        }

        requestAdmitted = true;
        totalCostMicros += step.costMicros;
        this.log.warn('request.llm_error', {
          requestId,
          attempt,
          retryable: step.retryable,
          possiblyBilled: step.possiblyBilled,
          error: step.error,
        });

        if (!step.retryable || attempt === maxAttempts) {
          await this.sendAndStoreReply(msg.chatId, errorReply(responseLang), msg.messageId);
          this.store.finishRequest(
            requestId,
            {
              status: 'failed',
              reason: step.error,
              targetMessageId: primaryTarget?.id ?? null,
              responseLang,
              sources: ctx.sourceIds,
              model,
              costMicros: totalCostMicros,
            },
            this.clock.now(),
          );
          return { status: 'failed', requestId, reason: step.error };
        }
        continue;
      }

      requestAdmitted = true;
      totalCostMicros += step.costMicros;

      // If Gemini hit MAX_TOKENS, retry once with doubled output ceiling; if still truncated, append a clear notice.
      if (step.output.truncated) {
        this.log.warn('request.response_truncated', { requestId, chatId: msg.chatId, attempt, maxOutputTokens: respondMaxOutput });
        if (attempt < maxAttempts && respondMaxOutput < 8192) {
          respondMaxOutput = Math.min(8192, respondMaxOutput * 2);
          continue;
        }
      }

      finalOut = step.output;
      break;
    }

    if (!finalOut) {
      this.store.finishRequest(
        requestId,
        { status: 'failed', reason: 'exhausted_attempts', targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros },
        this.clock.now(),
      );
      return { status: 'failed', requestId, reason: 'exhausted_attempts' };
    }

    const finalText = finalOut.truncated ? `${finalOut.text}${truncatedNotice(responseLang)}` : finalOut.text;
    const outcome = await this.finishWithReply({
      requestId,
      chatId: msg.chatId,
      replyToWaId: msg.messageId,
      text: finalText,
      reason: finalOut.truncated ? 'truncated' : null,
      targetMessageId: primaryTarget?.id ?? null,
      responseLang,
      sources: ctx.sourceIds,
      model,
      costMicros: totalCostMicros,
    });
    if (outcome.status === 'replied') {
      this.log.info('request.replied', {
        requestId,
        chatId: msg.chatId,
        intent,
        responseLang,
        targetCount: targets.length,
        sourceCount: ctx.sourceIds.length,
        truncated: finalOut.truncated === true,
        costMicros: totalCostMicros,
        reply: finalText,
      });
    }
    return outcome;
  }

  private unauthorizedReason(): string {
    return this.auth.isConnected() ? 'group_unauthorized' : 'disconnected';
  }

  private denyUnauthorized(
    requestId: number,
    patch: {
      targetMessageId?: number | null;
      responseLang?: string | null;
      sources?: number[];
      model?: string | null;
      costMicros?: number;
    },
  ): MessageOutcome {
    const reason = this.unauthorizedReason();
    this.store.finishRequest(requestId, { status: 'denied', reason, ...patch }, this.clock.now());
    return { status: 'denied', requestId, reason };
  }

  private async finishWithReply(input: {
    requestId: number;
    chatId: string;
    replyToWaId: string;
    text: string;
    reason: string | null;
    targetMessageId: number | null;
    responseLang: Lang;
    sources: number[];
    model?: string;
    costMicros: number;
  }): Promise<MessageOutcome> {
    const sent = await this.sendAndStoreReply(input.chatId, input.text, input.replyToWaId);
    if (sent.status === 'unauthorized') {
      return this.denyUnauthorized(input.requestId, {
        targetMessageId: input.targetMessageId,
        responseLang: input.responseLang,
        sources: input.sources,
        model: input.model ?? null,
        costMicros: input.costMicros,
      });
    }
    if (sent.status === 'send_failed') {
      this.store.finishRequest(
        input.requestId,
        {
          status: 'failed',
          reason: 'send_failed',
          targetMessageId: input.targetMessageId,
          responseLang: input.responseLang,
          sources: input.sources,
          model: input.model ?? null,
          costMicros: input.costMicros,
        },
        this.clock.now(),
      );
      return { status: 'failed', requestId: input.requestId, reason: 'send_failed' };
    }
    this.store.finishRequest(
      input.requestId,
      {
        status: 'done',
        reason: input.reason,
        targetMessageId: input.targetMessageId,
        responseLang: input.responseLang,
        responseMessageId: sent.id,
        sources: input.sources,
        model: input.model ?? null,
        costMicros: input.costMicros,
      },
      this.clock.now(),
    );
    return {
      status: 'replied',
      requestId: input.requestId,
      responseWaId: sent.waId,
      responseLang: input.responseLang,
      sources: input.sources,
      costMicros: input.costMicros,
    };
  }

  /**
   * Centralized Gemini call boundary: enforces chat authorization and preventive budget
   * reservation/settlement for every expandQuery, respond, and retry call.
   */
  private async callAuthorizedLlm<T extends { usage: TokenUsage }>(
    chatId: string,
    reserveInput: ReserveInput,
    invoke: () => Promise<T>,
  ): Promise<
    | { ok: true; output: T; costMicros: number }
    | { ok: false; kind: 'unauthorized' }
    | { ok: false; kind: 'budget_denied'; reason: BudgetDenyReason }
    | { ok: false; kind: 'config_error'; reason: string }
    | { ok: false; kind: 'llm_error'; error: string; retryable: boolean; possiblyBilled: boolean; costMicros: number }
  > {
    if (!(await this.auth.isChatAuthorized(chatId))) {
      return { ok: false, kind: 'unauthorized' };
    }

    let reservation;
    try {
      reservation = this.budget.reserve(reserveInput);
    } catch (err) {
      return { ok: false, kind: 'config_error', reason: err instanceof Error ? err.message : 'pricing_error' };
    }
    if (!reservation.ok) {
      return { ok: false, kind: 'budget_denied', reason: reservation.reason };
    }

    try {
      const output = await invoke();
      const settled = this.budget.settle(reservation.id, reserveInput.model, output.usage, this.clock.now());
      if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);
      return { ok: true, output, costMicros: settled.actualMicros };
    } catch (err) {
      const llmErr = err instanceof LlmError ? err : null;
      const possiblyBilled = llmErr ? llmErr.possiblyBilled : true;
      const retryable = llmErr ? llmErr.retryable : false;
      let costMicros = 0;

      if (possiblyBilled) {
        const settled = this.budget.settleUnknown(reservation.id, this.clock.now());
        costMicros = settled.actualMicros;
        if (settled.monthlyAlertTriggered) await this.notifyAdminsMonthlyAlert(settled.snapshot);
      } else {
        this.budget.release(reservation.id, this.clock.now());
      }

      return {
        ok: false,
        kind: 'llm_error',
        error: err instanceof Error ? err.message : 'llm_error',
        retryable,
        possiblyBilled,
        costMicros,
      };
    }
  }

  private resolveTarget(chatId: string, trigger: StoredMessage, senderId: string, ref: TargetRef): StoredMessage | null {
    if (ref.kind === 'none') return null;
    if (ref.kind === 'self') return trigger;
    if (ref.kind === 'quoted') return this.store.getMessageByWaId(chatId, ref.waId);
    return this.store.findPreviousRelevant(chatId, trigger.id, senderId);
  }

  private async tryExpandQuery(
    chatId: string,
    text: string,
    lang: Lang,
    requestId: number,
    continuation: boolean,
  ): Promise<{ terms: string[]; costMicros: number; admitted: boolean; unauthorized: boolean }> {
    const model = this.config.llm.models.expand;
    const expandMaxOutput = effectiveMaxOutputTokens('expand', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model });
    const step = await this.callAuthorizedLlm(
      chatId,
      {
        task: 'expand',
        model,
        passive: false,
        continuation,
        estimate: { inputTokens: estimateTokens(text) + 150, outputTokens: expandMaxOutput },
        ref: `exp:${requestId}`,
        now: this.clock.now(),
      },
      () => this.llm.expandQuery({ text, lang, model, maxOutputTokens: expandMaxOutput }),
    );

    if (step.ok) {
      return { terms: step.output.terms, costMicros: step.costMicros, admitted: true, unauthorized: false };
    }
    if (step.kind === 'unauthorized') {
      return { terms: [], costMicros: 0, admitted: false, unauthorized: true };
    }
    if (step.kind === 'llm_error') {
      return { terms: [], costMicros: step.costMicros, admitted: step.possiblyBilled, unauthorized: false };
    }
    return { terms: [], costMicros: 0, admitted: false, unauthorized: false };
  }

  /**
   * Centralized reply boundary: verifies authorization/connection before every outgoing
   * reply or operational notice, handles transport send failures safely, and avoids
   * polluting real message history in shadow mode.
   */
  private async sendAndStoreReply(
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed'; error: string }> {
    if (!(await this.auth.isChatAuthorized(chatId))) {
      return { status: 'unauthorized' };
    }
    let sent: { waId: string; suppressed?: boolean };
    try {
      sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log.warn('request.send_failed', { chatId, error });
      return { status: 'send_failed', error };
    }
    // In shadow mode, never contaminate real conversation history with unsent simulated replies.
    if (sent.suppressed) {
      return { status: 'sent', id: null, waId: sent.waId };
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
    return { status: 'sent', id: stored.id, waId: sent.waId };
  }

  private async maybeSendBudgetNotice(chatId: string, lang: Lang, reason: BudgetDenyReason, replyToWaId: string): Promise<void> {
    const snap = this.budget.snapshot(this.clock.now());
    const period = reason === 'monthly_limit' ? snap.month : snap.day;
    const key = `budget_notice:${chatId}:${reason}:${period}`;
    if (this.store.getKv(key) !== null) return;
    const sent = await this.sendAndStoreReply(chatId, budgetExceededReply(lang, reason), replyToWaId);
    if (sent.status === 'sent') {
      this.store.setKvOnce(key, '1', this.clock.now());
    }
  }

  private async notifyAdminsMonthlyAlert(snap: BudgetSnapshot): Promise<void> {
    const msg = monthlyAlertMessage(snap, this.config.botName);
    this.log.warn('budget.monthly_alert', { month: snap.month, monthSpentMicros: snap.monthSpentMicros });
    if (!this.auth.isConnected()) return;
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
