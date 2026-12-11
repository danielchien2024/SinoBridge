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

/** Transport port: completely decouples the core from Baileys / Whatsmeow / WAHA. */
export interface WhatsAppPort {
  getBotIdentity(): BotIdentity;
  /** Returns false while the transport is disconnected/stopped; omitted implementations default to connected. */
  isConnected?(): boolean;
  /** Returns current group participants, or null when metadata is temporarily unavailable. */
  getGroupParticipants(chatId: string): Promise<PersonRef[] | null>;
  leaveGroup(chatId: string): Promise<void>;
  /** Downloads an audio payload into memory (never requires persistent media files on disk). */
  downloadAudio(mediaRef: string): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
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
  usageEstimated?: boolean;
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
  usageEstimated?: boolean;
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
  icePrivate?: boolean;
  chatId: string;
  chatType: ChatType;
  chatName: string | null;
  intent: Intent;
  instruction: string;
  responseLang: Lang;
  requesterName: string | null;
  target: StoredMessage | null;
  /** Multiple target messages when a forwarded burst is batched into a single interpretation. */
  targets?: readonly StoredMessage[];
  /** Fallback text from WhatsApp's quoted payload when the quoted message is not in local memory. */
  quotedFallbackText: string | null;
  /** True when the requested target message/audio could not be recovered locally. */
  targetUnavailable: boolean;
  context: readonly StoredMessage[];
  model: string;
  maxOutputTokens: number;
}

export interface RespondOutput {
  text: string;
  usage: TokenUsage;
  truncated?: boolean;
  usageEstimated?: boolean;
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

/** AI provider port: decouples the core from @google/genai (implemented in Phase 2). */
export interface LlmPort {
  consolidate(input: ConsolidateInput): Promise<{ notes: MemoryNote[] | null; usage: TokenUsage }>;
  transcribe(input: TranscribeInput): Promise<TranscribeOutput>;
  expandQuery(input: ExpandQueryInput): Promise<ExpandQueryOutput>;
  respond(input: RespondInput): Promise<RespondOutput>;
}
