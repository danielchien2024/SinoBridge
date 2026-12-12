import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { costMicros, GEMINI_MODEL, priceFor, PRICING, UnknownModelPriceError, usdToMicros } from '../src/budget/pricing.ts';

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

    const ledger = new BudgetLedger(':memory:', unitPrices);
    for (const model of ['unpriced-model', 'constructor']) {
      assert.throws(
        () => ledger.reserve({ task: 'respond', model, passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: 1000 }),
        UnknownModelPriceError,
      );
    }
  });

  it('admits the first estimate atomically, keeps admitted work running and resets next month', () => {
    const ledger = new BudgetLedger(':memory:', unitPrices);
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

      const first = new BudgetLedger(file, unitPrices);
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
});
