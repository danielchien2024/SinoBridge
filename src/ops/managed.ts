import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type Config } from '../config.ts';
import type { Logger, WhatsAppPort } from '../app/ports.ts';
import { snapshot } from './state.ts';

/** StateDirectory is shared with the maintenance unit, even after a transfer from Windows. */
export function managedConfig(env: NodeJS.ProcessEnv): Config {
  if (!env.STATE_DIRECTORY || !env.RUNTIME_DIRECTORY) throw new Error('Missing systemd directories');
  const config = loadConfig({ ...env, DATA_DIR: env.STATE_DIRECTORY });
  if (!config.hasApiKey || !config.iceId) throw new Error('Missing Gemini key or ICE identity');
  if (![config.dbPath, config.budgetDbPath, config.wa.sessionDbPath].every(existsSync)) {
    throw new Error('Incomplete deployment state');
  }
  return config;
}

// Show the effective switches before activation without opening the databases or connecting.
if (import.meta.main) {
  process.loadEnvFile('/etc/sinobridge/.env');
  const { wa, logMessageContent, rejectCalls, unauthorizedGroupAction, monthlyBudgetUsd } = managedConfig(process.env);
  console.log(JSON.stringify({ shadowMode: wa.shadowMode, markOnline: wa.markOnline,
    logMessageContent, rejectCalls, unauthorizedGroupAction, monthlyBudgetUsd }));
}

/** Only this process can copy the locked ledger. The timer handles verification and upload. */
export function supervise(config: Config, wa: WhatsAppPort, db: DatabaseSync, session: DatabaseSync, billing: DatabaseSync, log: Logger) {
  const dir = path.dirname(config.dbPath);
  const staging = path.join(dir, 'snapshot.tmp');
  const ready = path.join(dir, 'snapshot.ready');
  const last = path.join(dir, 'last-backup');
  const heartbeat = path.join(process.env.RUNTIME_DIRECTORY!, 'heartbeat');
  let running: Promise<void> | undefined;
  async function capture() {
    try {
      await snapshot(staging, db, session, billing);
      renameSync(staging, ready);
      log.info('backup.ready');
    } catch (err) {
      log.error('backup.failed', { error: err instanceof Error ? err.message : String(err) });
    } finally { running = undefined; }
  }
  function beat() {
    writeFileSync(heartbeat, wa.isConnected() ? 'connected' : 'disconnected', { mode: 0o600 });
    if (running || existsSync(ready)) return;
    const uploaded = statSync(last, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (Date.now() - uploaded >= 86_400_000) running = capture();
  }
  beat();
  const timer = setInterval(beat, 60_000);
  return () => {
    clearInterval(timer);
    return running;
  };
}
