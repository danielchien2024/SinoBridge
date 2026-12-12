import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../memory/database.ts';
import { Store } from '../memory/store.ts';
import { SCHEMA_VERSION } from '../memory/schema.ts';

const files = ['sinobridge.db', 'wa-session.db', 'budget.db'] as const;

function inspect<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

/** Read-only verification for transfer, restore and scheduled snapshots. Never log keys or message content. */
export function verifyState(dir: string) {
  for (const name of files) {
    inspect(path.join(dir, name), db => {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('SQLite check failed: ' + name);
      if (name === 'sinobridge.db') {
        if (db.prepare('PRAGMA user_version').get()?.user_version !== SCHEMA_VERSION ||
            db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid conversation database');
        db.prepare('SELECT cursor, wanted, notes FROM memories LIMIT 0').get();
      } else if (name === 'wa-session.db') {
        const row = db.prepare("SELECT json_extract(value, '$.me.id') AS id FROM creds WHERE key='__creds__'").get();
        if (!row?.id || !db.prepare('SELECT 1 FROM signal_keys LIMIT 1').get()) throw new Error('Missing paired session');
      }
    });
  }
  return inspect(path.join(dir, 'budget.db'), db => db.prepare(`
    SELECT month, COUNT(*) AS entries, SUM(CASE WHEN status='reserved' THEN reserved_micros ELSE actual_micros END) AS micros
    FROM budget_ledger WHERE status <> 'released' GROUP BY month ORDER BY month`).all());
}

/** Use the running connections, including the exclusively locked budget ledger. */
export async function snapshot(dir: string, conversations: DatabaseSync, session: DatabaseSync, billing: DatabaseSync) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  for (const [i, db] of [conversations, session, billing].entries()) {
    await backup(db, path.join(dir, files[i]!));
  }
}

/** Keep historical detail outside the deployable state. The monthly totals already live in budget.db. */
function archiveLedger(file: string, destination: string) {
  if (!existsSync(file)) return;
  inspect(file, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='budget_ledger'").get()) return;
    const fd = openSync(path.join(destination, path.basename(file) + '.jsonl'), 'wx', 0o600);
    try {
      for (const entry of db.prepare('SELECT * FROM budget_ledger ORDER BY id').iterate()) {
        writeFileSync(fd, JSON.stringify(entry) + '\n');
      }
    } finally { closeSync(fd); }
  });
}

/** Run with the source stopped. Always create a new destination, never reset the original. */
export async function exportState(source: string, destination: string, fresh: boolean) {
  const expected = verifyState(source);
  mkdirSync(destination, { mode: 0o700 });
  const runtime = path.join(destination, 'runtime');
  mkdirSync(runtime, { mode: 0o700 });
  for (const name of files) {
    const target = path.join(runtime, name);
    if (fresh && name === 'sinobridge.db') {
      const db = openDatabase(target);
      const now = Date.now();
      try { new Store(db).setKv('history_start_ms', String(now), now); } finally { db.close(); }
      continue;
    }
    const db = new DatabaseSync(path.join(source, name), { readOnly: true });
    try { await backup(db, target); } finally { db.close(); }
  }
  const totals = verifyState(runtime);
  if (JSON.stringify(totals) !== JSON.stringify(expected)) throw new Error('Billing totals changed during export');
  for (const name of ['sinobridge.db', 'phase2-eval.db', 'phase2-sandbox.db', 'phase4-memory-eval.db']) {
    archiveLedger(path.join(source, name), destination);
  }
  return totals;
}

if (import.meta.main) {
  const [command, dir, flag] = process.argv.slice(2);
  if (command === 'check' && dir) {
    console.log(JSON.stringify(verifyState(dir)));
  } else if (command === 'export' && dir && (!flag || flag === '--fresh')) {
    if (existsSync('.env')) process.loadEnvFile();
    console.log(JSON.stringify(await exportState(path.dirname(loadConfig().dbPath), dir, flag === '--fresh')));
  } else {
    throw new Error('Usage: state.ts check DIRECTORY | export NEW_DIRECTORY [--fresh]');
  }
}
