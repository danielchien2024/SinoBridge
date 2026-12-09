import { createHash } from 'node:crypto';
import type { BudgetDenyReason, BudgetLedger, BudgetSnapshot } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { detectLang } from '../domain/text.ts';
import type { StoredMessage } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { LlmError, type Clock, type LlmPort, type Logger, type WhatsAppPort } from './ports.ts';

export interface TranscribeAttemptResult {
  message: StoredMessage | null;
  status: 'done' | 'deferred_budget' | 'unauthorized' | 'failed' | 'unavailable';
  budgetReason?: BudgetDenyReason;
  stopQueue?: boolean;
}

const RETRY_BACKOFF_MS = [30_000, 90_000, 180_000] as const;

function retryDelayMs(attemptNumber: number): number {
  return RETRY_BACKOFF_MS[Math.min(Math.max(0, attemptNumber - 1), RETRY_BACKOFF_MS.length - 1)]!;
}

/**
 * Single-pass audio transcriber (both passive queue and on-demand).
 * - Deduplicates concurrent transcription of the same message via `inFlight`.
 * - Reuses stored transcripts forever (0 duplicate LLM calls).
 * - Reserves budget preventively before downloading or calling the LLM.
 * - Clears `media_ref` upon completion or terminal failure (no unnecessary media retention).
 */
export class Transcriber {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly onMonthlyAlert: (snap: BudgetSnapshot) => Promise<void>;
  private readonly isPaused: () => boolean;
  private readonly isChatActive: (chatId: string) => Promise<boolean>;
  private readonly inFlight = new Map<number, Promise<TranscribeAttemptResult>>();

  constructor(deps: {
    store: Store;
    wa: WhatsAppPort;
    llm: LlmPort;
    budget: BudgetLedger;
    config: Config;
    clock: Clock;
    log: Logger;
    isPaused: () => boolean;
    isChatActive?: (chatId: string) => Promise<boolean>;
    onMonthlyAlert: (snap: BudgetSnapshot) => Promise<void>;
  }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.llm = deps.llm;
    this.budget = deps.budget;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isPaused = deps.isPaused;
    this.isChatActive = deps.isChatActive ?? (async () => true);
    this.onMonthlyAlert = deps.onMonthlyAlert;
  }

  /**
   * Ensures a specific audio message is transcribed once (interactive priority).
   * Reuses an existing transcript or awaits an already-running passive transcription.
   */
  async ensureTranscribed(messageId: number): Promise<TranscribeAttemptResult> {
    const existing = this.inFlight.get(messageId);
    if (existing) {
      const res = await existing;
      if (res.budgetReason !== 'passive_daily_limit') return res;
    }

    const msg = this.store.getMessage(messageId);
    if (!msg) return { message: null, status: 'unavailable' };
    if (msg.transcriptStatus === 'done') return { message: msg, status: 'done' };
    if (msg.kind !== 'audio' || msg.transcriptStatus === 'skipped' || !msg.mediaRef) {
      return { message: msg, status: 'unavailable' };
    }

    const claimed = this.store.claimTranscript(messageId, this.clock.now(), this.config.audio.maxAttempts);
    if (!claimed) {
      // Either already in-flight elsewhere or attempts exhausted.
      const fresh = this.store.getMessage(messageId);
      if (fresh?.transcriptStatus === 'done') return { message: fresh, status: 'done' };
      return { message: fresh, status: 'failed' };
    }

    const fresh = this.store.getMessage(messageId);
    if (!fresh) return { message: null, status: 'unavailable' };
    return this.track(fresh, false);
  }

  /**
   * Drains pending passive audio transcriptions with bounded concurrency.
   * Advances a monotonic cursor so unprogressable items can never be re-selected in a loop,
   * and stops immediately when paused, budget-capped, or misconfigured.
   */
  async drainQueue(): Promise<number> {
    if (this.isPaused() || this.config.audio.mode !== 'eager') return 0;
    let processed = 0;
    let stop = false;
    let cursorId = 0;

    const worker = async (): Promise<void> => {
      while (!stop && !this.isPaused()) {
        const claimed = this.store.claimNextTranscript(this.clock.now(), this.config.audio.maxAttempts, cursorId);
        if (!claimed) return;
        if (claimed.id > cursorId) cursorId = claimed.id;
        const result = await this.track(claimed, true);
        if (result.status === 'done') processed++;
        if (result.status === 'deferred_budget' || result.stopQueue) {
          stop = true;
          return;
        }
      }
    };

    const workers = Array.from({ length: this.config.audio.concurrency }, () => worker());
    await Promise.allSettled(workers);
    return processed;
  }

  /** Waits for any currently running transcriptions to settle (used on graceful shutdown). */
  async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  private track(msg: StoredMessage, passive: boolean): Promise<TranscribeAttemptResult> {
    const p = this.runClaimed(msg, passive).finally(() => {
      this.inFlight.delete(msg.id);
    });
    this.inFlight.set(msg.id, p);
    return p;
  }

  private async runClaimed(msg: StoredMessage, passive: boolean): Promise<TranscribeAttemptResult> {
    const fallbackStatus = this.config.audio.mode === 'eager' ? 'pending' : 'none';
    if (!(await this.isChatActive(msg.chatId))) {
      this.store.releaseTranscript(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    const now = this.clock.now();
    const model = this.config.llm.models.transcribe;
    const seconds = Math.max(1, msg.audioSeconds ?? 30);
    const audioInputTokens = Math.ceil(seconds * this.config.audio.tokensPerSecond);
    // Coherent limit used for both preventive budget reservation and LLM generation.
    const maxOutputTokens = effectiveMaxOutputTokens('transcribe', this.config.llm.maxOutputTokens, this.config.llm.thinkingLevel, {
      model,
      audioSeconds: seconds,
    });
    const estimate = {
      inputTokens: audioInputTokens + 200,
      audioInputTokens,
      outputTokens: maxOutputTokens,
    };

    let reservation;
    try {
      reservation = this.budget.reserve({
        task: 'transcribe',
        model,
        passive,
        estimate,
        ref: `msg:${msg.id}`,
        now,
      });
    } catch (err) {
      this.store.releaseTranscript(msg.id, fallbackStatus);
      this.log.error('transcribe.budget_config_error', {
        messageId: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { message: this.store.getMessage(msg.id), status: 'failed', stopQueue: true };
    }

    if (!reservation.ok) {
      // Return to queue without consuming an attempt (passive) or leave untranscribed (lazy).
      this.store.releaseTranscript(msg.id, fallbackStatus);
      this.log.warn('transcribe.deferred_budget', {
        messageId: msg.id,
        passive,
        reason: reservation.reason,
      });
      return { message: this.store.getMessage(msg.id), status: 'deferred_budget', budgetReason: reservation.reason };
    }

    // Download audio payload into memory only after budget is reserved.
    const mediaRef = msg.mediaRef;
    let payload: { bytes: Uint8Array; mimeType: string } | null = null;
    let downloadFailed = false;
    try {
      payload = mediaRef ? await this.wa.downloadAudio(mediaRef) : null;
    } catch (err) {
      downloadFailed = true;
      this.log.warn('transcribe.download_error', {
        messageId: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Abort before accounting download errors or calling Gemini if authorization/connection was lost.
    if (!(await this.isChatActive(msg.chatId))) {
      this.budget.release(reservation.id, this.clock.now());
      this.store.releaseTranscript(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    if (!payload) {
      // Never called the LLM -> release reservation in full.
      // A null return (unrecoverable missing metadata) is terminal; a thrown error retries with backoff.
      this.budget.release(reservation.id, this.clock.now());
      const terminal = !downloadFailed;
      const attempt = msg.transcriptAttempts + 1;
      const nextRetryAt = terminal ? null : this.clock.now() + retryDelayMs(attempt);
      this.store.failTranscript(msg.id, this.config.audio.maxAttempts, terminal, nextRetryAt);
      return { message: this.store.getMessage(msg.id), status: 'unavailable' };
    }

    // Content-hash deduplication: reuse prior transcript for identical audio bytes at 0 cost.
    const audioSha256 = createHash('sha256').update(payload.bytes).digest('hex');
    const cached = this.store.findTranscriptByAudioHash(audioSha256);
    if (cached) {
      this.budget.release(reservation.id, this.clock.now());
      this.store.completeTranscript(msg.id, cached.transcript, cached.lang, cached.model, audioSha256);
      if (!msg.isForwarded && cached.lang !== 'und') {
        this.store.bumpLang(msg.senderId, msg.senderName, cached.lang, this.clock.now());
      }
      this.log.info('transcribe.reused_hash', { messageId: msg.id, chatId: msg.chatId, lang: cached.lang });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }

    try {
      const out = await this.llm.transcribe({
        audio: payload.bytes,
        mimeType: payload.mimeType,
        model,
        maxOutputTokens,
      });
      const settled = this.budget.settle(reservation.id, model, out.usage, this.clock.now());
      const lang = out.lang === 'und' ? detectLang(out.text) : out.lang;
      this.store.completeTranscript(msg.id, out.text, lang, model, audioSha256);
      if (!msg.isForwarded && lang !== 'und') {
        this.store.bumpLang(msg.senderId, msg.senderName, lang, this.clock.now());
      }
      this.log.info('transcribe.done', {
        messageId: msg.id,
        chatId: msg.chatId,
        lang,
        attempt: msg.transcriptAttempts + 1,
        recovered: msg.transcriptAttempts > 0,
        costMicros: settled.actualMicros,
        transcript: out.text,
      });
      if (settled.monthlyAlertTriggered) await this.onMonthlyAlert(settled.snapshot);
      return { message: this.store.getMessage(msg.id), status: 'done' };
    } catch (err) {
      const llmErr = err instanceof LlmError ? err : null;
      const possiblyBilled = llmErr ? llmErr.possiblyBilled : true;
      const terminal = llmErr ? !llmErr.retryable : false;

      if (possiblyBilled) {
        const settled = this.budget.settleUnknown(reservation.id, this.clock.now());
        if (settled.monthlyAlertTriggered) await this.onMonthlyAlert(settled.snapshot);
      } else {
        this.budget.release(reservation.id, this.clock.now());
      }

      const attempt = msg.transcriptAttempts + 1;
      const nextRetryAt = terminal ? null : this.clock.now() + retryDelayMs(attempt);
      const nextStatus = this.store.failTranscript(msg.id, this.config.audio.maxAttempts, terminal, nextRetryAt);
      this.log.warn('transcribe.failed', {
        messageId: msg.id,
        attempt,
        nextStatus,
        nextRetryAt: nextStatus === 'pending' ? nextRetryAt : null,
        possiblyBilled,
        error: err instanceof Error ? err.message : String(err),
      });
      return { message: this.store.getMessage(msg.id), status: 'failed' };
    }
  }
}
