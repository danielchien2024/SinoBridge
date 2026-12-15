import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { publish } from '../src/ops/cloud.ts';
import { FakeLogSink, FakeWhatsApp } from './fakes.ts';
import { managedConfig, supervise } from '../src/ops/managed.ts';
import { exportState, snapshot, verifyState } from '../src/ops/state.ts';
import { createSqliteAuthState } from '../src/whatsapp/auth-store.ts';

function workspace(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(dir: string) {
  const db = openDatabase(path.join(dir, 'sinobridge.db'));
  new Store(db).ensureChat('test@g.us', 'group', 'Teste', 1000);
  db.exec('CREATE TABLE budget_ledger(id INTEGER PRIMARY KEY, actual_micros INTEGER); INSERT INTO budget_ledger VALUES(1, 900)');
  const session = createSqliteAuthState(path.join(dir, 'wa-session.db'));
  session.state.creds.me = { id: '123@s.whatsapp.net', name: 'Demo' };
  await session.saveCreds();
  await session.state.keys.set({ session: { example: new Uint8Array([9, 4]) } });
  const ledger = new BudgetLedger(path.join(dir, 'budget.db'));
  const now = Date.UTC(2026, 11, 15);
  const work = ledger.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, now, estimate: { inputTokens: 600, outputTokens: 0 } });
  assert.ok(work.ok);
  return { db, session, ledger, now, close() { db.close(); session.close(); ledger.close(); } };
}

it('takes online backups of WAL databases and the exclusive ledger, preserving recovery and pairing', async t => {
  const dir = workspace(t);
  const live = await fixture(dir);
  const dest = path.join(dir, 'copy');
  try {
    assert.throws(() => new BudgetLedger(path.join(dir, 'budget.db')), /locked/);
    await snapshot(dest, live.db, live.session.db, live.ledger.db);
    assert.equal(live.ledger.snapshot(live.now).activeReservations, 1);
    assert.equal(verifyState(dest)[0]!.micros, 900);
    const restored = new BudgetLedger(path.join(dest, 'budget.db'));
    assert.equal(restored.reconcileStale(live.now), 1);
    assert.equal(restored.snapshot(live.now).monthSpentMicros, 900);
    restored.close();
    const copy = createSqliteAuthState(path.join(dest, 'wa-session.db'));
    assert.equal(copy.state.creds.me?.name, 'Demo');
    assert.deepEqual(Array.from((await copy.state.keys.get('session', ['example'])).example!), [9, 4]);
    copy.close();
    const chats = openDatabase(path.join(dest, 'sinobridge.db'));
    assert.equal(new Store(chats).getChat('test@g.us')?.name, 'Teste');
    chats.close();
  } finally { live.close(); }
});

it('publishes a complete snapshot only once per pending upload and drains on stop', async t => {
  const dir = workspace(t);
  const live = await fixture(dir);
  const previous = process.env.RUNTIME_DIRECTORY;
  process.env.RUNTIME_DIRECTORY = dir;
  try {
    const config = managedConfig({ STATE_DIRECTORY: dir, RUNTIME_DIRECTORY: dir,
      AUTHORIZED_NUMBERS: '123456789@lid', ICE_ID: '123456789@lid', GEMINI_API_KEY: 'fake' });
    const sink = new FakeLogSink();
    const restart = () => {
      const stop = supervise(config, new FakeWhatsApp(), live.db, live.session.db, live.ledger.db, sink.logger);
      return stop();
    };
    const ready = path.join(dir, 'snapshot.ready');
    const last = path.join(dir, 'last-backup');
    await restart();
    assert.equal(verifyState(ready)[0]!.micros, 900);
    assert.equal(readFileSync(path.join(dir, 'heartbeat'), 'utf8'), 'connected');
    await restart(); // The previous upload is still pending.
    assert.equal(sink.entries().filter(e => e.event === 'backup.ready').length, 1);
    assert.equal(sink.entries().some(e => e.event === 'backup.failed'), false);
    writeFileSync(last, '');
    renameSync(ready, path.join(dir, 'uploaded'));
    await restart();
    assert.equal(existsSync(ready), false);
    utimesSync(last, 1, 1);
    await restart();
    assert.equal(verifyState(ready)[0]!.micros, 900);
    assert.equal(sink.entries().filter(e => e.event === 'backup.ready').length, 2);

    // Backup failure logs the underlying error message.
    renameSync(ready, path.join(dir, 'uploaded2'));
    writeFileSync(path.join(dir, 'snapshot.tmp'), 'block-dir');
    await restart();
    const failLog = sink.entries().find(e => e.event === 'backup.failed');
    assert.ok(failLog && typeof failLog.error === 'string' && failLog.error.length > 0);
  } finally {
    if (previous === undefined) delete process.env.RUNTIME_DIRECTORY;
    else process.env.RUNTIME_DIRECTORY = previous;
    live.close();
  }
});

it('exports normal or clean conversational state without resetting sources or double counting archived spend', async t => {
  const dir = workspace(t);
  (await fixture(dir)).close();
  const original = verifyState(dir);
  const old = new DatabaseSync(path.join(dir, 'phase2-eval.db'));
  old.exec('CREATE TABLE budget_ledger(id INTEGER PRIMARY KEY, actual_micros INTEGER); INSERT INTO budget_ledger VALUES(2, 123)');
  old.close();
  for (const fresh of [false, true]) {
    const dest = path.join(dir, fresh ? 'fresh' : 'normal');
    assert.deepEqual(await exportState(dir, dest, fresh), original);
    const runtime = path.join(dest, 'runtime');
    const copy = openDatabase(path.join(runtime, 'sinobridge.db'));
    const store = new Store(copy);
    assert.equal(!!store.getChat('test@g.us'), !fresh);
    assert.equal(Number(store.getKv('history_start_ms')) > 0, fresh);
    copy.close();
    assert.equal(JSON.parse(readFileSync(path.join(dest, 'phase2-eval.db.jsonl'), 'utf8')).actual_micros, 123);
    assert.equal(JSON.parse(readFileSync(path.join(dest, 'sinobridge.db.jsonl'), 'utf8')).actual_micros, 900);
    assert.equal(existsSync(path.join(runtime, '.env')), false);
    await assert.rejects(exportState(dir, dest, fresh), /EEXIST/);
  }
  assert.deepEqual(verifyState(dir), original);
  const originalDb = openDatabase(path.join(dir, 'sinobridge.db'));
  assert.equal(new Store(originalDb).getChat('test@g.us')?.name, 'Teste');
  originalDb.close();
});

it('keeps the systemd state directory and honors the same application settings as a local run', async t => {
  const dir = workspace(t);
  const env = { STATE_DIRECTORY: dir, RUNTIME_DIRECTORY: dir, DATA_DIR: '/unused', AUTHORIZED_NUMBERS: '123456789@lid',
    ICE_ID: '123456789@lid', GEMINI_API_KEY: 'fake', WA_SHADOW_MODE: 'false', LOG_MESSAGE_CONTENT: 'true',
    WA_PAIRING_NUMBER: '123456789', REJECT_CALLS: 'true', UNAUTHORIZED_GROUP_ACTION: 'leave' };
  assert.throws(() => managedConfig(env), /Incomplete/);
  assert.throws(() => managedConfig({ ...env, ICE_ID: '' }), /Missing/);
  (await fixture(dir)).close();
  const cfg = managedConfig(env);
  assert.equal(cfg.wa.shadowMode, false);
  assert.equal(cfg.wa.pairingNumber, '123456789');
  assert.equal(cfg.logMessageContent, true);
  assert.equal(cfg.rejectCalls, true);
  assert.equal(cfg.unauthorizedGroupAction, 'leave');
  const trial = managedConfig({ ...env, WA_SHADOW_MODE: undefined, LOG_MESSAGE_CONTENT: 'false',
    REJECT_CALLS: 'false', UNAUTHORIZED_GROUP_ACTION: 'ignore' });
  assert.equal(trial.wa.shadowMode, true);
  assert.equal(trial.logMessageContent, false);
  assert.equal(trial.rejectCalls, false);
  assert.equal(trial.unauthorizedGroupAction, 'ignore');
  assert.equal(cfg.dbPath, path.join(dir, 'sinobridge.db'));
  const auth = createSqliteAuthState(cfg.wa.sessionDbPath);
  await auth.resetSession();
  auth.close();
  assert.throws(() => verifyState(dir), /Missing paired session/);
});

it('uploads a create-only archive with checksum and sends a content-free heartbeat using metadata credentials', async t => {
  const file = path.join(workspace(t), 'sample.tar.gz');
  writeFileSync(file, 'archive');
  let calls = 0;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === 'metadata.google.internal') {
      assert.equal(headers.get('Metadata-Flavor'), 'Google');
      return url.pathname.endsWith('/token') ? Response.json({ access_token: 'fake' }) : new Response('example-project');
    }
    assert.equal(headers.get('Authorization'), 'Bearer fake');
    if (calls++ === 0) {
      assert.equal(url.hostname, 'storage.googleapis.com');
      assert.equal(init?.method, 'PUT');
      assert.ok(init?.signal instanceof AbortSignal, 'GCS upload must set an explicit timeout signal');
      assert.equal(headers.get('x-goog-if-generation-match'), '0');
      assert.match(url.pathname, /^\/example-project-sinobridge\/daily\/.+\.tar\.gz$/);
      assert.equal(headers.get('Content-MD5'), createHash('md5').update('archive').digest('base64'));
      assert.equal(await (init?.body as Blob).text(), 'archive');
    } else {
      assert.equal(init?.method, 'POST');
      assert.ok(init?.signal instanceof AbortSignal, 'heartbeat must set an explicit timeout signal');
      assert.equal(url.hostname, 'monitoring.googleapis.com');
      const [point] = JSON.parse(String(init?.body)).timeSeries;
      assert.deepEqual(point.resource, { type: 'global', labels: { project_id: 'example-project' } });
      assert.equal(point.metric.type, 'custom.googleapis.com/sinobridge/healthy');
      assert.equal(point.points[0].value.int64Value, '1');
    }
    return new Response('{}');
  };
  await publish(file, mock);
  await publish(undefined, mock);
  assert.equal(calls, 2);
  await assert.rejects(publish(file, async () => new Response('', { status: 403 })), /Metadata HTTP 403/);
  const unit = readFileSync(path.join(process.cwd(), 'deploy/sinobridge-maintenance.service'), 'utf8');
  assert.match(unit, /^TimeoutStartSec=3min$/m);
});
