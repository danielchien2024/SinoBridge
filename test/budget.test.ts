import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BudgetLedger, budgetPeriod } from '../src/budget/ledger.ts';
import { costMicros, UnknownModelPriceError, usdToMicros } from '../src/budget/pricing.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock } from './fakes.ts';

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
      store,
      { dailyLimitUsd: 2, monthlyAlertUsd: 15, monthlyLimitUsd: 20, passiveDailyShare: 0.5, timeZone: 'UTC', reservationTtlMs: 60_000 },
      PRICING,
    );
    assert.throws(
      () => ledger.reserve({ task: 'respond', model: 'unpriced-model', passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: 1000 }),
      UnknownModelPriceError,
    );
  });

  it('enforces daily cap ($2), passive daily sub-cap (50%), and concurrency via preventive reservations', () => {
    const store = new Store(openDatabase(':memory:'));
    const clock = new FakeClock('2026-12-09T12:00:00Z');
    const ledger = new BudgetLedger(
      store,
      { dailyLimitUsd: 2, monthlyAlertUsd: 15, monthlyLimitUsd: 20, passiveDailyShare: 0.5, timeZone: 'UTC', reservationTtlMs: 60_000 },
      PRICING,
    );

    // Passive audio reserves $0.80 -> allowed (<= $1.00 passive share).
    const p1 = ledger.reserve({ task: 'transcribe', model: 'unit-model', passive: true, estimate: { inputTokens: 800_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(p1.ok, true);

    // Second concurrent passive reservation of $0.30 -> denied (would exceed $1.00 passive share).
    const p2 = ledger.reserve({ task: 'transcribe', model: 'unit-model', passive: true, estimate: { inputTokens: 300_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(p2.ok, false);
    if (!p2.ok) assert.equal(p2.reason, 'passive_daily_limit');

    // Interactive request of $1.20 -> allowed ($0.80 + $1.20 = $2.00 daily limit).
    const i1 = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 1_200_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(i1.ok, true);

    // Another concurrent interactive request of $0.01 -> denied while reservations are held!
    const i2 = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 10_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(i2.ok, false);
    if (!i2.ok) assert.equal(i2.reason, 'daily_limit');

    // Releasing i1 frees budget immediately; settling p1 to actual $0.20 frees the difference.
    if (i1.ok) ledger.release(i1.id, clock.now());
    if (p1.ok) ledger.settle(p1.id, 'unit-model', { inputTokens: 200_000, outputTokens: 0 }, clock.now());

    const snap = ledger.snapshot(clock.now());
    assert.equal(snap.daySpentMicros, usdToMicros(0.2));
    assert.equal(snap.activeReservations, 0);
  });

  it('triggers monthly alert once at $15, allows started work to finish, and blocks new tasks once monthly limit ($20) is reached', () => {
    const store = new Store(openDatabase(':memory:'));
    const ledger = new BudgetLedger(
      store,
      { dailyLimitUsd: 2, monthlyAlertUsd: 15, monthlyLimitUsd: 20, passiveDailyShare: 0.5, timeZone: 'UTC', reservationTtlMs: 60_000 },
      PRICING,
    );

    let alertCount = 0;
    // Spend $2.00/day across 9 days = $18.00 total.
    for (let day = 1; day <= 9; day++) {
      const ts = Date.parse(`2026-12-0${day}T12:00:00Z`);
      const r = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 2_000_000, outputTokens: 0 }, now: ts });
      assert.equal(r.ok, true);
      if (r.ok) {
        const s = ledger.settle(r.id, 'unit-model', { inputTokens: 2_000_000, outputTokens: 0 }, ts);
        if (s.monthlyAlertTriggered) alertCount++;
      }
    }
    assert.equal(alertCount, 1, 'monthly alert must fire exactly once at >= $15');

    // Day 10: spend $1.50 -> month reaches $19.50.
    const day10 = Date.parse('2026-12-10T12:00:00Z');
    const r10 = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 1_500_000, outputTokens: 0 }, now: day10 });
    assert.equal(r10.ok, true);
    if (r10.ok) ledger.settle(r10.id, 'unit-model', { inputTokens: 1_500_000, outputTokens: 0 }, day10);

    // Day 11: fresh daily limit ($2), only $0.50 remains in the month.
    // Passive work of $0.60 is strictly blocked so it cannot cross the monthly cap.
    const day11 = Date.parse('2026-12-11T12:00:00Z');
    const snap11 = ledger.snapshot(day11);
    assert.equal(snap11.daySpentMicros, 0);
    assert.equal(snap11.effectiveDailyRemainingMicros, usdToMicros(0.5));

    const passiveBlocked = ledger.reserve({ task: 'transcribe', model: 'unit-model', passive: true, estimate: { inputTokens: 600_000, outputTokens: 0 }, now: day11 });
    assert.equal(passiveBlocked.ok, false);
    if (!passiveBlocked.ok) assert.equal(passiveBlocked.reason, 'monthly_limit');

    // Direct request starting strictly below $20 ($19.50 < $20.00) is allowed to complete (small overrun accepted).
    const directStart = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 600_000, outputTokens: 0 }, now: day11 });
    assert.equal(directStart.ok, true);
    // Continuation step of an already-started request is never interrupted mid-flight.
    const cont = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, continuation: true, estimate: { inputTokens: 100_000, outputTokens: 0 }, now: day11 });
    assert.equal(cont.ok, true);
    if (directStart.ok) ledger.settle(directStart.id, 'unit-model', { inputTokens: 600_000, outputTokens: 0 }, day11);
    if (cont.ok) ledger.release(cont.id, day11);

    // Now month is at $20.10 >= $20.00 -> any new direct request is blocked by monthly_limit (even with $1.40 left in daily limit!).
    const blocked = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 100_000, outputTokens: 0 }, now: day11 });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.reason, 'monthly_limit');
  });

  it('conservatively settles stale reservations on crash recovery and respects billing time zone', () => {
    assert.equal(budgetPeriod(Date.parse('2026-12-10T02:00:00Z'), 'America/Los_Angeles').day, '2026-12-09');
    assert.equal(budgetPeriod(Date.parse('2026-12-10T09:00:00Z'), 'America/Los_Angeles').day, '2026-12-10');

    const store = new Store(openDatabase(':memory:'));
    const clock = new FakeClock('2026-12-09T12:00:00Z');
    const ledger = new BudgetLedger(
      store,
      { dailyLimitUsd: 2, monthlyAlertUsd: 15, monthlyLimitUsd: 20, passiveDailyShare: 0.5, timeZone: 'UTC', reservationTtlMs: 60_000 },
      PRICING,
    );

    const r = ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, estimate: { inputTokens: 500_000, outputTokens: 0 }, now: clock.now() });
    assert.equal(r.ok, true);
    assert.equal(ledger.snapshot(clock.now()).activeReservations, 1);

    clock.advance(61_000);
    assert.equal(ledger.reconcileStale(clock.now()), 1);
    const snap = ledger.snapshot(clock.now());
    assert.equal(snap.activeReservations, 0);
    assert.equal(snap.daySpentMicros, usdToMicros(0.5));
  });
});
