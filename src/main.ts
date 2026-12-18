import { existsSync } from 'node:fs';
import { GeminiLlmAdapter } from './ai/gemini.ts';
import { GEMINI_MODEL } from './budget/pricing.ts';
import { SinoBridgeEngine } from './app/engine.ts';
import { LlmError, systemClock, type LlmPort } from './app/ports.ts';
import { BudgetLedger } from './budget/ledger.ts';
import { loadConfig } from './config.ts';
import { managedConfig, supervise } from './ops/managed.ts';
import { openDatabase } from './memory/database.ts';
import { Store } from './memory/store.ts';
import { createLogger } from './ops/logger.ts';
import { createSqliteAuthState } from './whatsapp/auth-store.ts';
import { BaileysAdapter } from './whatsapp/baileys-adapter.ts';

function createDisabledLlm(): LlmPort {
  const err = () => new LlmError('GEMINI_API_KEY is not configured', { retryable: false, possiblyBilled: false });
  const disabled = async () => { throw err(); };
  return { consolidate: disabled, transcribe: disabled, extractMedia: disabled, selectMedia: disabled, expandQuery: disabled, respond: disabled };
}

/**
 * Application entry point.
 * Flags:
 *   --shadow         Force WA_SHADOW_MODE=true (suppresses all outgoing messages)
 *   --managed        Run the protected systemd deployment with a pre-paired session
 *   --reset-session  Clear saved WhatsApp session in wa-session.db before connecting
 */
async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile();
  if (process.argv.includes('--shadow')) process.env.WA_SHADOW_MODE = 'true';
  const resetSession = process.argv.includes('--reset-session');

  const managed = process.argv.includes('--managed');
  if (managed && resetSession) throw new Error('Session reset disabled under systemd');
  const config = managed ? managedConfig(process.env) : loadConfig();

  const log = createLogger({ level: config.logLevel, logMessageContent: config.logMessageContent });
  if (config.authorizers.size === 0) {
    log.warn('startup.no_authorizers', {
      hint: 'AUTHORIZED_NUMBERS is empty — all groups and DMs will be treated as unauthorized.',
    });
  }

  const db = openDatabase(config.dbPath);
  const store = new Store(db);
  const budget = new BudgetLedger(config.budgetDbPath, { monthlyBudgetUsd: config.monthlyBudgetUsd });

  const authHandle = createSqliteAuthState(config.wa.sessionDbPath);
  if (resetSession) {
    await authHandle.resetSession();
    log.warn('startup.session_reset', { sessionDbPath: config.wa.sessionDbPath });
  }

  const llm: LlmPort = config.hasApiKey
    ? new GeminiLlmAdapter({ botName: config.botName, timeZone: config.timeZone })
    : createDisabledLlm();

  if (!config.hasApiKey) {
    log.warn('startup.no_gemini_key', { hint: 'Running without GEMINI_API_KEY (audio transcription and AI replies disabled).' });
  }

  const pairingRequired = managed ? () => log.error('wa.pairing_required') : undefined;
  const wa = new BaileysAdapter({
    config, store, log, clock: systemClock, authHandle,
    onQr: pairingRequired, onPairingCode: pairingRequired,
  });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock: systemClock, log });

  wa.bindHooks({
    onMessage: (m) => engine.onMessage(m),
    onCall: (c) => engine.onCall(c),
    onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
    onDisconnect: () => engine.onDisconnect(),
    onReconnect: () => engine.onReconnect(),
    registerIdentities: (refs) => engine.auth.registerIdentities(refs),
    processPendingLeaves: () => engine.processPendingLeaves(),
    drainTranscriptions: () => engine.drainTranscriptions(),
  });

  engine.recover();

  log.info('startup.ready', {
    shadowMode: config.wa.shadowMode,
    audioMode: config.audio.mode,
    model: GEMINI_MODEL,
    unauthorizedGroupAction: config.unauthorizedGroupAction,
    authorizerCount: config.authorizers.size,
    dbPath: config.dbPath,
    sessionDbPath: config.wa.sessionDbPath,
  });

  const stopSupervisor = managed ? supervise(config, wa, db, authHandle.db, budget.db, log) : undefined;
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutdown.start', { signal });
    wa.stopReceiving();
    engine.beginShutdown();

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const drain = async (): Promise<'done'> => {
        await stopSupervisor?.();
        await wa.waitForInFlight();
        await engine.flushBatches();
        await wa.waitForInFlight();
        return 'done';
      };
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), SHUTDOWN_TIMEOUT_MS);
        timer.unref?.();
      });
      const result = await Promise.race([
        drain().catch((err) => {
          log.error('shutdown.drain_failed', { error: err instanceof Error ? err.message : String(err) });
          return 'done' as const;
        }),
        timeout,
      ]);
      if (result === 'timeout') {
        log.warn('shutdown.timeout', { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      }
    } finally {
      if (timer) clearTimeout(timer);
      await wa.stop().catch((err) => {
        log.error('shutdown.wa_stop_failed', { error: err instanceof Error ? err.message : String(err) });
      });
      try {
        authHandle.close();
      } catch {
        // Ignore if already closed.
      }
      try {
        budget.close();
        db.close();
      } catch {
        // Ignore if already closed.
      }
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await wa.start();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
