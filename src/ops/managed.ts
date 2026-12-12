import { existsSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadConfig, type Config } from '../config.ts';
import type { Logger, WhatsAppPort } from '../app/ports.ts';
import { snapshot } from './state.ts';

/** systemd provides these paths. A transferred .env must never enable live actions. */
export function managedConfig(env: NodeJS.ProcessEnv): Config {
  if (!env.STATE_DIRECTORY || !env.RUNTIME_DIRECTORY) throw new Error('Missing systemd directories');
  const config = loadConfig({
    ...env, DATA_DIR: env.STATE_DIRECTORY, WA_SHADOW_MODE: 'true', WA_PAIRING_NUMBER: '',
    REJECT_CALLS: 'false', UNAUTHORIZED_GROUP_ACTION: 'ignore', LOG_MESSAGE_CONTENT: 'false',
  });
  if (!config.hasApiKey || !config.iceId) throw new Error('Missing Gemini key or ICE identity');
  if (![config.dbPath, config.budgetDbPath, config.wa.sessionDbPath].every(existsSync)) {
    throw new Error('Incomplete deployment state');
  }
  return config;
}

/** The systemd timer requests a snapshot from the process holding the exclusive ledger lock. */
export function supervise(config: Config, wa: WhatsAppPort, db: DatabaseSync, session: DatabaseSync, billing: DatabaseSync, log: Logger) {
  const dir = path.dirname(config.dbPath);
  const staging = path.join(dir, 'snapshot.tmp');
  const ready = path.join(dir, 'snapshot.ready');
  let running: Promise<void> | undefined;
  async function capture() {
    try {
      await snapshot(staging, db, session, billing);
      renameSync(staging, ready);
      log.info('backup.ready');
    } catch {
      log.error('backup.failed');
    } finally { running = undefined; }
  }
  const requestSnapshot = () => {
    if (!running && !existsSync(ready)) running = capture();
  };
  process.on('SIGHUP', requestSnapshot);

  const beat = () => writeFileSync(path.join(process.env.RUNTIME_DIRECTORY!, 'heartbeat'),
    wa.isConnected() ? 'connected' : 'disconnected', { mode: 0o600 });
  beat();
  const timer = setInterval(beat, 60_000);
  return () => {
    clearInterval(timer);
    process.off('SIGHUP', requestSnapshot);
    return running;
  };
}
