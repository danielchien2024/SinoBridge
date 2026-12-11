import type { BudgetDenyReason, BudgetLedger, BudgetSnapshot, ReserveInput } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens, type TokenUsage } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { phoneJid } from '../domain/identity.ts';
import { classifyInteraction, resolveResponseLang } from '../domain/interaction.ts';
import { detectLang, estimateTokens, truncate } from '../domain/text.ts';
import type { AdminCommand, InboundCall, InboundMessage, Intent, Lang, StoredMessage, TargetRef, TranscriptStatus } from '../domain/types.ts';
import { retrieveContext } from '../memory/retrieval.ts';
import { extractTerms } from '../memory/search.ts';
import type { RequestStatus, Store } from '../memory/store.ts';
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
const MAX_INSTRUCTION_CHARS = 2000;
const REQUEST_MAX_AGE_MS = 10 * 60_000;
const PROMPT_OVERHEAD_TOKENS = 800;
const LLM_MAX_ATTEMPTS = 2;
const MAX_BATCH_MESSAGES = 10;
const MAX_BATCH_WAIT_MS = 12_000;
const MAX_CONCURRENT_REQUESTS = 3;
const FOLLOW_UP_WINDOW_MS = 5 * 60_000;

interface PendingForwardBatch {
  chatId: string;
  senderId: string;
  messageIds: number[];
  lastMsg: InboundMessage;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface RequestInput {
  requestId: number;
  triggerId: number;
  msg: InboundMessage;
  senderId: string;
  intent: Intent;
  instruction: string;
  targetRef: TargetRef;
  batchTargetIds?: readonly number[];
}

/**
 * Core application engine (100% offline-testable via WhatsAppPort & LlmPort).
 * Coordinates presence authorization, silent tracking, audio transcription,
 * DM forward batching, per-chat serialization, selective retrieval, budgeting, and replies.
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

  /** Startup recovery (single instance): reconciles all orphaned reservations, transcripts, requests, and active groups. */
  recover(): RecoveryReport {
    const now = this.clock.now();
    this.auth.onDisconnect();
    const staleReservationsSettled = this.budget.reconcileStale(now);
    const staleTranscriptsRequeued = this.store.recoverStaleTranscripts(this.config.audio.mode === 'eager' ? 'pending' : 'none');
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
      this.log.warn('call.reject_failed', { callId: call.callId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async onParticipantsChanged(chatId: string, change?: ParticipantChange): Promise<void> {
    await this.auth.onParticipantsChanged(chatId, change);
  }

  onDisconnect(): void {
    this.auth.onDisconnect();
  }

  async onReconnect(): Promise<void> {
    await this.auth.onReconnect();
  }

  /** Stops accepting new messages and passive transcriptions while letting in-flight work finish. */
  beginShutdown(): void {
    this.stopping = true;
  }

  async processPendingLeaves(): Promise<string[]> {
    return this.auth.processPendingLeaves();
  }

  async drainTranscriptions(): Promise<number> {
    return this.transcriber.drainQueue();
  }

  /** Flushes pending DM forward batches and waits for queued requests and active transcriptions to settle. */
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
      if (!check.authorized) return { status: 'ignored', reason: 'unauthorized_dm' };
      senderId = check.identity.personId;
      senderIsAdmin = check.admin;
      this.store.ensureChat(msg.chatId, 'direct', msg.chatName ?? msg.senderName ?? null, now);
      this.store.setChatStatus(msg.chatId, 'active', null, null, now);
    } else {
      const status = await this.auth.checkGroupForMessage(msg.chatId, msg.chatName);
      if (status !== 'active') return { status: 'ignored', reason: `group_${status}` };
      senderId = this.store.resolve(msg.sender, now).personId;
    }

    if (msg.quoted?.sender) this.store.resolve(msg.quoted.sender, now);

    const interaction = msg.offline
      ? ({ type: 'none' } as const)
      : classifyInteraction(msg, {
          bot: this.wa.getBotIdentity(),
          chatType: msg.chatType,
          senderIsAdmin,
        });

    // Suppress redundant lone @mentions in DM while a forward batch or request is already processing.
    const isDmLoneMention =
      msg.chatType === 'direct' &&
      !msg.quoted &&
      !/(?:^|\s)[/／]/.test((msg.text ?? '').trim()) &&
      interaction.type === 'request' &&
      interaction.intent === 'explain' &&
      interaction.instruction === '' &&
      interaction.target.kind === 'previous';
    if (isDmLoneMention && (this.pendingBatches.has(msg.chatId) || this.chatChains.has(msg.chatId))) {
      if (this.pendingBatches.has(msg.chatId)) void this.flushChatBatch(msg.chatId);
      this.log.debug('dm.mention_suppressed_while_processing', { chatId: msg.chatId, waId: msg.messageId });
      return { status: 'ignored', reason: 'mention_while_processing' };
    }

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
    if (!msg.isForwarded && lang !== 'und' && !(interaction.type === 'request' && interaction.instruction === '')) {
      this.store.bumpLang(senderId, msg.senderName ?? null, lang, now);
    }
    if (interaction.type === 'none') return { status: 'stored_silent', messageId: inserted.id };

    if (interaction.type === 'admin') {
      await this.handleAdminCommand(msg, interaction.command);
      return { status: 'admin_handled', command: interaction.command };
    }
    if (this.isPaused()) return { status: 'ignored', reason: 'bot_paused' };
    if (now - msg.timestamp > REQUEST_MAX_AGE_MS) return { status: 'ignored', reason: 'stale_message' };

    const instruction = truncate(interaction.instruction, MAX_INSTRUCTION_CHARS);

    // Temporal batching applies strictly to forwarded bursts in authorized DMs.
    if (msg.chatType === 'direct' && this.config.forwardBatchWindowMs > 0) {
      if (msg.isForwarded) return this.enqueueForwardBatch(msg, senderId, inserted.id, now, this.config.forwardBatchWindowMs);
      if (this.pendingBatches.has(msg.chatId)) void this.flushChatBatch(msg.chatId);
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
      return (await this.flushChatBatch(msg.chatId)) ?? { status: 'batched', messageId };
    }
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => void this.flushChatBatch(msg.chatId), windowMs);
    batch.timer.unref?.();
    return { status: 'batched', messageId };
  }

  private flushChatBatch(chatId: string): Promise<MessageOutcome | null> {
    const batch = this.pendingBatches.get(chatId);
    if (!batch) return Promise.resolve(null);
    this.pendingBatches.delete(chatId);
    if (batch.timer) clearTimeout(batch.timer);

    return this.enqueueChatTask(chatId, () => this.runForwardBatch(batch)).catch((err) => {
      this.log.error('batch.flush_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
  }

  private async runForwardBatch(batch: PendingForwardBatch): Promise<MessageOutcome> {
    if (this.isPaused()) return { status: 'ignored', reason: 'bot_paused' };
    if (!(await this.auth.isChatAuthorized(batch.chatId))) return { status: 'ignored', reason: this.unauthorizedReason() };

    const now = this.clock.now();
    const triggerId = batch.messageIds[batch.messageIds.length - 1]!;
    const intent: Intent = batch.messageIds.length === 1 && batch.lastMsg.kind === 'text' ? 'translate' : 'explain';
    const req = this.store.insertRequest(
      {
        chatId: batch.chatId,
        triggerMessageId: triggerId,
        requesterId: batch.senderId,
        intent,
        instruction: '',
        targetKind: batch.messageIds.length > 1 ? 'batch' : 'self',
      },
      now,
    );
    if (!req.inserted) return { status: 'duplicate', messageId: triggerId };

    this.log.debug('batch.flushed', { chatId: batch.chatId, requestId: req.id, intent, count: batch.messageIds.length });
    return this.executeRequest({
      requestId: req.id,
      triggerId,
      msg: batch.lastMsg,
      senderId: batch.senderId,
      intent,
      instruction: '',
      targetRef: { kind: 'self' },
      batchTargetIds: batch.messageIds,
    });
  }

  private initialTranscriptStatus(msg: InboundMessage): TranscriptStatus {
    if (msg.kind !== 'audio' || !msg.audio) return 'none';
    if (this.config.audio.mode === 'off' || msg.audio.seconds > this.config.audio.maxSeconds) return 'skipped';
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

  private async executeRequest(input: RequestInput): Promise<MessageOutcome> {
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

  private async runRequest(input: RequestInput): Promise<MessageOutcome> {
    const { requestId, triggerId, msg, senderId, intent, instruction, targetRef, batchTargetIds } = input;
    const finish = (
      status: Extract<RequestStatus, 'denied' | 'failed'>,
      reason: string,
      extra: { targetMessageId?: number | null; responseLang?: Lang; responseMessageId?: number | null; sources?: number[]; model?: string; costMicros?: number } = {},
    ): MessageOutcome => {
      this.store.finishRequest(requestId, { status, reason, ...extra }, this.clock.now());
      return { status, requestId, reason };
    };

    if (!(await this.auth.isChatAuthorized(msg.chatId))) return finish('denied', this.unauthorizedReason());

    const triggerMessage = this.store.getMessage(triggerId);
    if (!triggerMessage) return finish('failed', 'trigger_missing');

    // 1. Resolve target message(s) and prior bot-reply sources (quoted reply or immediately preceding explanation).
    const isBatch = Boolean(batchTargetIds && batchTargetIds.length > 0);
    let targets: StoredMessage[] = isBatch
      ? batchTargetIds!.map((id) => this.store.getMessage(id)).filter((m): m is StoredMessage => m !== null && m.chatId === msg.chatId)
      : (() => {
          const single = this.resolveTarget(msg.chatId, triggerMessage, senderId, targetRef);
          return single ? [single] : [];
        })();

    const targetUnavailable = !isBatch && (targetRef.kind === 'quoted' || targetRef.kind === 'previous') && targets.length === 0;
    const isUnquotedAsk = intent === 'ask' && targets.length === 0;
    const isUnquotedLoneExplain = intent === 'explain' && instruction === '' && !triggerMessage.quotedWaId;
    const referencedBotMsg =
      intent === 'continue' && triggerMessage.quotedWaId
        ? this.store.getMessageByWaId(msg.chatId, triggerMessage.quotedWaId)
        : isUnquotedAsk || isUnquotedLoneExplain
          ? this.store
              .recentBefore(msg.chatId, triggerMessage.id, isUnquotedAsk ? 2 : 1)
              .findLast((m) => m.isBot && triggerMessage.timestamp - m.timestamp <= FOLLOW_UP_WINDOW_MS) ?? null
          : null;
    const priorReq = referencedBotMsg ? this.store.requestByResponseMessage(referencedBotMsg.id) : null;
    const priorSourceIds = referencedBotMsg
      ? priorReq
        ? [...(priorReq.targetMessageId ? [priorReq.targetMessageId] : []), ...priorReq.sources, referencedBotMsg.id]
        : [referencedBotMsg.id]
      : [];

    // 2. Ensure target audio(s) are transcribed once (reusing stored transcripts & SHA-256 cache).
    let requestAdmitted = false;
    let skippedAudioCount = 0;
    let failedAudioCount = 0;
    const langInput = { intent, instruction, chatType: msg.chatType, dmLang: this.config.dmLang };

    for (let i = 0; i < targets.length; i++) {
      const item = targets[i]!;
      if (item.kind !== 'audio' || item.transcriptStatus === 'done') continue;

      if (item.transcriptStatus === 'skipped') {
        skippedAudioCount++;
        if (!isBatch && targets.length === 1 && targetRef.kind === 'previous' && intent !== 'transcribe' && instruction !== '') {
          // Implicit previous message was a skipped audio, while user wrote an explicit instruction: don't hijack it.
          targets = [];
          skippedAudioCount = 0;
          break;
        }
        continue;
      }

      const tr = await this.transcriber.ensureTranscribed(item.id);
      if (tr.status === 'unauthorized') return finish('denied', this.unauthorizedReason(), { targetMessageId: item.id });
      targets[i] = tr.message ?? item;
      if (tr.status === 'done') requestAdmitted = true;
      else if (tr.status === 'deferred_budget' && tr.budgetReason) {
        const responseLang = resolveResponseLang({ ...langInput, requesterProfile: this.store.getProfile(senderId), targetLang: null });
        await this.maybeSendBudgetNotice(msg.chatId, responseLang, tr.budgetReason, msg.messageId);
        return finish('denied', tr.budgetReason, { targetMessageId: targets[i]!.id, responseLang });
      } else {
        failedAudioCount++;
      }
    }

    const primaryTarget = targets[0] ?? null;
    const isSelfInline = targetRef.kind === 'self' && instruction !== '' && primaryTarget?.id === triggerMessage.id;
    const targetLang = isSelfInline
      ? detectLang(instruction)
      : primaryTarget
        ? (targets.map((t) => t.transcriptLang ?? t.lang).find((l) => l === 'pt' || l === 'zh') ?? primaryTarget.lang)
        : detectLang(triggerMessage.quotedText);
    const requesterProfile = this.store.getProfile(senderId);
    const responseLang = resolveResponseLang({ ...langInput, requesterProfile, targetLang });

    // 3. Zero-token short circuits: all-skipped audios, all-failed pure-audio targets, or pure /transcrever reuse.
    if (targets.length > 0 && skippedAudioCount === targets.length && (instruction === '' || intent === 'transcribe' || targetRef.kind !== 'previous')) {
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

    if (
      targets.length > 0 &&
      failedAudioCount > 0 &&
      (intent === 'transcribe' || (instruction === '' && targets.every((t) => t.kind === 'audio' && !t.transcript)))
    ) {
      const sent = await this.sendAndStoreReply(msg.chatId, audioUnavailableReply(responseLang, 'unavailable'), msg.messageId);
      if (sent.status === 'unauthorized') return finish('denied', this.unauthorizedReason(), { targetMessageId: primaryTarget?.id ?? null, responseLang });
      return finish('failed', 'audio_transcribe_failed', {
        targetMessageId: primaryTarget?.id ?? null,
        responseLang,
        responseMessageId: sent.status === 'sent' ? sent.id : null,
      });
    }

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

    // 4. Optional cross-language query expansion (only for open group history questions beyond the recent window).
    let expandedTerms: string[] = [];
    let totalCostMicros = 0;
    const needsExpansion =
      msg.chatType === 'group' &&
      intent === 'ask' &&
      targets.length === 0 &&
      referencedBotMsg === null &&
      this.config.llm.models.expand !== '' &&
      extractTerms(instruction).length > 0 &&
      this.store.countMessages(msg.chatId) > this.config.retrieval.recentMessages + 1;
    if (needsExpansion) {
      const expModel = this.config.llm.models.expand;
      const expandMaxOutput = effectiveMaxOutputTokens('expand', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model: expModel });
      const exp = await this.callAuthorizedLlm(
        msg.chatId,
        {
          task: 'expand',
          model: expModel,
          passive: false,
          continuation: requestAdmitted,
          estimate: { inputTokens: estimateTokens(instruction) + 150, outputTokens: expandMaxOutput },
          ref: `exp:${requestId}`,
          now: this.clock.now(),
        },
        () => this.llm.expandQuery({ text: instruction, lang: responseLang, model: expModel, maxOutputTokens: expandMaxOutput }),
      );
      if (!exp.ok && exp.kind === 'unauthorized') {
        return finish('denied', this.unauthorizedReason(), { targetMessageId: primaryTarget?.id ?? null, responseLang });
      }
      if (exp.ok) {
        expandedTerms = exp.output.terms;
        totalCostMicros += exp.costMicros;
        requestAdmitted = true;
      } else if (exp.kind === 'llm_error') {
        totalCostMicros += exp.costMicros;
        if (exp.possiblyBilled) requestAdmitted = true;
      }
    }

    // 5. Selective context retrieval (isolated to chatId, capped by token budget, traceable).
    const ctx = retrieveContext(this.store, this.config.retrieval, {
      chatId: msg.chatId,
      triggerMessage,
      intent,
      instruction,
      target: primaryTarget,
      extraTargets: targets.slice(1),
      priorSourceIds,
      expandedTerms,
    });
    const requesterName =
      msg.senderName ??
      requesterProfile?.displayName ??
      ctx.messages.findLast((m) => m.senderId === senderId && m.senderName)?.senderName ??
      null;

    // 6. Generate response through centralized auth + budget boundary with bounded retries and truncation recovery.
    const model = this.config.llm.models.respond;
    const estimatedInput =
      PROMPT_OVERHEAD_TOKENS +
      ctx.estimatedTokens +
      estimateTokens(instruction) +
      estimateTokens(primaryTarget === null ? triggerMessage.quotedText : null);
    let respondMaxOutput = effectiveMaxOutputTokens('respond', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, { model });

    let finalOut: RespondOutput | null = null;
    for (let attempt = 1; attempt <= LLM_MAX_ATTEMPTS; attempt++) {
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
            requesterName,
            target: primaryTarget,
            ...(targets.length > 1 ? { targets } : {}),
            quotedFallbackText: primaryTarget === null ? triggerMessage.quotedText : null,
            targetUnavailable,
            context: ctx.messages,
            model,
            maxOutputTokens: respondMaxOutput,
          }),
      );

      if (!step.ok) {
        const meta = { targetMessageId: primaryTarget?.id ?? null, responseLang, sources: ctx.sourceIds, model, costMicros: totalCostMicros };
        if (step.kind === 'unauthorized') return finish('denied', this.unauthorizedReason(), meta);
        if (step.kind === 'config_error') return finish('failed', step.reason, meta);
        if (step.kind === 'budget_denied') {
          await this.maybeSendBudgetNotice(msg.chatId, responseLang, step.reason, msg.messageId);
          return finish('denied', step.reason, meta);
        }

        requestAdmitted = true;
        totalCostMicros += step.costMicros;
        this.log.warn('request.llm_error', { requestId, attempt, retryable: step.retryable, possiblyBilled: step.possiblyBilled, error: step.error });
        if (!step.retryable || attempt === LLM_MAX_ATTEMPTS) {
          await this.sendAndStoreReply(msg.chatId, errorReply(responseLang), msg.messageId);
          return finish('failed', step.error, { ...meta, costMicros: totalCostMicros });
        }
        continue;
      }

      requestAdmitted = true;
      totalCostMicros += step.costMicros;
      if (step.output.truncated) {
        this.log.warn('request.response_truncated', { requestId, chatId: msg.chatId, attempt, maxOutputTokens: respondMaxOutput });
        if (attempt < LLM_MAX_ATTEMPTS && respondMaxOutput < 8192) {
          respondMaxOutput = Math.min(8192, respondMaxOutput * 2);
          continue;
        }
      }
      finalOut = step.output;
      break;
    }

    if (!finalOut) return finish('failed', 'exhausted_attempts', { targetMessageId: primaryTarget?.id ?? null, responseLang, costMicros: totalCostMicros });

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
    const base = {
      targetMessageId: input.targetMessageId,
      responseLang: input.responseLang,
      sources: input.sources,
      model: input.model ?? null,
      costMicros: input.costMicros,
    };
    if (sent.status !== 'sent') {
      const status = sent.status === 'unauthorized' ? 'denied' : 'failed';
      const reason = sent.status === 'unauthorized' ? this.unauthorizedReason() : 'send_failed';
      this.store.finishRequest(input.requestId, { status, reason, ...base }, this.clock.now());
      return { status, requestId: input.requestId, reason };
    }
    this.store.finishRequest(input.requestId, { status: 'done', reason: input.reason, responseMessageId: sent.id, ...base }, this.clock.now());
    return {
      status: 'replied',
      requestId: input.requestId,
      responseWaId: sent.waId,
      responseLang: input.responseLang,
      sources: input.sources,
      costMicros: input.costMicros,
    };
  }

  /** Centralized Gemini call boundary: enforces chat authorization and preventive budget control. */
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
    if (!(await this.auth.isChatAuthorized(chatId))) return { ok: false, kind: 'unauthorized' };

    let reservation;
    try {
      reservation = this.budget.reserve(reserveInput);
    } catch (err) {
      return { ok: false, kind: 'config_error', reason: err instanceof Error ? err.message : 'pricing_error' };
    }
    if (!reservation.ok) return { ok: false, kind: 'budget_denied', reason: reservation.reason };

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
      return { ok: false, kind: 'llm_error', error: err instanceof Error ? err.message : 'llm_error', retryable, possiblyBilled, costMicros };
    }
  }

  private resolveTarget(chatId: string, trigger: StoredMessage, senderId: string, ref: TargetRef): StoredMessage | null {
    if (ref.kind === 'none') return null;
    if (ref.kind === 'self') return trigger;
    if (ref.kind === 'quoted') return this.store.getMessageByWaId(chatId, ref.waId);
    return this.store.findPreviousRelevant(chatId, trigger.id, senderId);
  }

  /** Centralized reply boundary: verifies authorization/connection, handles send errors, isolates shadow mode. */
  private async sendAndStoreReply(
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed'; error: string }> {
    if (!(await this.auth.isChatAuthorized(chatId))) return { status: 'unauthorized' };
    let sent: { waId: string; suppressed?: boolean };
    try {
      sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log.warn('request.send_failed', { chatId, error });
      return { status: 'send_failed', error };
    }
    if (sent.suppressed) return { status: 'sent', id: null, waId: sent.waId };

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
    if (sent.status === 'sent') this.store.setKvOnce(key, '1', this.clock.now());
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
