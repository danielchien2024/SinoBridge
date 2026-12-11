import { createHash } from 'node:crypto';
import type { BudgetDenyReason, BudgetLedger } from '../budget/ledger.ts';
import { effectiveMaxOutputTokens } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import { detectLang } from '../domain/text.ts';
import type { StoredMessage } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { callPaid, type PaidWork } from './paid-call.ts';
import { type Clock, type LlmPort, type Logger, type WhatsAppPort } from './ports.ts';

export interface TranscribeAttemptResult {
  message: StoredMessage | null;
  status: 'done' | 'deferred_budget' | 'unauthorized' | 'failed' | 'unavailable';
  budgetReason?: BudgetDenyReason;
  stopQueue?: boolean;
}

const AUDIO_TOKENS_PER_SECOND = 32;
const AUDIO_MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [30_000, 90_000, 180_000] as const;

function retryDelayMs(attempt: number): number {
  return RETRY_BACKOFF_MS[Math.min(Math.max(0, attempt - 1), RETRY_BACKOFF_MS.length - 1)]!;
}

/**
 * Single-pass audio transcriber (passive queue + on-demand).
 * Deduplicates in-flight & identical audio hashes (SHA-256), reserves budget preventively,
 * and drops `media_ref` upon completion or terminal failure.
 */
export class Transcriber {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly onCompleted: (msg: StoredMessage) => void;
  private readonly isPaused: () => boolean;
  private readonly isChatActive: (chatId: string) => Promise<boolean>;
  private readonly byHash = new Map<string, Promise<TranscribeAttemptResult>>();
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
    onCompleted: (msg: StoredMessage) => void;
    isChatActive?: (chatId: string) => Promise<boolean>;
  }) {
    this.onCompleted = deps.onCompleted;
    this.store = deps.store;
    this.wa = deps.wa;
    this.llm = deps.llm;
    this.budget = deps.budget;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isPaused = deps.isPaused;
    this.isChatActive = deps.isChatActive ?? (async () => true);
  }

  /** Ensures a specific audio message is transcribed once (interactive priority). */
  async ensureTranscribed(messageId: number, work = { admitted: false, costMicros: 0 }): Promise<TranscribeAttemptResult> {
    const existing = this.inFlight.get(messageId);
    if (existing) {
      const result = await existing;
      if (result.status !== 'deferred_budget' || !work.admitted) return result;
    }
    const msg = this.store.getMessage(messageId);
    if (!msg) return { message: null, status: 'unavailable' };
    if (msg.transcriptStatus === 'done') return { message: msg, status: 'done' };
    if (msg.kind !== 'audio' || msg.transcriptStatus === 'skipped' || !msg.mediaRef) {
      return { message: msg, status: 'unavailable' };
    }

    if (!this.store.claimTranscript(messageId, this.clock.now(), AUDIO_MAX_ATTEMPTS)) {
      const fresh = this.store.getMessage(messageId);
      return { message: fresh, status: fresh?.transcriptStatus === 'done' ? 'done' : 'failed' };
    }
    const fresh = this.store.getMessage(messageId);
    return fresh ? this.track(fresh, false, work) : { message: null, status: 'unavailable' };
  }

  /** Sequentially drains pending passive audio transcriptions with monotonic cursor (never loops). */
  async drainQueue(): Promise<number> {
    if (this.isPaused() || this.config.audio.mode !== 'eager') return 0;
    let processed = 0;
    let cursorId = 0;

    while (!this.isPaused()) {
      const claimed = this.store.claimNextTranscript(this.clock.now(), AUDIO_MAX_ATTEMPTS, cursorId);
      if (!claimed) break;
      cursorId = claimed.id;
      const result = await this.track(claimed, true);
      if (result.status === 'done') processed++;
      if (result.status === 'deferred_budget' || result.stopQueue) break;
    }
    return processed;
  }

  /** Waits for any currently running transcriptions to settle (used on graceful shutdown). */
  async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  private track(msg: StoredMessage, passive: boolean, work = { admitted: false, costMicros: 0 }): Promise<TranscribeAttemptResult> {
    const p = this.runClaimed(msg, passive, work).finally(() => this.inFlight.delete(msg.id));
    this.inFlight.set(msg.id, p);
    return p;
  }

  private async runClaimed(msg: StoredMessage, passive: boolean, work: PaidWork): Promise<TranscribeAttemptResult> {
    const fallbackStatus = this.config.audio.mode === 'eager' ? 'pending' : 'none';
    if (!(await this.isChatActive(msg.chatId))) {
      this.store.releaseTranscript(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    let payload: { bytes: Uint8Array; mimeType: string } | null = null;
    let downloadFailed = false;
    try {
      payload = msg.mediaRef ? await this.wa.downloadAudio(msg.mediaRef) : null;
    } catch (err) {
      downloadFailed = true;
      this.log.warn('transcribe.download_error', { messageId: msg.id, error: err instanceof Error ? err.message : String(err) });
    }

    if (!(await this.isChatActive(msg.chatId))) {
      this.store.releaseTranscript(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    if (!payload) {
      const terminal = !downloadFailed;
      const nextRetryAt = terminal ? null : this.clock.now() + retryDelayMs(msg.transcriptAttempts + 1);
      this.store.failTranscript(msg.id, AUDIO_MAX_ATTEMPTS, terminal, nextRetryAt);
      return { message: this.store.getMessage(msg.id), status: 'unavailable' };
    }

    // Content-hash deduplication: reuse prior transcript for identical audio bytes at 0 cost.
    const audioSha256 = createHash('sha256').update(payload.bytes).digest('hex');
    while (this.byHash.has(audioSha256)) {
      await this.byHash.get(audioSha256);
      if (!await this.isChatActive(msg.chatId)) {
        this.store.releaseTranscript(msg.id, fallbackStatus);
        return { message: msg, status: 'unauthorized' };
      }
    }
    const cached = this.store.findTranscriptByAudioHash(audioSha256);
    if (cached) {
      this.store.completeTranscript(msg.id, cached.transcript, cached.lang, cached.model, audioSha256);
      this.onCompleted(msg);
      if (!msg.isForwarded && cached.lang !== 'und') this.store.bumpLang(msg.senderId, msg.senderName, cached.lang, this.clock.now());
      this.log.info('transcribe.reused_hash', { messageId: msg.id, chatId: msg.chatId, lang: cached.lang });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }

    const pending = this.transcribeBytes(msg, payload, audioSha256, passive, work);
    this.byHash.set(audioSha256, pending);
    try {
      return await pending;
    } finally {
      this.byHash.delete(audioSha256);
    }
  }

  private async transcribeBytes(msg: StoredMessage, payload: { bytes: Uint8Array; mimeType: string },
    audioSha256: string, passive: boolean, work: PaidWork): Promise<TranscribeAttemptResult> {
    const model = this.config.llm.models.transcribe;
    const seconds = Math.max(1, msg.audioSeconds ?? 30);
    const audioInputTokens = Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
    const maxOutputTokens = effectiveMaxOutputTokens('transcribe', this.config.llm.maxOutputTokens, null, {
      model,
      audioSeconds: seconds,
    });

    const step = await callPaid(this.budget, this.clock, () => this.isChatActive(msg.chatId), work, {
      task: 'transcribe', model, passive,
      estimate: { inputTokens: audioInputTokens + 200, audioInputTokens, outputTokens: maxOutputTokens },
      ref: 'msg:' + msg.id,
    }, () => this.llm.transcribe({ audio: payload.bytes, mimeType: payload.mimeType, model, maxOutputTokens }));
    if (step.ok) {
      const out = step.output;
      const lang = out.lang === 'und' ? detectLang(out.text) : out.lang;
      this.store.completeTranscript(msg.id, out.text, lang, model, audioSha256);
      this.onCompleted(msg);
      if (!msg.isForwarded && lang !== 'und') this.store.bumpLang(msg.senderId, msg.senderName, lang, this.clock.now());
      this.log.info('transcribe.done', {
        messageId: msg.id,
        chatId: msg.chatId,
        lang,
        attempt: msg.transcriptAttempts + 1,
        recovered: msg.transcriptAttempts > 0,
        costMicros: step.costMicros,
        transcript: out.text,
      });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }
    if (step.kind !== 'llm_error') {
      this.store.releaseTranscript(msg.id, this.config.audio.mode === 'eager' ? 'pending' : 'none');
      if (step.kind === 'config_error') this.log.error('transcribe.budget_config_error', { messageId: msg.id, reason: step.reason });
      if (step.kind === 'budget_denied') return { message: msg, status: 'deferred_budget', budgetReason: step.reason };
      return { message: msg, status: step.kind === 'unauthorized' ? 'unauthorized' : 'failed', stopQueue: true };
    }
    const terminal = !step.retryable;
    const attempt = msg.transcriptAttempts + 1;
    const nextRetryAt = terminal ? null : this.clock.now() + retryDelayMs(attempt);
    const nextStatus = this.store.failTranscript(msg.id, AUDIO_MAX_ATTEMPTS, terminal, nextRetryAt);
    this.log.warn('transcribe.failed', {
      messageId: msg.id,
      attempt,
      nextStatus,
      nextRetryAt: nextStatus === 'pending' ? nextRetryAt : null,
      possiblyBilled: step.possiblyBilled,
      error: step.error,
    });
    return { message: this.store.getMessage(msg.id), status: 'failed' };
  }
}
