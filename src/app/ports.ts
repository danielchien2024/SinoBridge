import type { TokenUsage } from '../budget/pricing.ts';
import type { BotIdentity } from '../domain/interaction.ts';
import type { ChatType, DetectedLang, Intent, Lang, PersonRef, StoredMessage } from '../domain/types.ts';

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface Logger {
  debug(event: string, data?: Record<string, unknown>): void;
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

export interface GroupInfo {
  name?: string;
  participants: PersonRef[];
}

export interface WhatsAppPort {
  getBotIdentity(): BotIdentity;
  isConnected(): boolean;
  /** Returns current group subject and participants, or null when metadata is temporarily unavailable. */
  getGroupMetadata(chatId: string): Promise<GroupInfo | null>;
  leaveGroup(chatId: string): Promise<void>;
  /** Downloads an audio payload into memory (never requires persistent media files on disk). */
  downloadAudio(mediaRef: string): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
  /** Downloads an image or document payload into memory on demand (never persisted on disk), aborting if `maxBytes` is exceeded. */
  downloadMedia(mediaRef: string, opts?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
  sendMessage(chatId: string, text: string, opts?: { replyToWaId?: string }): Promise<{ waId: string; suppressed?: boolean }>;
  /** Attempts to reject an incoming call; returns false if unsupported or impossible. */
  rejectCall(callId: string, fromJid: string): Promise<boolean>;
}

export interface TranscribeInput {
  audio: Uint8Array;
  mimeType: string;
  model: string;
  maxOutputTokens: number;
}

export interface TranscribeOutput {
  text: string;
  lang: DetectedLang;
  usage: TokenUsage;
}

export interface ExtractMediaInput {
  kind: 'image' | 'document';
  mimeType: string;
  /** Raw bytes for native `inlineData` formats (images, .pdf, .xlsx, .docx). */
  data?: Uint8Array;
  /** Decoded UTF-8 text for .csv/.txt files (mutually exclusive with `data`). */
  textContent?: string;
  textTruncated?: boolean;
  textStats?: { keptLines: number; totalLines: number; keptChars: number; totalChars: number };
  model: string;
  maxOutputTokens: number;
}

export interface ExtractMediaOutput {
  extract: string;
  usage: TokenUsage;
  truncated?: boolean;
}

export interface MediaSelectionCandidate {
  id: number;
  date: string;
  chatName?: string;
  sender: string;
  kind: 'image' | 'document';
  fileName: string | null;
  mimeType: string | null;
  bytes: number | null;
  caption: string | null;
}

export interface SelectMediaInput {
  query: string;
  recentContext: readonly string[];
  candidates: readonly MediaSelectionCandidate[];
  maxSelect: number;
  model: string;
  maxOutputTokens: number;
}

export interface SelectMediaOutput {
  selectedIds: number[];
  usage: TokenUsage;
}

export interface ExpandQueryInput {
  text: string;
  lang: Lang;
  model: string;
  maxOutputTokens: number;
}

export interface ExpandQueryOutput {
  terms: string[];
  usage: TokenUsage;
}

export interface MemoryNote {
  text: string;
  sources: number[];
}

export interface ConsolidateInput {
  scope: 'private' | 'group';
  notes: MemoryNote[];
  messages: readonly StoredMessage[];
  model: string;
  maxOutputTokens: number;
}

export interface RespondInput {
  memory?: readonly string[];
  groupNames?: Readonly<Record<string, string>>;
  chatId: string;
  chatType: ChatType;
  chatName: string | null;
  intent: Intent;
  instruction: string;
  responseLang: Lang;
  requesterName: string | null;
  targets: readonly StoredMessage[];
  /** Fallback text from WhatsApp's quoted payload when the quoted message is not in local memory. */
  quotedFallbackText: string | null;
  /** True when the requested target message/audio could not be recovered locally. */
  targetUnavailable: boolean;
  context: readonly StoredMessage[];
  /** When true, asks the model to return structured `{ shouldConsolidate, reply }`. */
  checkMemory?: boolean;
  model: string;
  maxOutputTokens: number;
}

export interface RespondOutput {
  text: string;
  usage: TokenUsage;
  truncated?: boolean;
  shouldConsolidate?: boolean;
}

/** Thrown when a streamed media download exceeds its format byte cap and is aborted early. */
export class MediaTooLargeError extends Error {
  readonly maxBytes: number;
  readonly receivedBytes: number;

  constructor(maxBytes: number, receivedBytes: number) {
    super(`Media download exceeded max size (${receivedBytes} > ${maxBytes} bytes)`);
    this.name = 'MediaTooLargeError';
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * Typed LLM error carrying retry and billing semantics:
 * - `retryable`: true for transient 429/5xx/network errors.
 * - `possiblyBilled`: false when the failure happened before/at admission (e.g. 400/401/429),
 *   true for ambiguous timeouts where the provider may have processed tokens.
 */
export class LlmError extends Error {
  readonly retryable: boolean;
  readonly possiblyBilled: boolean;

  constructor(message: string, opts: { retryable?: boolean; possiblyBilled?: boolean; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'LlmError';
    this.retryable = opts.retryable ?? false;
    this.possiblyBilled = opts.possiblyBilled ?? true;
  }
}

/** AI provider port: decouples the core from @google/genai. */
export interface LlmPort {
  consolidate(input: ConsolidateInput): Promise<{ notes: MemoryNote[] | null; usage: TokenUsage }>;
  transcribe(input: TranscribeInput): Promise<TranscribeOutput>;
  extractMedia(input: ExtractMediaInput): Promise<ExtractMediaOutput>;
  selectMedia(input: SelectMediaInput): Promise<SelectMediaOutput>;
  expandQuery(input: ExpandQueryInput): Promise<ExpandQueryOutput>;
  respond(input: RespondInput): Promise<RespondOutput>;
}
