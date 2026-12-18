import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, SCHEMA_VERSION } from './schema.ts';

export type Db = DatabaseSync;

const MEDIA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['media_mime', 'TEXT'],
  ['media_name', 'TEXT'],
  ['media_bytes', 'INTEGER'],
  ['media_status', "TEXT DEFAULT 'none'"],
  ['media_extract', 'TEXT'],
  ['media_sha256', 'TEXT'],
  ['media_model', 'TEXT'],
];

function ensureMediaColumns(db: Db): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  const missing = MEDIA_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_media_sha256 ON messages (media_sha256) WHERE media_sha256 IS NOT NULL AND media_status = 'done'",
    );
    return;
  }
  transaction(db, () => {
    for (const [name, type] of missing) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_media_sha256 ON messages (media_sha256) WHERE media_sha256 IS NOT NULL AND media_status = 'done'",
    );
  });
}

export function openDatabase(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`Unsupported conversation schema: ${version}`);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    if (version === 0) transaction(db, () => db.exec(`${SCHEMA} PRAGMA user_version=${SCHEMA_VERSION}`));
    else ensureMediaColumns(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Runs `fn` inside BEGIN IMMEDIATE … COMMIT (rollback on error). Not re-entrant. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
