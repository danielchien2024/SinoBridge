import { createHash } from 'node:crypto';
import type { BudgetDenyReason, BudgetLedger } from '../budget/ledger.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../budget/pricing.ts';
import type { Config } from '../config.ts';
import {
  classifyMediaAttachment,
  decodeTextMedia,
  isMediaAttachmentKind,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  resolveMediaSpec,
} from '../domain/media.ts';
import { estimateTokens } from '../domain/text.ts';
import type { InboundMessage, MediaStatus, StoredMessage, TranscriptStatus } from '../domain/types.ts';
import { messageTimeFormatter } from '../ai/prompts.ts';
import type { Store } from '../memory/store.ts';
import { callPaid, type PaidWork } from './paid-call.ts';
import { MediaTooLargeError, type Clock, type LlmPort, type Logger, type MediaSelectionCandidate, type WhatsAppPort } from './ports.ts';

const EXTRACT_MAX_OUTPUT_TOKENS = 2048;
const SELECT_MAX_OUTPUT_TOKENS = 256;
export const MAX_CONTEXTUAL_MEDIA_SELECT = 3;
export const PENDING_MEDIA_WINDOW_MS = 72 * 60 * 60 * 1000;
const MAX_SELECTION_CANDIDATES = 12;

export interface ExtractAttemptResult {
  message: StoredMessage | null;
  status: 'done' | 'skipped' | 'deferred_budget' | 'unauthorized' | 'failed' | 'unavailable';
  reason?: string;
  maxMb?: number;
  reused?: boolean;
  transient?: boolean;
  budgetReason?: BudgetDenyReason;
}

export interface TargetMediaSummary {
  targets: StoredMessage[];
  extractedIds: number[];
  tooLargeMaxMb: number | null;
  unsupportedCount: number;
  failedCount: number;
  unauthorized: boolean;
  budgetDenied?: BudgetDenyReason;
}

export interface ContextualMediaResult {
  status: 'ok' | 'unauthorized' | 'budget_denied';
  budgetReason?: BudgetDenyReason;
  updatedMessages: StoredMessage[];
  extractedIds: number[];
}

const PERMANENT_DOWNLOAD_RE = /\b(403|404|410)\b|gone|expired|not found|empty media key|invalid media|bad decrypt|decrypt|mac mismatch|corrupt/i;

export interface InitialMediaMeta {
  mediaRef: string | null;
  mediaMime: string | null;
  mediaName: string | null;
  mediaBytes: number | null;
  mediaStatus: MediaStatus;
}

/** Extracts lightweight arrival metadata for `messages` without downloading any file. */
export function initialMediaMeta(msg: InboundMessage, transcriptStatus: TranscriptStatus): InitialMediaMeta {
  if (msg.kind === 'audio') {
    return {
      mediaRef: transcriptStatus === 'skipped' ? null : (msg.audio?.mediaRef ?? null),
      mediaMime: msg.audio?.mimeType ?? null,
      mediaName: null,
      mediaBytes: null,
      mediaStatus: 'none',
    };
  }
  if (!isMediaAttachmentKind(msg.kind)) {
    const skipped = msg.kind === 'video' || msg.kind === 'other';
    return { mediaRef: null, mediaMime: null, mediaName: null, mediaBytes: null, mediaStatus: skipped ? 'skipped' : 'none' };
  }
  const info = msg.media;
  if (!info) return { mediaRef: null, mediaMime: null, mediaName: null, mediaBytes: null, mediaStatus: 'skipped' };
  const fileName = info.fileName?.trim() || null;
  const fileBytes = info.fileBytes ?? null;
  if (info.skipReason) {
    return { mediaRef: null, mediaMime: info.mimeType || null, mediaName: fileName, mediaBytes: fileBytes, mediaStatus: 'skipped' };
  }
  const decision = classifyMediaAttachment(msg.kind, info.mimeType, fileName, fileBytes);
  if (!decision.supported) {
    return { mediaRef: null, mediaMime: decision.mimeType || null, mediaName: fileName, mediaBytes: fileBytes, mediaStatus: 'skipped' };
  }
  return {
    mediaRef: info.mediaRef ?? null,
    mediaMime: decision.spec.mimeType,
    mediaName: fileName,
    mediaBytes: fileBytes,
    mediaStatus: info.mediaRef ? 'none' : 'skipped',
  };
}

/** Merges contextually extracted files into the retrieved prompt context in chronological order. */
export function mergeExtractedContext(
  ctx: { messages: StoredMessage[]; sourceIds: number[]; groupNames: Record<string, string>; estimatedTokens: number },
  updatedMessages: readonly StoredMessage[],
  groups: ReadonlyMap<string, string>,
): void {
  const byId = new Map(ctx.messages.map((m) => [m.id, m]));
  for (const m of updatedMessages) {
    byId.set(m.id, m);
    if (!ctx.sourceIds.includes(m.id)) ctx.sourceIds.push(m.id);
    const group = groups.get(m.chatId);
    if (group) ctx.groupNames[m.chatId] = group;
    ctx.estimatedTokens += estimateTokens(m.mediaExtract);
  }
  ctx.messages = [...byId.values()].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
}

function isPermanentDownloadError(err: unknown): boolean {
  const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : NaN;
  if (status === 403 || status === 404 || status === 410) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return PERMANENT_DOWNLOAD_RE.test(msg);
}

/**
 * On-demand extractor and contextual selector for images (<= 6 MB) and documents (<= 12 MB).
 * - Strictly enforces at most 1 in-memory download/extraction at a time (e2-micro RAM protection).
 * - Uses `gemini-4-neon` exclusively for extraction and `gemini-4-hydrogen` for lightweight selection.
 * - Reuses SHA-256 extractions at 0 cost, preserves caption/fileName, and keeps `media_ref` on transient errors.
 */
export class MediaExtractor {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly inFlight = new Map<number, Promise<ExtractAttemptResult>>();
  private readonly byHash = new Map<string, Promise<ExtractAttemptResult>>();
  private activeSlot = false;
  private readonly slotWaiters: Array<() => void> = [];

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
  }

  /** Waits for any running extractions to finish (used during graceful shutdown). */
  async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  /** Ensures a single image/document message is extracted once on demand. */
  async ensureExtracted(
    messageId: number,
    work: PaidWork,
    authorized: () => Promise<boolean>,
  ): Promise<ExtractAttemptResult> {
    const existing = this.inFlight.get(messageId);
    if (existing) {
      const res = await existing;
      if (res.status !== 'deferred_budget' || !work.admitted) return res;
    }

    const current = this.store.getMessage(messageId);
    if (!current || (current.kind !== 'image' && current.kind !== 'document')) {
      return { message: current, status: 'unavailable', reason: 'not_media' };
    }
    if (current.mediaStatus === 'done' && current.mediaExtract) {
      return { message: current, status: 'done', reused: true };
    }
    if (current.mediaStatus === 'skipped') {
      const check = classifyMediaAttachment(current.kind, current.mediaMime, current.mediaName, current.mediaBytes);
      return {
        message: current,
        status: 'skipped',
        reason: check.supported ? 'unsupported_format' : check.reason,
        ...(check.supported ? {} : check.maxMb ? { maxMb: check.maxMb } : {}),
      };
    }

    const claimed = this.store.claimMedia(messageId);
    if (!claimed) {
      const fresh = this.store.getMessage(messageId);
      if (fresh?.mediaStatus === 'done' && fresh.mediaExtract) return { message: fresh, status: 'done', reused: true };
      return { message: fresh, status: 'unavailable', reason: 'no_media_ref' };
    }

    const p = this.withSlot(() => this.runClaimed(claimed, work, authorized)).finally(() => {
      this.inFlight.delete(messageId);
    });
    this.inFlight.set(messageId, p);
    return p;
  }

  /** Extracts all directly targeted image/document messages sequentially. */
  async extractTargets(
    targets: readonly StoredMessage[],
    work: PaidWork,
    authorizedFor: (msg: StoredMessage) => Promise<boolean>,
  ): Promise<TargetMediaSummary> {
    const updated = [...targets];
    const extractedIds: number[] = [];
    let tooLargeMaxMb: number | null = null;
    let unsupportedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < updated.length; i++) {
      const item = updated[i]!;
      if (item.kind !== 'image' && item.kind !== 'document') continue;

      if (item.mediaStatus === 'done' && item.mediaExtract) continue;
      if (item.mediaStatus === 'skipped') {
        const check = classifyMediaAttachment(item.kind, item.mediaMime, item.mediaName, item.mediaBytes);
        if (!check.supported && check.reason === 'too_large') tooLargeMaxMb = check.maxMb ?? 12;
        else unsupportedCount++;
        continue;
      }
      if (!item.mediaRef) {
        if (item.mediaStatus === 'failed') failedCount++;
        else unsupportedCount++;
        continue;
      }

      const res = await this.ensureExtracted(item.id, work, () => authorizedFor(item));
      if (res.message) updated[i] = res.message;
      if (res.status === 'unauthorized') {
        return { targets: updated, extractedIds, tooLargeMaxMb, unsupportedCount, failedCount, unauthorized: true };
      }
      if (res.status === 'deferred_budget' && res.budgetReason) {
        return {
          targets: updated,
          extractedIds,
          tooLargeMaxMb,
          unsupportedCount,
          failedCount,
          unauthorized: false,
          budgetDenied: res.budgetReason,
        };
      }
      if (res.status === 'done') {
        extractedIds.push(item.id);
      } else if (res.status === 'skipped') {
        if (res.reason === 'too_large') tooLargeMaxMb = res.maxMb ?? 12;
        else unsupportedCount++;
      } else {
        failedCount++;
      }
    }

    return { targets: updated, extractedIds, tooLargeMaxMb, unsupportedCount, failedCount, unauthorized: false };
  }

  /**
   * For unquoted questions: finds eligible unopened images/documents in context or authorized chats,
   * uses `gemini-4-hydrogen` to select at most 3 relevant files, and extracts them with `gemini-4-neon`.
   */
  async selectAndExtractContextual(input: {
    requestId: number;
    chatId: string;
    triggerId: number;
    requestTimestamp: number;
    query: string;
    context: readonly StoredMessage[];
    groupNames: Readonly<Record<string, string>>;
    candidateChatIds: readonly string[];
    iceAudience?: { chatId: string; iceId: string };
    readable: (m: StoredMessage) => boolean;
    formatSender: (m: StoredMessage) => string;
    authorizedForIds: (ids: readonly number[]) => Promise<boolean>;
    work: PaidWork;
  }): Promise<ContextualMediaResult> {
    if (!input.query.trim()) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const isEligiblePending = (m: StoredMessage): boolean =>
      (m.kind === 'image' || m.kind === 'document') &&
      m.mediaStatus === 'none' &&
      m.mediaRef !== null &&
      m.id !== input.triggerId &&
      input.readable(m);

    const seen = new Set<number>();
    const fromContext: StoredMessage[] = [];
    for (const m of input.context) {
      if (isEligiblePending(m) && !seen.has(m.id)) {
        seen.add(m.id);
        fromContext.push(m);
      }
    }
    fromContext.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);

    const fromRecent: StoredMessage[] = [];
    const sinceTs = input.requestTimestamp - PENDING_MEDIA_WINDOW_MS;
    for (const m of this.store.recentPendingMedia(
      input.candidateChatIds,
      input.triggerId,
      MAX_SELECTION_CANDIDATES,
      sinceTs,
      input.iceAudience,
    )) {
      if (isEligiblePending(m) && !seen.has(m.id)) {
        seen.add(m.id);
        fromRecent.push(m);
      }
    }

    const candidates = [...fromContext, ...fromRecent]
      .slice(0, MAX_SELECTION_CANDIDATES)
      .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);

    if (candidates.length === 0) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const candidateIds = candidates.map((c) => c.id);
    const formatter = messageTimeFormatter(this.config.timeZone);
    const selectionCandidates: MediaSelectionCandidate[] = candidates.map((m) => {
      const group = input.groupNames[m.chatId];
      return {
        id: m.id,
        date: formatter.format(m.timestamp),
        ...(group ? { chatName: group } : {}),
        sender: input.formatSender(m),
        kind: m.kind as 'image' | 'document',
        fileName: m.mediaName,
        mimeType: m.mediaMime,
        bytes: m.mediaBytes,
        caption: m.text,
      };
    });

    const recentContext = input.context
      .filter((m) => m.text?.trim() || m.transcript?.trim() || m.mediaExtract?.trim())
      .slice(-6)
      .map((m) => {
        const who = input.formatSender(m);
        const body = (m.mediaExtract ?? m.transcript ?? m.text ?? '').slice(0, 160);
        return `[#${m.id} | ${who}] ${body}`;
      });

    const startedAt = this.clock.now();
    const estInput =
      350 +
      estimateTokens(input.query) +
      estimateTokens(JSON.stringify(selectionCandidates)) +
      estimateTokens(recentContext.join('\n'));

    const step = await callPaid(
      this.budget,
      this.clock,
      () => input.authorizedForIds(candidateIds),
      input.work,
      {
        task: 'select_media',
        model: GEMINI_MODEL,
        passive: false,
        estimate: { inputTokens: estInput, outputTokens: SELECT_MAX_OUTPUT_TOKENS },
        ref: `sel:${input.requestId}`,
      },
      () =>
        this.llm.selectMedia({
          query: input.query,
          recentContext,
          candidates: selectionCandidates,
          maxSelect: MAX_CONTEXTUAL_MEDIA_SELECT,
          model: GEMINI_MODEL,
          maxOutputTokens: SELECT_MAX_OUTPUT_TOKENS,
        }),
    );

    if (!step.ok) {
      if (step.kind === 'unauthorized') return { status: 'unauthorized', updatedMessages: [], extractedIds: [] };
      if (step.kind === 'budget_denied') {
        return { status: 'budget_denied', budgetReason: step.reason, updatedMessages: [], extractedIds: [] };
      }
      this.log.warn('media.select_failed', { requestId: input.requestId, chatId: input.chatId, reason: step.kind });
      return { status: 'ok', updatedMessages: [], extractedIds: [] };
    }

    const allowed = new Set(candidateIds);
    const chosenIds = [...new Set(step.output.selectedIds.filter((id) => allowed.has(id)))].slice(0, MAX_CONTEXTUAL_MEDIA_SELECT);
    this.log.info('media.selected', {
      requestId: input.requestId,
      chatId: input.chatId,
      candidateCount: candidates.length,
      selectedCount: chosenIds.length,
      latencyMs: this.clock.now() - startedAt,
      ...step.output.usage,
      costMicros: step.costMicros,
    });

    if (chosenIds.length === 0) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const updatedMessages: StoredMessage[] = [];
    const extractedIds: number[] = [];
    for (const id of chosenIds) {
      const res = await this.ensureExtracted(id, input.work, () => input.authorizedForIds([id]));
      if (res.status === 'unauthorized') return { status: 'unauthorized', updatedMessages, extractedIds };
      if (res.status === 'deferred_budget' && res.budgetReason) {
        return { status: 'budget_denied', budgetReason: res.budgetReason, updatedMessages, extractedIds };
      }
      if (res.message) {
        updatedMessages.push(res.status === 'failed' ? { ...res.message, mediaStatus: 'failed' } : res.message);
      }
      if (res.status === 'done') extractedIds.push(id);
    }

    return { status: 'ok', updatedMessages, extractedIds };
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeSlot) {
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
    }
    this.activeSlot = true;
    try {
      return await fn();
    } finally {
      this.activeSlot = false;
      this.slotWaiters.shift()?.();
    }
  }

  private async runClaimed(
    msg: StoredMessage,
    work: PaidWork,
    authorized: () => Promise<boolean>,
  ): Promise<ExtractAttemptResult> {
    const startedAt = this.clock.now();
    if (!(await authorized())) {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    const preSpec = resolveMediaSpec(msg.kind, msg.mediaMime, msg.mediaName);
    const maxBytes = preSpec?.maxBytes ?? (msg.kind === 'image' ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES);
    const maxMb = preSpec?.maxMb ?? (msg.kind === 'image' ? 6 : 12);

    let payload: { bytes: Uint8Array; mimeType: string } | null = null;
    try {
      payload = msg.mediaRef ? await this.wa.downloadMedia(msg.mediaRef, { maxBytes }) : null;
    } catch (err) {
      if (err instanceof MediaTooLargeError) {
        this.store.skipMedia(msg.id, err.receivedBytes);
        this.log.info('media.skipped_size', {
          messageId: msg.id,
          chatId: msg.chatId,
          kind: msg.kind,
          mimeType: preSpec?.mimeType ?? msg.mediaMime,
          bytes: err.receivedBytes,
          maxBytes: err.maxBytes,
        });
        return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'too_large', maxMb };
      }
      const permanent = isPermanentDownloadError(err);
      const updated = this.store.failMedia(msg.id, permanent);
      this.log.warn('media.extract_failed', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: msg.mediaMime,
        bytes: msg.mediaBytes,
        transient: !permanent,
        reason: 'download_error',
      });
      return { message: updated, status: 'failed', reason: 'download_error', transient: !permanent };
    }

    if (!(await authorized())) {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    if (!payload) {
      const updated = this.store.failMedia(msg.id, true);
      this.log.warn('media.extract_failed', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: msg.mediaMime,
        bytes: msg.mediaBytes,
        transient: false,
        reason: 'invalid_media_ref',
      });
      return { message: updated, status: 'unavailable', reason: 'invalid_media_ref', transient: false };
    }

    const bytes = payload.bytes;
    const spec = resolveMediaSpec(msg.kind, msg.mediaMime ?? payload.mimeType, msg.mediaName);
    if (!spec) {
      this.store.skipMedia(msg.id, bytes.byteLength);
      return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'unsupported_format' };
    }
    if (bytes.byteLength > spec.maxBytes) {
      this.store.skipMedia(msg.id, bytes.byteLength);
      this.log.info('media.skipped_size', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: spec.mimeType,
        bytes: bytes.byteLength,
        maxBytes: spec.maxBytes,
      });
      return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'too_large', maxMb: spec.maxMb };
    }

    // Content-hash deduplication: reuse prior extraction at 0 cost.
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    while (this.byHash.has(sha256)) {
      await this.byHash.get(sha256);
      if (!(await authorized())) {
        this.store.releaseMedia(msg.id, 'none');
        return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
      }
    }
    const cached = this.store.findMediaExtractByHash(sha256);
    if (cached) {
      this.store.completeMediaExtract(msg.id, cached.extract, cached.model, sha256, bytes.byteLength);
      this.log.info('media.reused_hash', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: spec.mimeType,
        bytes: bytes.byteLength,
        latencyMs: this.clock.now() - startedAt,
      });
      return { message: this.store.getMessage(msg.id), status: 'done', reused: true };
    }

    const pending = this.extractPayload(msg, bytes, spec, sha256, work, authorized, startedAt);
    this.byHash.set(sha256, pending);
    try {
      return await pending;
    } finally {
      this.byHash.delete(sha256);
    }
  }

  private async extractPayload(
    msg: StoredMessage,
    bytes: Uint8Array,
    spec: NonNullable<ReturnType<typeof resolveMediaSpec>>,
    sha256: string,
    work: PaidWork,
    authorized: () => Promise<boolean>,
    startedAt: number,
  ): Promise<ExtractAttemptResult> {
    const kind = msg.kind as 'image' | 'document';

    if (spec.delivery === 'text') {
      const decoded = decodeTextMedia(bytes);
      if (decoded.corrupted) {
        const updated = this.store.failMedia(msg.id, true);
        this.log.warn('media.extract_failed', {
          messageId: msg.id,
          chatId: msg.chatId,
          kind,
          mimeType: spec.mimeType,
          bytes: bytes.byteLength,
          transient: false,
          reason: 'corrupted_text',
        });
        return { message: updated, status: 'failed', reason: 'corrupted_text', transient: false };
      }
      if (!decoded.text) {
        this.store.completeMediaExtract(
          msg.id,
          'Tipo: arquivo de texto\nResumo: arquivo vazio (sem conteúdo legível).',
          'local-empty',
          sha256,
          bytes.byteLength,
        );
        return { message: this.store.getMessage(msg.id), status: 'done' };
      }

      const estInput = 400 + estimateTokens(decoded.text);
      const step = await callPaid(
        this.budget,
        this.clock,
        authorized,
        work,
        {
          task: 'extract_media',
          model: GEMINI_MEDIA_MODEL,
          passive: false,
          estimate: { inputTokens: estInput, outputTokens: EXTRACT_MAX_OUTPUT_TOKENS },
          ref: `media:${msg.id}`,
        },
        () =>
          this.llm.extractMedia({
            kind,
            mimeType: spec.mimeType,
            textContent: decoded.text,
            textTruncated: decoded.truncated,
            textStats: {
              keptLines: decoded.keptLines,
              totalLines: decoded.totalLines,
              keptChars: decoded.keptChars,
              totalChars: decoded.totalChars,
            },
            model: GEMINI_MEDIA_MODEL,
            maxOutputTokens: EXTRACT_MAX_OUTPUT_TOKENS,
          }),
      );
      return this.finishPaidExtract(msg, spec.mimeType, bytes.byteLength, sha256, startedAt, step);
    }

    const estInput =
      kind === 'image'
        ? 1400
        : Math.max(1500, Math.min(30_000, Math.ceil(bytes.byteLength / 300)));
    const step = await callPaid(
      this.budget,
      this.clock,
      authorized,
      work,
      {
        task: 'extract_media',
        model: GEMINI_MEDIA_MODEL,
        passive: false,
        estimate: { inputTokens: estInput, outputTokens: EXTRACT_MAX_OUTPUT_TOKENS },
        ref: `media:${msg.id}`,
      },
      () =>
        this.llm.extractMedia({
          kind,
          mimeType: spec.mimeType,
          data: bytes,
          model: GEMINI_MEDIA_MODEL,
          maxOutputTokens: EXTRACT_MAX_OUTPUT_TOKENS,
        }),
    );
    return this.finishPaidExtract(msg, spec.mimeType, bytes.byteLength, sha256, startedAt, step);
  }

  private finishPaidExtract(
    msg: StoredMessage,
    mimeType: string,
    byteLength: number,
    sha256: string,
    startedAt: number,
    step: Awaited<ReturnType<typeof callPaid<{ extract: string; usage: { inputTokens: number; outputTokens: number; thoughtsTokens?: number }; truncated?: boolean }>>>,
  ): ExtractAttemptResult {
    if (step.ok) {
      this.store.completeMediaExtract(msg.id, step.output.extract, GEMINI_MEDIA_MODEL, sha256, byteLength);
      this.log.info('media.extracted', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType,
        bytes: byteLength,
        latencyMs: this.clock.now() - startedAt,
        truncated: step.output.truncated === true,
        ...step.output.usage,
        costMicros: step.costMicros,
        extract: step.output.extract,
      });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }

    if (step.kind === 'unauthorized') {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }
    if (step.kind === 'budget_denied') {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'deferred_budget', budgetReason: step.reason };
    }
    if (step.kind === 'config_error') {
      this.store.releaseMedia(msg.id, 'none');
      this.log.error('media.budget_config_error', { messageId: msg.id, reason: step.reason });
      return { message: this.store.getMessage(msg.id), status: 'failed', reason: step.reason, transient: true };
    }

    // LLM error: preserve media_ref on retryable transient errors; clear on permanent 4xx/corrupted rejections.
    const permanent = !step.retryable;
    const updated = this.store.failMedia(msg.id, permanent);
    this.log.warn('media.extract_failed', {
      messageId: msg.id,
      chatId: msg.chatId,
      kind: msg.kind,
      mimeType,
      bytes: byteLength,
      transient: !permanent,
      possiblyBilled: step.possiblyBilled,
      reason: 'llm_error',
    });
    return { message: updated, status: 'failed', reason: 'llm_error', transient: !permanent };
  }
}
