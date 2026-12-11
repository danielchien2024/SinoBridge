import { transaction, type Db } from '../memory/database.ts';
import { costMicros, priceFor, usdToMicros, type PriceTable, type TokenUsage } from './pricing.ts';

export interface BudgetConfig {
  timeZone: string;
}

export type BudgetDenyReason = 'monthly_limit';

export interface BudgetSnapshot {
  month: string;
  monthSpentMicros: number;
  monthlyLimitMicros: number;
  monthlyRemainingMicros: number;
  activeReservations: number;
}

export interface ReserveInput {
  task: 'transcribe' | 'expand' | 'respond' | 'consolidate';
  model: string;
  passive: boolean;
  /**
   * True when continuing an already-admitted direct request (e.g. respond after
   * on-demand transcription, or a bounded retry). Continuation steps are allowed
   * to complete so in-flight work is never interrupted mid-way, while still
   * recording spend accurately so new tasks stop once the cap is reached.
   */
  continuation?: boolean;
  estimate: TokenUsage;
  ref?: string;
  now: number;
}

export type ReserveResult =
  | { ok: true; id: number; reservedMicros: number; day: string; month: string }
  | { ok: false; reason: BudgetDenyReason; reservedMicros: number; snapshot: BudgetSnapshot };

export interface SettleResult {
  actualMicros: number;
}

/** Formats epoch ms into YYYY-MM-DD and YYYY-MM in the given IANA time zone. */
export function budgetPeriod(now: number, timeZone: string): { day: string; month: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return { day: `${y}-${m}-${d}`, month: `${y}-${m}` };
}

/**
 * Preventive, persistent spend controller backed by SQLite.
 * - Reserves estimated worst-case spend inside BEGIN IMMEDIATE before any LLM call.
 * - Fails closed when a model has no configured price.
 */
export class BudgetLedger {
  private readonly db: Db;
  private readonly cfg: BudgetConfig;
  private readonly pricing: PriceTable;

  constructor(db: Db, cfg: BudgetConfig, pricing: PriceTable) {
    this.db = db;
    this.cfg = cfg;
    this.pricing = pricing;
  }

  snapshot(now: number): BudgetSnapshot {
    return this.snapshotFor(budgetPeriod(now, this.cfg.timeZone).month);
  }

  private snapshotFor(month: string): BudgetSnapshot {
    const row = this.db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros ELSE actual_micros END), 0) AS spent,
        COUNT(*) FILTER (WHERE status = 'reserved') AS active
      FROM budget_ledger WHERE month = ? AND status <> 'released'`).get(month)!;
    const monthSpentMicros = Number(row.spent);
    const monthlyLimitMicros = usdToMicros(10);
    return { month, monthSpentMicros, monthlyLimitMicros, activeReservations: Number(row.active),
      monthlyRemainingMicros: Math.max(0, monthlyLimitMicros - monthSpentMicros) };
  }

  /** Atomically checks caps and records a preventive reservation before an API call. */
  reserve(input: ReserveInput): ReserveResult {
    const price = priceFor(this.pricing, input.model);
    const reservedMicros = costMicros(price, input.estimate);
    const { day, month } = budgetPeriod(input.now, this.cfg.timeZone);

    return transaction(this.db, () => {
      const snap = this.snapshotFor(month);
      if (!input.continuation && (!snap.monthlyRemainingMicros || reservedMicros > snap.monthlyRemainingMicros)) {
        return { ok: false, reason: 'monthly_limit', reservedMicros, snapshot: snap };
      }

      const r = this.db
        .prepare(
          `INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, ref)
           VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
        )
        .run(input.now, day, month, input.task, input.model, input.passive ? 1 : 0, reservedMicros, input.ref ?? null);

      return { ok: true, id: Number(r.lastInsertRowid), reservedMicros, day, month };
    });
  }

  /** Replaces a reservation with the actual billed token cost. */
  settle(id: number, model: string, usage: TokenUsage, now: number): SettleResult {
    const price = priceFor(this.pricing, model);
    const actualMicros = costMicros(price, usage);

    const result = this.db.prepare(
      `UPDATE budget_ledger SET status='settled', actual_micros=?, input_tokens=?, output_tokens=?, settled_at=?
       WHERE id=? AND status='reserved'`,
    ).run(actualMicros, usage.inputTokens, usage.outputTokens, now, id);
    return { actualMicros: result.changes ? actualMicros : 0 };
  }

  /** Releases a reservation when an error occurred before any billable API call was executed. */
  release(id: number, now: number): void {
    this.db
      .prepare(
        `UPDATE budget_ledger SET status = 'released', actual_micros = 0, settled_at = ?
         WHERE id = ? AND status = 'reserved'`,
      )
      .run(now, id);
  }

  /**
   * Conservatively settles a reservation at its reserved ceiling when an API call
   * failed ambiguously (e.g., timeout after sending request) so retries cannot bypass caps.
   */
  settleUnknown(id: number, now: number): SettleResult {
    const row = this.db.prepare(
      `UPDATE budget_ledger SET status='settled', actual_micros=reserved_micros, settled_at=?
       WHERE id=? AND status='reserved' RETURNING actual_micros`,
    ).get(now, id);
    return { actualMicros: Number(row?.actual_micros ?? 0) };
  }

  /**
   * Startup recovery (single-instance): conservatively settles every orphaned
   * 'reserved' entry at its reserved ceiling so a crash or fast restart never
   * undercounts spend or leaves reservations stuck.
   */
  reconcileStale(now: number): number {
    const r = this.db
      .prepare(
        `UPDATE budget_ledger SET status = 'settled', actual_micros = reserved_micros, settled_at = ?
         WHERE status = 'reserved'`,
      )
      .run(now);
    return Number(r.changes);
  }
}
