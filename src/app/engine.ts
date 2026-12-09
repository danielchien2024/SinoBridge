import type { BudgetDenyReason, BudgetLedger, BudgetSnapshot } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { checkRate } from '../domain/abuse.ts';
import { phoneJid } from '../domain/identity.ts';
import { classifyInteraction, resolveResponseLang } from '../domain/interaction.ts';
import { detectLang, estimateTokens, truncate } from '../domain/text.ts';
import type { AdminCommand, InboundCall, InboundMessage, Intent, Lang, PersonRef, StoredMessage, TargetRef, TranscriptStatus } from '../domain/types.ts';
import { retrieveContext } from '../memory/retrieval.ts';
import type { Store } from '../memory/store.ts';
import { audioUnavailableReply, budgetExceededReply, errorReply, monthlyAlertMessage, statusReply, truncatedNotice } from '../ops/replies.ts';
import { AuthService } from './auth-service.ts';
import { LlmError, type Clock, type LlmPort, type Logger, type WhatsAppPort } from './ports.ts';
import { Transcriber } from './transcriber.ts';

export type MessageOutcome =
  | { status: 'ignored'; reason: string }
  | { status: 'duplicate'; messageId: number }
  | { status: 'stored_silent'; messageId: number }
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

/**
 * Core application engine (completely offline-testable via WhatsAppPort & LlmPort).
 * Coordinates authorization, ingestion, silent tracking, passive & on-demand audio
 * transcription, context retrieval, preventive budgeting, abuse limits, and replies.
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

  async onParticipantsChanged(chatId: string, participants?: readonly PersonRef[] | null): Promise<void> {
    await this.auth.onParticipantsChanged(chatId, participants);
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

    return this.executeRequest({
      requestId: req.id,
      triggerId: inserted.id,
      msg,
      senderId,
      intent: interaction.intent,
      instruction,
      targetRef: interaction.target,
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
  }): Promise<MessageOutcome> {
    const now = this.clock.now();
    const { requestId, triggerId, msg, senderId, intent, instruction, targetRef } = input;

    // 1. Deterministic abuse control (zero LLM calls).
    const rate = checkRate({ now, ...this.store.rateState(senderId, msg.chatId, now, requestId) }, this.config.limits);
    if (!rate.ok) {
      this.store.finishRequest(requestId, { status: 'denied', reason: rate.reason }, now);
      this.log.warn('request.rate_limited', { requestId, chatId: msg.chatId, reason: rate.reason });
      return { status: 'denied', requestId, reason: rate.reason };
    }

    const triggerMessage = this.store.getMessage(triggerId);
    if (!triggerMessage) {
      this.store.finishRequest(requestId, { status: 'failed', reason: 'trigger_missing' }, now);
      return { status: 'failed', requestId, reason: 'trigger_missing' };
    }

    // 2. Resolve target message & prior continuation sources.
    let target = this.resolveTarget(msg.chatId, triggerMessage, senderId, targetRef);
    const targetImplicit = targetRef.kind === 'previous';
    const targetUnavailable = (targetRef.kind === 'quoted' || targetRef.kind === 'previous') && target === null;
    const ambiguousTarget =
      targetImplicit &&
      target !== null &&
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

    // 3. Ensure target audio is transcribed once (reusing existing transcript when present).
    if (target && target.kind === 'audio' && target.transcriptStatus !== 'done') {
      if (target.transcriptStatus === 'skipped') {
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
            { status: 'done', reason: `audio_${skipReason}`, targetMessageId: target.id, responseLang: lang, responseMessageId: sent.id, sources: [target.id] },
            this.clock.now(),
          );
          return { status: 'replied', requestId, responseWaId: sent.waId, responseLang: lang, sources: [target.id], costMicros: 0 };
        }
        // Implicitly resolved previous message was a skipped audio, while user wrote an explicit instruction:
        // proceed to answer the instruction without hijacking it.
        target = null;
      } else {
        const tr = await this.transcriber.ensureTranscribed(target.id);
        target = tr.message ?? target;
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
          this.store.finishRequest(requestId, { status: 'denied', reason: tr.budgetReason, targetMessageId: target.id, responseLang: lang }, this.clock.now());
          return { status: 'denied', requestId, reason: tr.budgetReason };
        }
        if (tr.status !== 'done' && intent === 'transcribe') {
          const lang = resolveResponseLang({
            instruction,
            chatType: msg.chatType,
            dmLang: this.config.dmLang,
            requesterProfile: this.store.getProfile(senderId),
            targetLang: null,
          });
          const sent = await this.sendAndStoreReply(msg.chatId, audioUnavailableReply(lang, 'unavailable'), msg.messageId);
          this.store.finishRequest(
            requestId,
            { status: 'failed', reason: 'audio_transcribe_failed', targetMessageId: target.id, responseLang: lang, responseMessageId: sent.id },
            this.clock.now(),
          );
          return { status: 'failed', requestId, reason: 'audio_transcribe_failed' };
        }
      }
    }

    const targetLang = target ? (target.transcriptLang ?? target.lang) : detectLang(triggerMessage.quotedText);
    const responseLang = resolveResponseLang({
      instruction,
      chatType: msg.chatType,
      dmLang: this.config.dmLang,
      requesterProfile: this.store.getProfile(senderId),
      targetLang,
    });

    // 4. Direct zero-token reuse when the user asked purely for a verbatim transcript.
    if (intent === 'transcribe' && target?.kind === 'audio' && target.transcript && instruction === '') {
      const sent = await this.sendAndStoreReply(msg.chatId, target.transcript, msg.messageId);
      this.store.finishRequest(
        requestId,
        {
          status: 'done',
          reason: 'transcript_reused',
          targetMessageId: target.id,
          responseLang,
          responseMessageId: sent.id,
          sources: [target.id],
          costMicros: 0,
        },
        this.clock.now(),
      );
      return { status: 'replied', requestId, responseWaId: sent.waId, responseLang, sources: [target.id], costMicros: 0 };
    }

    // 5. Optional cross-language query expansion (only when chat history exceeds the recent window).
    let expandedTerms: string[] = [];
    let totalCostMicros = 0;
    const exceedsRecentWindow = this.store.countMessages(msg.chatId) > this.config.retrieval.recentMessages + 1;
    const needsExpansion =
      exceedsRecentWindow && (intent === 'ask' || intent === 'explain' || intent === 'continue') && this.config.llm.models.expand !== '';
    const expandSeed = [instruction, target?.text ?? target?.transcript ?? ''].filter(Boolean).join(' ').trim();
    if (needsExpansion && expandSeed) {
      const exp = await this.tryExpandQuery(expandSeed, responseLang, requestId, requestAdmitted);
      expandedTerms = exp.terms;
      totalCostMicros += exp.costMicros;
      if (exp.admitted) requestAdmitted = true;
    }

    // 6. Selective context retrieval (isolated to chatId, capped by token budget, traceable).
    const ctx = retrieveContext(this.store, this.config.retrieval, {
      chatId: msg.chatId,
      triggerMessage,
      intent,
      instruction,
      target,
      priorSourceIds,
      expandedTerms,
    });

    // 7. Call LLM with coherent preventive budget reservation, bounded retries, and truncation handling.
    // Once a direct request has started (admitted), continuation steps & retries complete without mid-flight cutoff.
    const model = this.config.llm.models.respond;
    const estimatedInput =
      this.config.llm.promptOverheadTokens + ctx.estimatedTokens + estimateTokens(instruction) + estimateTokens(triggerMessage.quotedText);
    let respondMaxOutput = effectiveMaxOutputTokens('respond', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel);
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
        this.store.finishRequest(requestId, { status: 'failed', reason, targetMessageId: target?.id ?? null, responseLang }, this.clock.now());
        return { status: 'failed', requestId, reason };
      }

      if (!reservation.ok) {
        await this.maybeSendBudgetNotice(msg.chatId, responseLang, reservation.reason, msg.messageId);
        this.store.finishRequest(
          requestId,
          { status: 'denied', reason: reservation.reason, targetMessageId: target?.id ?? null, responseLang, costMicros: totalCostMicros },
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
          target,
          quotedFallbackText: target === null ? triggerMessage.quotedText : null,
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

        const finalText = out.truncated ? `${out.text}${truncatedNotice(responseLang)}` : out.text;
        const sent = await this.sendAndStoreReply(msg.chatId, finalText, msg.messageId);
        this.store.finishRequest(
          requestId,
          {
            status: 'done',
            reason: out.truncated ? 'truncated' : null,
            targetMessageId: target?.id ?? null,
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
          await this.sendAndStoreReply(msg.chatId, errorReply(responseLang), msg.messageId);
          this.store.finishRequest(
            requestId,
            {
              status: 'failed',
              reason: err instanceof Error ? err.message : 'llm_error',
              targetMessageId: target?.id ?? null,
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
    const expandMaxOutput = effectiveMaxOutputTokens('expand', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel);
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

  private async sendAndStoreReply(chatId: string, text: string, replyToWaId?: string): Promise<{ id: number; waId: string }> {
    const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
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
