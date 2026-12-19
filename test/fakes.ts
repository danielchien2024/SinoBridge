import { loadConfig, type Config } from '../src/config.ts';
import { createLogger } from '../src/ops/logger.ts';
import {
  MediaTooLargeError,
  type Clock,
  type ConsolidateInput,
  type ExtractMediaInput,
  type ExtractMediaOutput,
  type MemoryNote,
  type ExpandQueryInput,
  type ExpandQueryOutput,
  type GroupInfo,
  type LlmPort,
  type Logger,
  type RespondInput,
  type RespondOutput,
  type SelectMediaInput,
  type SelectMediaOutput,
  type TranscribeInput,
  type TranscribeOutput,
  type WhatsAppPort,
} from '../src/app/ports.ts';
import type { BotIdentity } from '../src/domain/interaction.ts';
import type { PersonRef } from '../src/domain/types.ts';

export class FakeClock implements Clock {
  private current: number;
  constructor(initialIso = '2026-12-09T15:00:00Z') {
    this.current = Date.parse(initialIso);
  }
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
  set(isoOrMs: string | number): void {
    this.current = typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : isoOrMs;
  }
}

export class FakeLogSink {
  readonly lines: string[] = [];
  readonly logger: Logger;
  constructor(opts: { logMessageContent?: boolean; clock?: Clock } = {}) {
    this.logger = createLogger({
      level: 'debug',
      logMessageContent: opts.logMessageContent ?? false,
      clock: opts.clock,
      write: (line) => this.lines.push(line),
    });
  }
  entries(): Array<Record<string, unknown>> {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

export class FakeWhatsApp implements WhatsAppPort {
  bot: BotIdentity = {
    ids: new Set(['5511900000000@s.whatsapp.net', '999000111@lid']),
    name: 'SinoBridge',
  };
  readonly groups = new Map<string, PersonRef[] | null>();
  readonly groupNames = new Map<string, string>();
  readonly metadataErrorChats = new Set<string>();
  readonly audios = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  readonly downloadErrorRefs = new Set<string>();
  readonly mediaFiles = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  readonly mediaDownloadErrors = new Map<string, Error>();
  readonly leftGroups: string[] = [];
  readonly sent: Array<{ chatId: string; text: string; replyToWaId?: string; waId: string }> = [];
  readonly rejectedCalls: Array<{ callId: string; fromJid: string }> = [];
  rejectCallResult: boolean | 'throw' = true;
  connected = true;
  sendError: Error | null = null;
  downloadCalls = 0;
  mediaDownloadCalls = 0;
  private seq = 1;

  getBotIdentity(): BotIdentity {
    return this.bot;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async getGroupMetadata(chatId: string): Promise<GroupInfo | null> {
    if (this.metadataErrorChats.has(chatId)) throw new Error('metadata_fetch_failed');
    const participants = this.groups.get(chatId);
    if (!participants) return null;
    const name = this.groupNames.get(chatId);
    return { ...(name ? { name } : {}), participants };
  }

  async leaveGroup(chatId: string): Promise<void> {
    this.leftGroups.push(chatId);
  }

  async downloadAudio(mediaRef: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    this.downloadCalls++;
    if (this.downloadErrorRefs.has(mediaRef)) throw new Error('download_network_error');
    return this.audios.get(mediaRef) ?? null;
  }

  async downloadMedia(mediaRef: string, opts?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    this.mediaDownloadCalls++;
    const err = this.mediaDownloadErrors.get(mediaRef);
    if (err) throw err;
    const file = this.mediaFiles.get(mediaRef);
    if (!file) return null;
    if (opts?.maxBytes !== undefined && file.bytes.byteLength > opts.maxBytes) {
      throw new MediaTooLargeError(opts.maxBytes, file.bytes.byteLength);
    }
    return file;
  }

  async sendMessage(chatId: string, text: string, opts?: { replyToWaId?: string }): Promise<{ waId: string }> {
    if (this.sendError) throw this.sendError;
    const waId = `bot_msg_${this.seq++}`;
    this.sent.push({ chatId, text, replyToWaId: opts?.replyToWaId, waId });
    return { waId };
  }

  async rejectCall(callId: string, fromJid: string): Promise<boolean> {
    if (this.rejectCallResult === 'throw') throw new Error('reject_unsupported');
    if (this.rejectCallResult) this.rejectedCalls.push({ callId, fromJid });
    return this.rejectCallResult;
  }
}

export class FakeLlm implements LlmPort {
  readonly transcribeCalls: TranscribeInput[] = [];
  readonly consolidateCalls: ConsolidateInput[] = [];
  onConsolidate: (input: ConsolidateInput) => Promise<{ notes: MemoryNote[] | null; usage: { inputTokens: number; outputTokens: number } }> =
    async () => ({ notes: null, usage: { inputTokens: 100, outputTokens: 20 } });
  consolidate(input: ConsolidateInput) {
    this.consolidateCalls.push(input);
    return this.onConsolidate(input);
  }
  readonly expandCalls: ExpandQueryInput[] = [];
  readonly extractMediaCalls: ExtractMediaInput[] = [];
  readonly selectMediaCalls: SelectMediaInput[] = [];
  readonly respondCalls: RespondInput[] = [];

  onTranscribe: (input: TranscribeInput) => Promise<TranscribeOutput> = async () => ({
    text: 'Transcrição simulada',
    lang: 'pt',
    usage: { inputTokens: 400, audioInputTokens: 320, outputTokens: 40 },
  });

  onExtractMedia: (input: ExtractMediaInput) => Promise<ExtractMediaOutput> = async (input) => ({
    extract: `Tipo: ${input.kind}\nResumo: Extração simulada (${input.mimeType}).`,
    usage: { inputTokens: 800, outputTokens: 120 },
  });

  onSelectMedia: (input: SelectMediaInput) => Promise<SelectMediaOutput> = async () => ({
    selectedIds: [],
    usage: { inputTokens: 200, outputTokens: 20 },
  });

  onExpand: (input: ExpandQueryInput) => Promise<ExpandQueryOutput> = async () => ({
    terms: [],
    usage: { inputTokens: 100, outputTokens: 20 },
  });

  onRespond: (input: RespondInput) => Promise<RespondOutput> = async (input) => ({
    text: input.responseLang === 'zh' ? `模拟回复(${input.intent})` : `Resposta simulada (${input.intent})`,
    usage: { inputTokens: 500, outputTokens: 80 },
    ...(input.checkMemory ? { shouldConsolidate: true } : {}),
  });

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    this.transcribeCalls.push(input);
    return this.onTranscribe(input);
  }

  async extractMedia(input: ExtractMediaInput): Promise<ExtractMediaOutput> {
    this.extractMediaCalls.push(input);
    return this.onExtractMedia(input);
  }

  async selectMedia(input: SelectMediaInput): Promise<SelectMediaOutput> {
    this.selectMediaCalls.push(input);
    return this.onSelectMedia(input);
  }

  async expandQuery(input: ExpandQueryInput): Promise<ExpandQueryOutput> {
    this.expandCalls.push(input);
    return this.onExpand(input);
  }

  async respond(input: RespondInput): Promise<RespondOutput> {
    this.respondCalls.push(input);
    return this.onRespond(input);
  }
}

export function makeTestConfig(envOverrides: Record<string, string | undefined> = {}): Config {
  return loadConfig(
    {
      NODE_ENV: 'test',
      BOT_NAME: 'SinoBridge',
      AUTHORIZED_NUMBERS: '5511999991111,5511999992222',
      FORWARD_BATCH_WINDOW_MS: '0',
      ...envOverrides,
    },
    'linux',
    '/tmp',
  );
}
