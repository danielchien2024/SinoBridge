import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { costMicros, GEMINI_MEDIA_MODEL, GEMINI_MODEL, priceFor, PRICING, UnknownModelPriceError, usdToMicros } from '../src/budget/pricing.ts';

const unitPrices = {
  'unit-model': { inputPerMTok: 1.0, outputPerMTok: 1.0 },
};

describe('budget ledger', () => {
  it('computes micro-dollar costs accurately and fails closed on unknown models', () => {
    assert.equal(costMicros({ inputPerMTok: 1, outputPerMTok: 2 }, { inputTokens: 1_000_000, outputTokens: 500_000 }), 2_000_000);
    assert.equal(
      costMicros(priceFor(PRICING, GEMINI_MODEL), { inputTokens: 1000, audioInputTokens: 600, outputTokens: 100, thoughtsTokens: 75 }),
      1500 + 750,
    );
    assert.equal(
      costMicros(priceFor(PRICING, GEMINI_MEDIA_MODEL), { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
      3_000_000 + 15_000_000,
    );

    const ledger = new BudgetLedger(':memory:', { pricing: unitPrices });
    for (const model of ['unpriced-model', 'constructor']) {
      assert.throws(
        () => ledger.reserve({ task: 'respond', model, passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: 1000 }),
        UnknownModelPriceError,
      );
    }
  });

  it('admits the first estimate atomically, keeps admitted work running and resets next month', () => {
    const ledger = new BudgetLedger(':memory:', { pricing: unitPrices, monthlyBudgetUsd: 10 });
    const now = Date.UTC(2026, 11, 10);
    const reserve = (usd: number, continuation = false, ts = now) => ledger.reserve({
      task: 'respond', model: 'unit-model', passive: false, now: ts, continuation,
      estimate: { inputTokens: usd * 1_000_000, outputTokens: 0 },
    });
    const first = reserve(9);
    assert.ok(first.ok);
    assert.equal(reserve(2).ok, false);
    const second = reserve(1);
    assert.ok(second.ok);
    assert.equal(reserve(0.01).ok, false);
    ledger.release(second.id, now);
    const last = reserve(1);
    assert.ok(last.ok);
    const continuation = reserve(2, true);
    assert.ok(continuation.ok);
    ledger.settleUnknown(continuation.id, now);
    assert.equal(ledger.snapshot(now).monthSpentMicros, usdToMicros(12));
    // The billing month changes at midnight in Los Angeles.
    assert.equal(reserve(1, false, Date.UTC(2027, 0, 1, 7, 59)).ok, false);
    assert.equal(reserve(1, false, Date.UTC(2027, 0, 1, 8)).ok, true);
  });

  it('preserves imported spend, locks out a second instance and recovers unfinished work once', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-billing-'));
    const file = path.join(dir, 'budget.db');
    const now = Date.UTC(2026, 11, 10);
    try {
      new BudgetLedger(file).close();
      const existing = new DatabaseSync(file);
      existing.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA user_version=5;
        INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, actual_micros)
        VALUES (1, '2026-12-09', '2026-12', 'migration', 'legacy', 0, 'settled', 300000, 300000);
      `);
      existing.close();

      const first = new BudgetLedger(file, { pricing: unitPrices });
      try {
        assert.equal(first.snapshot(now).monthSpentMicros, 300_000);
        const work = first.reserve({ task: 'consolidate', model: 'unit-model', passive: true,
          estimate: { inputTokens: 100_000, outputTokens: 0 }, now });
        assert.ok(work.ok);
        assert.throws(() => new BudgetLedger(file), /locked/);
        assert.equal(first.snapshot(now).activeReservations, 1);
      } finally { first.close(); }

      const reopened = new BudgetLedger(file);
      try {
        assert.equal(reopened.reconcileStale(now), 1);
        assert.equal(reopened.reconcileStale(now), 0);
        assert.equal(reopened.snapshot(now).monthSpentMicros, 400_000);
        assert.equal(reopened.snapshot(now).activeReservations, 0);
      } finally { reopened.close(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds thoughts_tokens and audio_input_tokens idempotently, persists them on settle, and keeps rollback compatibility', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-billing-cols-'));
    const file = path.join(dir, 'budget.db');
    const now = Date.UTC(2026, 11, 15);
    try {
      // Simulate pre-Phase-6 budget.db without thoughts_tokens / audio_input_tokens.
      const legacy = new DatabaseSync(file);
      legacy.exec(`
        CREATE TABLE budget_ledger (
          id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, day TEXT NOT NULL, month TEXT NOT NULL,
          task TEXT NOT NULL, model TEXT NOT NULL, passive INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
          reserved_micros INTEGER NOT NULL, actual_micros INTEGER, input_tokens INTEGER,
          output_tokens INTEGER, ref TEXT, settled_at INTEGER
        );
        INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, actual_micros, input_tokens, output_tokens)
        VALUES (1000, '2026-12-12', '2026-12', 'respond', 'unit-model', 0, 'settled', 500, 120, 100, 20);
      `);
      legacy.close();

      // Open twice to confirm idempotent migration.
      new BudgetLedger(file, { pricing: unitPrices }).close();
      const ledger = new BudgetLedger(file, { pricing: unitPrices });
      try {
        const r1 = ledger.reserve({ task: 'transcribe', model: 'unit-model', passive: false, estimate: { inputTokens: 500, outputTokens: 50 }, now });
        assert.ok(r1.ok);
        ledger.settle(r1.id, 'unit-model', { inputTokens: 400, audioInputTokens: 320, outputTokens: 90, thoughtsTokens: 45 }, now + 100);

        const r2 = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 200, outputTokens: 50 }, now });
        assert.ok(r2.ok);
        ledger.settle(r2.id, 'unit-model', { inputTokens: 150, outputTokens: 30 }, now + 200);

        const rows = ledger.db.prepare('SELECT id, thoughts_tokens, audio_input_tokens FROM budget_ledger ORDER BY id').all().map((r) => ({ ...r }));
        assert.deepEqual(rows, [
          { id: 1, thoughts_tokens: null, audio_input_tokens: null },
          { id: r1.id, thoughts_tokens: 45, audio_input_tokens: 320 },
          { id: r2.id, thoughts_tokens: null, audio_input_tokens: null },
        ]);

        // Legacy writer omitting the new nullable columns continues to work (rollback compatibility).
        ledger.db.prepare(
          `INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, actual_micros, input_tokens, output_tokens)
           VALUES (?, '2026-12-15', '2026-12', 'respond', 'unit-model', 0, 'settled', 100, 50, 40, 10)`,
        ).run(now + 300);
        assert.equal(ledger.snapshot(now).monthSpentMicros, 120 + 490 + 180 + 50);
      } finally { ledger.close(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to US$ 100 monthly budget and allows MONTHLY_BUDGET_USD=0 to track without blocking', () => {
    const now = Date.UTC(2026, 11, 18);
    const defLedger = new BudgetLedger(':memory:', { pricing: unitPrices });
    assert.equal(defLedger.snapshot(now).monthlyLimitMicros, usdToMicros(100));
    assert.equal(defLedger.snapshot(now).monthlyRemainingMicros, usdToMicros(100));
    assert.equal(defLedger.reserve({ task: 'extract_media', model: 'unit-model', passive: false, estimate: { inputTokens: 90_000_000, outputTokens: 0 }, now }).ok, true);
    assert.equal(defLedger.reserve({ task: 'select_media', model: 'unit-model', passive: false, estimate: { inputTokens: 15_000_000, outputTokens: 0 }, now }).ok, false);
    defLedger.close();

    const unlimited = new BudgetLedger(':memory:', { pricing: unitPrices, monthlyBudgetUsd: 0 });
    assert.equal(unlimited.snapshot(now).monthlyLimitMicros, 0);
    assert.equal(unlimited.snapshot(now).monthlyRemainingMicros, null);
    const big = unlimited.reserve({ task: 'extract_media', model: 'unit-model', passive: false, estimate: { inputTokens: 250_000_000, outputTokens: 0 }, now });
    assert.equal(big.ok, true);
    if (big.ok) unlimited.settle(big.id, 'unit-model', { inputTokens: 250_000_000, outputTokens: 0 }, now + 10);
    assert.equal(unlimited.snapshot(now).monthSpentMicros, usdToMicros(250));
    assert.equal(unlimited.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 50_000_000, outputTokens: 0 }, now }).ok, true);
    unlimited.close();
  });
});
