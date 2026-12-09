import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from 'baileys';

const CREDS_KEY = '__creds__';

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS creds (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signal_keys (
    type TEXT NOT NULL,
    id TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (type, id)
  );
  CREATE INDEX IF NOT EXISTS idx_signal_keys_type ON signal_keys (type);
`;

export interface SqliteAuthHandle {
  state: AuthenticationState;
  saveCreds(): Promise<void>;
  /** Clears both credentials and all signal keys (used for explicit --reset-session). */
  resetSession(): Promise<void>;
  close(): void;
}

function reviveKeyValue<T extends keyof SignalDataTypeMap>(type: T, raw: string): SignalDataTypeMap[T] {
  let value: unknown = JSON.parse(raw, BufferJSON.reviver);
  if (type === 'app-state-sync-key' && value && typeof value === 'object') {
    value = proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>);
  }
  return value as SignalDataTypeMap[T];
}

/**
 * Baileys v7 authentication state backed by Node's built-in `node:sqlite` (WAL mode).
 * - Zero native addons (no `better-sqlite3` or `sqlite3` compilation required).
 * - Dedicated SQLite file (`wa-session.db`), isolated from message memory and backups.
 * - Atomic `BEGIN IMMEDIATE` writes across all key categories (including `lid-mapping`,
 *   `device-list`, `tctoken`, and `message-secret`).
 * - Implements `list`, `listIds`, and `clear` per the Baileys 7.2.0 SignalKeyStore contract.
 */
export function createSqliteAuthState(dbPath: string): SqliteAuthHandle {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA_SQL);

  const selectCreds = db.prepare('SELECT value FROM creds WHERE key = ?');
  const upsertCreds = db.prepare(
    'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  );
  const clearCreds = db.prepare('DELETE FROM creds');
  const selectKey = db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?');
  const upsertKey = db.prepare(
    'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT (type, id) DO UPDATE SET value = excluded.value',
  );
  const deleteKey = db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?');
  const listKeyIds = db.prepare('SELECT id FROM signal_keys WHERE type = ?');
  const listKeyPairs = db.prepare('SELECT id, value FROM signal_keys WHERE type = ?');
  const clearAllKeys = db.prepare('DELETE FROM signal_keys');

  const row = selectCreds.get(CREDS_KEY) as { value?: string } | undefined;
  const creds: AuthenticationCreds = row?.value
    ? (JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds)
    : initAuthCreds();

  const keys: SignalKeyStore = {
    get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const out: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        const hit = selectKey.get(type, id) as { value?: string } | undefined;
        if (hit?.value !== undefined) {
          out[id] = reviveKeyValue(type, hit.value);
        }
      }
      return out;
    },

    set(data: SignalDataSet) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
          const entries = data[category];
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            if (value !== null && value !== undefined) {
              upsertKey.run(category, id, JSON.stringify(value, BufferJSON.replacer));
            } else {
              deleteKey.run(category, id);
            }
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    clear() {
      clearAllKeys.run();
    },

    async *list<T extends keyof SignalDataTypeMap>(type: T) {
      const rows = listKeyPairs.all(type) as Array<{ id: string; value: string }>;
      for (const r of rows) {
        yield [r.id, reviveKeyValue(type, r.value)] as const;
      }
    },

    async *listIds<T extends keyof SignalDataTypeMap>(type: T) {
      const rows = listKeyIds.all(type) as Array<{ id: string }>;
      for (const r of rows) {
        yield r.id;
      }
    },
  };

  return {
    state: { creds, keys },
    async saveCreds() {
      upsertCreds.run(CREDS_KEY, JSON.stringify(creds, BufferJSON.replacer));
    },
    async resetSession() {
      db.exec('BEGIN IMMEDIATE');
      try {
        clearCreds.run();
        clearAllKeys.run();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close() {
      db.close();
    },
  };
}
