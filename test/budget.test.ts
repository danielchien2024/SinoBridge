import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openSharedBudget } from '../src/budget/shared.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BudgetLedger, budgetPeriod } from '../src/budget/ledger.ts';
import { costMicros, UnknownModelPriceError, usdToMicros } from '../src/budget/pricing.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, makeTestConfig } from './fakes.ts';

const PRICING = {
  'unit-model': { inputPerMTok: 1.0, audioInputPerMTok: 2.0, outputPerMTok: 1.0 },
};

describe('budget ledger', () => {
  it('computes micro-dollar costs accurately and fails closed on unknown models', () => {
    assert.equal(costMicros({ inputPerMTok: 1, outputPerMTok: 2 }, { inputTokens: 1_000_000, outputTokens: 500_000 }), 2_000_000);
    assert.equal(
      costMicros({ inputPerMTok: 1, audioInputPerMTok: 2, outputPerMTok: 4 }, { inputTokens: 1000, audioInputTokens: 600, outputTokens: 100 }),
      400 + 1200 + 400,
    );

    const store = new Store(openDatabase(':memory:'));
    const ledger = new BudgetLedger(
      store.db,
      { timeZone: 'UTC' },
      PRICING,
    );
    assert.throws(
      () => ledger.reserve({ task: 'respond', model: 'unpriced-model', passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: 1000 }),
      UnknownModelPriceError,
    );
  });

  it('admits the first estimate atomically, keeps admitted work running and resets next month', () => {
    const ledger = new BudgetLedger(openDatabase(':memory:'), { timeZone: 'UTC' }, PRICING);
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
    assert.equal(reserve(1, false, Date.UTC(2027,0,1)).ok, true);
  });

  it('conservatively settles stale reservations on crash recovery and respects billing time zone', () => {
    assert.equal(budgetPeriod(Date.parse('2026-12-10T02:00:00Z'), 'America/Los_Angeles').day, '2026-12-09');
    assert.equal(budgetPeriod(Date.parse('2026-12-10T09:00:00Z'), 'America/Los_Angeles').day, '2026-12-10');

    const store = new Store(openDatabase(':memory:'));
    const clock = new FakeClock('2026-12-09T12:00:00Z');
    const ledger = new BudgetLedger(
      store.db,
      { timeZone: 'UTC' },
      PRICING,
    );

    const r = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 500_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(r.ok, true);
    assert.equal(ledger.snapshot(clock.now()).activeReservations, 1);

    // Single-instance startup recovery settles orphaned reservations immediately (even 1s after crash).
    clock.advance(1_000);
    assert.equal(ledger.reconcileStale(clock.now()), 1);
    const snap = ledger.snapshot(clock.now());
    assert.equal(snap.activeReservations, 0);
    assert.equal(snap.monthSpentMicros, usdToMicros(0.5));
  });

  it('imports legacy monthly costs only once and preserves the shared billing history after a reopen', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-billing-'));
    const now = Date.UTC(2026,11,10);
    const cfg = makeTestConfig({ DATA_DIR: dir });
    try {
      const legacy = openDatabase(path.join(dir, 'phase4-memory-eval.db'));
      const old = new BudgetLedger(legacy, cfg.budget, PRICING);
      const reserved = old.reserve({ task: 'respond', model: 'unit-model', passive: false,
        estimate: { inputTokens: 300_000, outputTokens: 0 }, now });
      assert.ok(reserved.ok);
      legacy.close();
      const first = openSharedBudget(cfg, PRICING, now);
      assert.equal(first.budget.snapshot(now).monthSpentMicros, 300_000);
      const work = first.budget.reserve({ task: 'consolidate', model: 'unit-model', passive: true,
        estimate: { inputTokens: 100_000, outputTokens: 0 }, now });
      assert.ok(work.ok);
      const competitor = new DatabaseSync(path.join(dir, 'budget.db'));
      try {
        assert.throws(() => competitor.exec('BEGIN IMMEDIATE'), /locked/);
      } finally { competitor.close(); }
      first.db.close();
      const reopened = openSharedBudget(cfg, PRICING, now);
      assert.equal(reopened.budget.reconcileStale(now), 1);
      assert.equal(reopened.budget.snapshot(now).monthSpentMicros, 400_000);
      reopened.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
