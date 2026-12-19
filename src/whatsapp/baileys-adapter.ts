// Portions adapted from WispBot (https://github.com/najibelmokhtari/wispbot)
// Copyright (c) 2026 Najib El Mokhtari — MIT License (see THIRD_PARTY_NOTICES.md)

import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  type BaileysEventMap,
  type GroupMetadata,
  type UserFacingSocketConfig,
  type WAMessage,
  type WAMessageKey,
} from 'baileys';
import qrcode from 'qrcode-terminal';
import type { ParticipantChange } from '../app/auth-service.ts';
import type { Clock, GroupInfo, Logger, WhatsAppPort } from '../app/ports.ts';
import { MediaTooLargeError, systemClock } from '../app/ports.ts';
import type { Config } from '../config.ts';
import { isGroupJid, normalizeJid, phoneFromJid } from '../domain/identity.ts';
import type { BotIdentity } from '../domain/interaction.ts';
import type { InboundCall, InboundMessage, PersonRef } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { createSqliteAuthState, type SqliteAuthHandle } from './auth-store.ts';
import {
  buildPersonRef,
  deserializeMediaRef,
  extractIdentityRefFromLidMapping,
  extractIdentityRefsFromContacts,
  extractIdentityRefsFromKey,
  normalizeCall,
  normalizeGroupParticipants,
  normalizeMessage,
} from './normalize.ts';

export type ConnectionPhase = 'idle' | 'connecting' | 'qr' | 'open' | 'reconnecting' | 'logged_out' | 'stopped';

export interface BaileysEngineHooks {
  onMessage(msg: InboundMessage): Promise<unknown>;
  onCall(call: InboundCall): Promise<unknown>;
  onParticipantsChanged(chatId: string, change?: ParticipantChange): Promise<unknown>;
  onDisconnect?(): void;
  onReconnect(): Promise<unknown>;
  registerIdentities(refs: readonly PersonRef[]): void;
  processPendingLeaves(): Promise<unknown>;
  drainTranscriptions(): Promise<unknown>;
}

/** Minimal socket contract needed by the adapter (enables 100% offline unit tests). */
export interface BaileysSocketLike {
  user?: { id?: string; lid?: string; name?: string };
  signalRepository?: {
    lidMapping?: {
      getPNsForLIDs(lids: string[]): Promise<Array<{ lid: string; pn: string }> | null>;
    };
  };
  ev: {
    on<K extends keyof BaileysEventMap>(event: K, listener: (arg: BaileysEventMap[K]) => void): void;
    removeAllListeners(): void;
  };
  end(error: Error | undefined): void;
  sendMessage(jid: string, content: { text: string }, options?: { quoted?: WAMessage }): Promise<WAMessage | undefined>;
  groupMetadata(jid: string): Promise<GroupMetadata>;
  groupLeave(jid: string): Promise<void>;
  rejectCall(callId: string, callFrom: string): Promise<void>;
  requestPairingCode(phoneNumber: string): Promise<string>;
  updateMediaMessage(msg: WAMessage): Promise<WAMessage>;
}

export type MediaDownloadResult = Buffer | Uint8Array | AsyncIterable<Uint8Array>;
export type MediaDownloader = (
  msg: WAMessage,
  sock: BaileysSocketLike,
  opts?: { signal?: AbortSignal },
) => Promise<MediaDownloadResult>;

export interface BaileysAdapterOptions {
  config: Config;
  store: Store;
  log: Logger;
  clock?: Clock;
  /** Optional override for auth handle (e.g. in-memory SQLite in tests). */
  authHandle?: SqliteAuthHandle;
  /** Optional override for socket creation (unit tests). */
  socketFactory?: (cfg: UserFacingSocketConfig) => BaileysSocketLike;
  /** Optional override for WA Web version fetch (unit tests). */
  fetchVersion?: () => Promise<[number, number, number] | undefined>;
  /** Optional override for media download (unit tests). */
  mediaDownloader?: MediaDownloader;
  /** Optional handler called when a QR code is emitted for terminal pairing. */
  onQr?: (qr: string) => void;
  /** Optional handler called when an 8-digit pairing code is generated. */
  onPairingCode?: (code: string) => void;
}

const RECONNECT_MAX_DELAY_MS = 60_000;
const MAINTENANCE_INTERVAL_MS = 60_000;
const MAX_RECENT_MESSAGES = 100;
const MAX_RECENT_WA_IDS = 200;

const noop = () => {};
const SILENT_LOGGER: NonNullable<UserFacingSocketConfig['logger']> = {
  level: 'silent',
  child: () => SILENT_LOGGER,
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
};

async function readBoundedMedia(
  source: MediaDownloadResult,
  maxBytes: number | undefined,
  controller: AbortController,
): Promise<Buffer> {
  if (source instanceof Uint8Array) {
    if (maxBytes !== undefined && source.byteLength > maxBytes) {
      throw new MediaTooLargeError(maxBytes, source.byteLength);
    }
    return Buffer.isBuffer(source) ? source : Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = source as { destroy?: (err?: Error) => void; on?: (ev: string, fn: () => void) => void };
  try {
    for await (const rawChunk of source) {
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk);
      total += chunk.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        chunks.length = 0;
        stream.on?.('error', noop);
        controller.abort();
        stream.destroy?.();
        throw new MediaTooLargeError(maxBytes, total);
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (!(err instanceof MediaTooLargeError)) {
      chunks.length = 0;
      stream.on?.('error', noop);
      controller.abort();
      stream.destroy?.();
    }
    throw err;
  }

  if (chunks.length === 1) {
    const only = chunks[0]!;
    return Buffer.isBuffer(only) ? only : Buffer.from(only.buffer, only.byteOffset, only.byteLength);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Baileys v7 adapter implementing `WhatsAppPort`.
 * - Persists auth & Signal keys in an isolated `node:sqlite` DB (`wa-session.db`).
 * - Supports Shadow Mode (`WA_SHADOW_MODE=true`), suppressing all outgoing sends while
 *   validating connection stability, presence authorization, call rejection, and audio ingestion.
 * - Never auto-updates dependencies and never invokes `child_process`.
 */
export class BaileysAdapter implements WhatsAppPort {
  private readonly config: Config;
  private readonly store: Store;
  private readonly log: Logger;
  private readonly clock: Clock;
  private readonly socketFactory: (cfg: UserFacingSocketConfig) => BaileysSocketLike;
  private readonly fetchVersion: () => Promise<[number, number, number] | undefined>;
  private readonly mediaDownloader: MediaDownloader;
  private readonly onQr: (qr: string) => void;
  private readonly onPairingCode: (code: string) => void;

  private auth: SqliteAuthHandle | null;
  private readonly ownsAuth: boolean;
  private hooks: BaileysEngineHooks | null = null;
  private sock: BaileysSocketLike | null = null;
  private phase: ConnectionPhase = 'idle';
  private botIds = new Set<string>();
  private readonly groupNames = new Map<string, string>();
  private readonly recentMessages = new Map<string, WAMessage>();
  private readonly recentWaIds = new Set<string>();

  private starting = false;
  private stopped = false;
  private acceptingEvents = true;
  private pairingRequested = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private pairingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly inFlightTasks = new Set<Promise<unknown>>();
  private draining = false;
  private connectionOpenedAt = 0;
  private shadowSeq = 1;
  private readonly historyStart: number;

  constructor(opts: BaileysAdapterOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.historyStart = Number(this.store.getKv('history_start_ms'));
    this.log = opts.log;
    this.clock = opts.clock ?? systemClock;
    this.auth = opts.authHandle ?? null;
    this.ownsAuth = !opts.authHandle;
    this.socketFactory = opts.socketFactory ?? ((cfg) => makeWASocket(cfg) as unknown as BaileysSocketLike);
    this.fetchVersion =
      opts.fetchVersion ??
      (async () => {
        try {
          const { version } = await fetchLatestWaWebVersion({});
          return version;
        } catch {
          return undefined;
        }
      });
    this.mediaDownloader =
      opts.mediaDownloader ??
      ((msg, sock, dlOpts) =>
        downloadMediaMessage(
          msg,
          'stream',
          dlOpts?.signal ? { options: { signal: dlOpts.signal } } : {},
          { logger: SILENT_LOGGER, reuploadRequest: (m) => sock.updateMediaMessage(m) },
        ));
    this.onQr =
      opts.onQr ??
      ((qr) => {
        process.stdout.write('\n=== Escaneie o QR Code no WhatsApp da conta dedicada ===\n');
        qrcode.generate(qr, { small: true });
      });
    this.onPairingCode =
      opts.onPairingCode ??
      ((code) => {
        const formatted = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        process.stdout.write(`\n=== Código de pareamento WhatsApp: ${formatted} ===\n`);
      });
  }

  /** Binds engine callbacks before calling `start()`. */
  bindHooks(hooks: BaileysEngineHooks): void {
    this.hooks = hooks;
  }

  getPhase(): ConnectionPhase {
    return this.phase;
  }

  isConnected(): boolean {
    return this.phase === 'open';
  }

  getBotIdentity(): BotIdentity {
    return { ids: this.botIds, name: this.config.botName };
  }

  async getGroupMetadata(chatId: string): Promise<GroupInfo | null> {
    if (!this.sock || this.phase !== 'open') return null;
    try {
      const meta = await this.sock.groupMetadata(chatId);
      const name = meta.subject?.trim() || undefined;
      if (name) this.groupNames.set(normalizeJid(chatId), name);
      const participants = await this.enrichFromLidMapping(normalizeGroupParticipants(meta.participants ?? []));
      return { ...(name ? { name } : {}), participants };
    } catch (err) {
      this.log.warn('wa.group_metadata_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  async leaveGroup(chatId: string): Promise<void> {
    if (!this.sock || this.phase !== 'open') throw new Error('WhatsApp socket is not connected');
    await this.sock.groupLeave(chatId);
    this.groupNames.delete(normalizeJid(chatId));
  }

  async downloadAudio(mediaRef: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    return this.downloadStoredMedia(mediaRef, 'audio/ogg');
  }

  async downloadMedia(mediaRef: string, opts?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    return this.downloadStoredMedia(mediaRef, 'application/octet-stream', opts?.maxBytes);
  }

  private async downloadStoredMedia(
    mediaRef: string,
    fallbackMime: string,
    maxBytes?: number,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    if (!this.sock || this.phase !== 'open') throw new Error('WhatsApp socket is not connected');
    const raw = deserializeMediaRef(mediaRef);
    if (!raw) return null;
    const controller = new AbortController();
    const source = await this.mediaDownloader(raw, this.sock, { signal: controller.signal });
    const buf = await readBoundedMedia(source, maxBytes, controller);
    const inner = normalizeMessageContent(raw.message);
    const rawMime =
      inner?.audioMessage?.mimetype ??
      inner?.imageMessage?.mimetype ??
      inner?.documentMessage?.mimetype ??
      fallbackMime;
    const mimeType = rawMime.split(';')[0]?.trim() || fallbackMime;
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mimeType };
  }

  async sendMessage(chatId: string, text: string, opts?: { replyToWaId?: string }): Promise<{ waId: string; suppressed?: boolean }> {
    if (this.config.wa.shadowMode) {
      const waId = `shadow_${this.clock.now()}_${this.shadowSeq++}`;
      this.log.info('wa.shadow_suppressed_send', {
        chatId,
        replyToWaId: opts?.replyToWaId ?? null,
        chars: text.length,
        reply: text,
      });
      return { waId, suppressed: true };
    }
    if (!this.sock || this.phase !== 'open') throw new Error('WhatsApp socket is not connected');
    const quoted = opts?.replyToWaId ? this.recentMessages.get(`${normalizeJid(chatId)}:${opts.replyToWaId}`) : undefined;
    const sent = await this.sock.sendMessage(chatId, { text }, quoted ? { quoted } : undefined);
    return { waId: sent?.key?.id ?? `sent_${this.clock.now()}` };
  }

  async rejectCall(callId: string, fromJid: string): Promise<boolean> {
    if (!this.sock || this.phase !== 'open') return false;
    try {
      await this.sock.rejectCall(callId, fromJid);
      return true;
    } catch (err) {
      this.log.warn('wa.reject_call_failed', { callId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.acceptingEvents = true;
    if (!this.auth) {
      this.auth = createSqliteAuthState(this.config.wa.sessionDbPath);
    }
    this.startMaintenanceLoop();
    await this.openSocket();
  }

  /**
   * Stops accepting new inbound messages, calls, drains, and reconnects while keeping
   * the socket open so in-flight replies can still be sent during graceful shutdown.
   */
  stopReceiving(): void {
    this.acceptingEvents = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.pairingTimer) {
      clearTimeout(this.pairingTimer);
      this.pairingTimer = null;
    }
  }

  /** Waits for already-dispatched event handlers to settle (used during graceful shutdown). */
  async waitForInFlight(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopReceiving();
    this.phase = 'stopped';
    this.cleanupSocket();
    this.recentMessages.clear();
    if (this.ownsAuth && this.auth) {
      this.auth.close();
      this.auth = null;
    }
  }

  private cleanupSocket(): void {
    if (!this.sock) return;
    try {
      this.sock.ev.removeAllListeners();
      this.sock.end(undefined);
    } catch {
      // Ignore cleanup errors on already closed socket.
    }
    this.sock = null;
  }

  private async openSocket(): Promise<void> {
    if (this.stopped || !this.acceptingEvents || this.starting || !this.auth) return;
    this.starting = true;
    this.phase = 'connecting';

    try {
      this.cleanupSocket();
      const version = await this.fetchVersion();
      if (this.stopped || !this.acceptingEvents || !this.auth) return;
      const cacheableKeys = makeCacheableSignalKeyStore(this.auth.state.keys, SILENT_LOGGER);

      const sock = this.socketFactory({
        auth: { creds: this.auth.state.creds, keys: cacheableKeys },
        ...(version ? { version } : {}),
        logger: SILENT_LOGGER,
        browser: [this.config.botName, 'Chrome', '130.0.0'],
        markOnlineOnConnect: this.config.wa.markOnline,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        getMessage: async (key: WAMessageKey) => {
          if (!key.remoteJid || !key.id) return undefined;
          const stored = this.store.getMessageByWaId(normalizeJid(key.remoteJid), key.id);
          return stored?.text ? { conversation: stored.text } : undefined;
        },
      });

      this.sock = sock;
      this.attachEvents(sock);

      // Pairing-code flow for headless setup (when WA_PAIRING_NUMBER is configured and unregistered).
      if (this.config.wa.pairingNumber && !this.auth.state.creds.me?.id && !this.auth.state.creds.registered && !this.pairingRequested) {
        this.pairingRequested = true;
        this.pairingTimer = setTimeout(() => {
          this.pairingTimer = null;
          if (this.stopped || !this.acceptingEvents || this.sock !== sock || this.phase === 'open') return;
          this.trackTask(
            sock
              .requestPairingCode(this.config.wa.pairingNumber!)
              .then((code) => {
                this.log.info('wa.pairing_code_ready', { length: code.length });
                this.onPairingCode(code);
              })
              .catch((err) => {
                this.pairingRequested = false;
                this.log.warn('wa.pairing_code_failed', { error: err instanceof Error ? err.message : String(err) });
              }),
          );
        }, 2500);
        this.pairingTimer.unref?.();
      }
    } catch (err) {
      this.log.error('wa.open_socket_failed', { error: err instanceof Error ? err.message : String(err) });
      this.scheduleReconnect();
    } finally {
      this.starting = false;
    }
  }

  private attachEvents(sock: BaileysSocketLike): void {
    sock.ev.on('creds.update', () => {
      this.updateBotIdentity(sock);
      if (this.auth) {
        this.trackTask(
          this.auth.saveCreds().catch((err) => {
            this.log.error('wa.save_creds_failed', { error: err instanceof Error ? err.message : String(err) });
          }),
        );
      }
    });

    sock.ev.on('connection.update', (update) => {
      this.trackTask(
        this.handleConnectionUpdate(sock, update).catch((err) => {
          this.log.error('wa.connection_update_failed', { error: err instanceof Error ? err.message : String(err) });
        }),
      );
    });

    sock.ev.on('lid-mapping.update', (mapping) => {
      const ref = extractIdentityRefFromLidMapping(mapping);
      if (ref) this.hooks?.registerIdentities([ref]);
    });

    const onContacts = (contacts: BaileysEventMap['contacts.upsert'] | BaileysEventMap['contacts.update']) => {
      const refs = extractIdentityRefsFromContacts(contacts);
      if (refs.length > 0) this.hooks?.registerIdentities(refs);
    };
    sock.ev.on('contacts.upsert', onContacts);
    sock.ev.on('contacts.update', onContacts);

    sock.ev.on('messaging-history.set', ({ contacts, lidPnMappings }) => {
      const refs = extractIdentityRefsFromContacts(contacts ?? []);
      for (const m of lidPnMappings ?? []) {
        const r = extractIdentityRefFromLidMapping(m);
        if (r) refs.push(r);
      }
      if (refs.length > 0) {
        this.hooks?.registerIdentities(refs);
        this.log.debug('wa.history_identities_learned', { count: refs.length });
      }
    });

    sock.ev.on('groups.upsert', (groups) => {
      for (const g of groups) {
        const chatId = normalizeJid(g.id);
        if (g.subject) this.groupNames.set(chatId, g.subject);
        const participants = normalizeGroupParticipants(g.participants ?? []);
        if (participants.length > 0) this.hooks?.registerIdentities(participants);
      }
    });

    sock.ev.on('groups.update', (updates) => {
      for (const g of updates) {
        if (g.id && g.subject) this.groupNames.set(normalizeJid(g.id), g.subject);
      }
    });

    sock.ev.on('group-participants.update', (ev) => {
      const chatId = normalizeJid(ev.id);
      const changedRefs = normalizeGroupParticipants(ev.participants ?? []);
      if (changedRefs.length > 0) this.hooks?.registerIdentities(changedRefs);
      this.log.info('wa.group_participants_changed', { chatId, action: ev.action, count: changedRefs.length });
      // Admin role changes (promote/demote) do not change membership and must not trigger redundant metadata races.
      if (ev.action === 'promote' || ev.action === 'demote') return;
      const action = ev.action;
      if (this.hooks) {
        const hooks = this.hooks;
        const needsEnrich = changedRefs.some((r) => !r.phone && r.lid);
        const task = needsEnrich
          ? this.enrichFromLidMapping(changedRefs).then((enriched) => {
              if (enriched.length > 0) hooks.registerIdentities(enriched);
              return hooks.onParticipantsChanged(chatId, { action, participants: enriched });
            })
          : hooks.onParticipantsChanged(chatId, { action, participants: changedRefs });
        this.trackTask(
          task
            .then((status) => {
              if (action === 'add' && status === 'active') this.triggerDrain();
            })
            .catch((err) => {
              this.log.error('wa.participants_eval_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
            }),
        );
      }
    });

    sock.ev.on('call', (events) => {
      if (this.stopped || !this.acceptingEvents || !this.hooks) return;
      for (const ev of events) {
        const call = normalizeCall(ev);
        if (!call) continue;
        this.trackTask(
          this.hooks.onCall(call).catch((err) => {
            this.log.warn('wa.call_handler_error', { callId: call.callId, error: err instanceof Error ? err.message : String(err) });
          }),
        );
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (this.stopped || !this.acceptingEvents) return;
      if (type !== 'notify' && type !== 'append') return;
      this.trackTask(
        this.handleMessagesUpsert(messages, type).catch((err) => {
          this.log.error('wa.messages_upsert_failed', { error: err instanceof Error ? err.message : String(err) });
        }),
      );
    });
  }

  private async handleConnectionUpdate(sock: BaileysSocketLike, update: BaileysEventMap['connection.update']): Promise<void> {
    if (this.sock !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && !this.config.wa.pairingNumber) {
      this.phase = 'qr';
      this.log.info('wa.qr_ready');
      this.onQr(qr);
    }

    if (connection === 'connecting') {
      this.phase = 'connecting';
      this.log.info('wa.connecting');
    }

    if (connection === 'open') {
      this.phase = 'open';
      this.reconnectAttempts = 0;
      this.pairingRequested = false;
      this.connectionOpenedAt = this.clock.now();
      this.updateBotIdentity(sock);
      this.log.info('wa.connected', { shadowMode: this.config.wa.shadowMode, botIds: [...this.botIds] });
      try {
        await this.hooks?.onReconnect();
      } catch (err) {
        this.log.error('wa.on_reconnect_failed', { error: err instanceof Error ? err.message : String(err) });
      }
      if (this.sock === sock && this.phase === 'open' && !this.stopped && this.acceptingEvents) {
        this.triggerDrain();
      }
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error instanceof Error ? lastDisconnect.error.message : '';
      this.log.warn('wa.disconnected', { statusCode: statusCode ?? null, reason: reasonMsg });

      if (this.stopped || !this.acceptingEvents) {
        this.phase = 'stopped';
        this.hooks?.onDisconnect?.();
        return;
      }

      if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
        this.phase = 'logged_out';
        this.hooks?.onDisconnect?.();
        this.log.error('wa.session_invalid', {
          statusCode,
          hint: 'Session logged out or forbidden. Run with --reset-session to re-pair the dedicated WhatsApp account.',
        });
        return;
      }

      this.phase = 'reconnecting';
      this.hooks?.onDisconnect?.();
      if (statusCode === DisconnectReason.restartRequired) {
        this.reconnectAttempts = 0;
        this.scheduleReconnect(1000);
        return;
      }

      this.scheduleReconnect();
    }
  }

  private updateBotIdentity(sock: BaileysSocketLike): void {
    const ids = new Set<string>();
    const rawId = sock.user?.id ? normalizeJid(sock.user.id) : null;
    const rawLid = sock.user?.lid ? normalizeJid(sock.user.lid) : null;
    if (rawId) ids.add(rawId);
    if (rawLid) ids.add(rawLid);
    this.botIds = ids;

    if (rawId && rawLid) {
      const ref = buildPersonRef(rawLid, rawId);
      this.hooks?.registerIdentities([ref]);
    }
  }

  private async handleMessagesUpsert(messages: readonly WAMessage[], type: 'notify' | 'append'): Promise<void> {
    let sawAudio = false;
    const now = this.clock.now();

    for (const raw of messages) {
      if (this.stopped || !this.acceptingEvents) break;
      try {
        if (!raw.key?.remoteJid || !raw.key?.id) continue;
        const chatId = normalizeJid(raw.key.remoteJid);
        const dedupKey = `${chatId}:${raw.key.id}`;
        if (this.recentWaIds.has(dedupKey)) continue;
        const msg = normalizeMessage(raw, {
          chatName: isGroupJid(chatId) ? this.groupNames.get(chatId) : undefined,
          offline: type === 'append',
          nowMs: this.historyStart ? 0 : now,
        });
        if (!msg || msg.timestamp < this.historyStart) continue;
        this.rememberWaId(dedupKey);
        const idRefs = extractIdentityRefsFromKey(raw.key);
        if (idRefs.length > 0) this.hooks?.registerIdentities(idRefs);

        if (msg.chatType === 'direct' && !msg.sender.phone && msg.sender.lid) {
          const [enriched] = await this.enrichFromLidMapping([msg.sender]);
          if (enriched?.phone) {
            msg.sender = enriched;
            this.hooks?.registerIdentities([enriched]);
          }
        }

        if (this.stopped || !this.acceptingEvents) break;

        const normalized: InboundMessage =
          !msg.offline && this.connectionOpenedAt > 0 && msg.timestamp < this.connectionOpenedAt - 5000
            ? { ...msg, offline: true }
            : msg;

        // Replays can carry an old quote inline even after the original was purged.
        if (this.historyStart && normalized.offline && normalized.quoted) delete normalized.quoted.text;
        if (!this.config.wa.shadowMode && !normalized.offline) this.rememberMessage(dedupKey, raw);

        await this.hooks?.onMessage(normalized);
        if (normalized.kind === 'audio') sawAudio = true;
      } catch (err) {
        this.log.error('wa.message_error', { error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (sawAudio && this.acceptingEvents) this.triggerDrain();
  }

  private scheduleReconnect(fixedDelayMs?: number): void {
    if (this.stopped || !this.acceptingEvents || this.reconnectTimer) return;
    this.reconnectAttempts++;
    const base = fixedDelayMs ?? Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), RECONNECT_MAX_DELAY_MS);
    const delay = fixedDelayMs !== undefined ? fixedDelayMs : base + Math.floor(Math.random() * 500);
    this.log.info('wa.reconnect_scheduled', { attempt: this.reconnectAttempts, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket();
    }, delay);
  }

  private startMaintenanceLoop(): void {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => {
      if (this.stopped || !this.acceptingEvents || this.phase !== 'open') return;
      if (this.hooks) {
        this.trackTask(
          this.hooks.processPendingLeaves().catch((err) => {
            this.log.error('wa.pending_leaves_failed', { error: err instanceof Error ? err.message : String(err) });
          }),
        );
      }
      this.triggerDrain();
    }, MAINTENANCE_INTERVAL_MS);
  }

  private triggerDrain(): void {
    if (this.stopped || !this.acceptingEvents || this.phase !== 'open' || this.draining || !this.hooks) return;
    this.draining = true;
    const p = this.hooks
      .drainTranscriptions()
      .catch((err) => {
        this.log.error('wa.drain_transcriptions_failed', { error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.draining = false;
      });
    this.trackTask(p);
  }

  private trackTask(p: Promise<unknown>): void {
    this.inFlightTasks.add(p);
    const done = () => {
      this.inFlightTasks.delete(p);
    };
    p.then(done, done);
  }

  private async enrichFromLidMapping(refs: PersonRef[]): Promise<PersonRef[]> {
    const lidMapping = this.sock?.signalRepository?.lidMapping;
    if (!lidMapping) return refs;
    const missing = refs.filter((r) => !r.phone && r.lid).map((r) => r.lid!);
    if (missing.length === 0) return refs;
    try {
      const pairs = await lidMapping.getPNsForLIDs(missing);
      if (!pairs || pairs.length === 0) return refs;
      const byLid = new Map<string, string>();
      for (const p of pairs) {
        const lid = normalizeJid(p.lid);
        const phone = phoneFromJid(p.pn);
        if (phone) byLid.set(lid, phone);
      }
      if (byLid.size === 0) return refs;
      return refs.map((r) => {
        if (r.phone || !r.lid) return r;
        const phone = byLid.get(r.lid);
        return phone ? { ...r, phone } : r;
      });
    } catch {
      return refs;
    }
  }

  private rememberWaId(key: string): void {
    if (this.recentWaIds.size >= MAX_RECENT_WA_IDS) {
      const oldest = this.recentWaIds.values().next().value;
      if (oldest !== undefined) this.recentWaIds.delete(oldest);
    }
    this.recentWaIds.add(key);
  }

  private rememberMessage(key: string, msg: WAMessage): void {
    if (this.recentMessages.size >= MAX_RECENT_MESSAGES) {
      const oldest = this.recentMessages.keys().next().value;
      if (oldest !== undefined) this.recentMessages.delete(oldest);
    }
    this.recentMessages.set(key, msg);
  }
}
