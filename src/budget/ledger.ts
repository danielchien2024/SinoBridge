import { DatabaseSync } from 'node:sqlite';
import { transaction } from '../memory/database.ts';
import { costMicros, priceFor, PRICING, usdToMicros, type PriceTable, type TokenUsage } from './pricing.ts';

const billingDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles', dateStyle: 'short' });

export const DEFAULT_MONTHLY_BUDGET_USD = 100;

export type BudgetDenyReason = 'monthly_limit';

export interface BudgetSnapshot {
  month: string;
  monthSpentMicros: number;
  /** Monthly ceiling in micro-dollars (0 means tracking only, no blocking). */
  monthlyLimitMicros: number;
  /** Remaining allowance in micro-dollars, or null when unlimited (`monthlyLimitMicros === 0`). */
  monthlyRemainingMicros: number | null;
  activeReservations: number;
}

export interface BudgetLedgerOptions {
  pricing?: PriceTable;
  monthlyBudgetUsd?: number;
}

export interface ReserveInput {
  task: 'transcribe' | 'expand' | 'respond' | 'consolidate' | 'extract_media' | 'select_media';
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

type ReserveResult =
  | { ok: true; id: number }
  | { ok: false; reason: BudgetDenyReason };

export class BudgetLedger {
  readonly db: DatabaseSync;
  private readonly pricing: PriceTable;
  private readonly monthlyLimitMicros: number;

  constructor(file: string, pricingOrOpts: PriceTable | BudgetLedgerOptions = PRICING) {
    const isOpts =
      typeof pricingOrOpts === 'object' &&
      pricingOrOpts !== null &&
      ('pricing' in pricingOrOpts || 'monthlyBudgetUsd' in pricingOrOpts) &&
      !Object.values(pricingOrOpts).some((v) => typeof v === 'object' && v !== null && 'inputPerMTok' in v);
    const opts = isOpts ? (pricingOrOpts as BudgetLedgerOptions) : { pricing: pricingOrOpts as PriceTable };
    this.pricing = opts.pricing ?? PRICING;
    const budgetUsd = opts.monthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD;
    this.monthlyLimitMicros = budgetUsd > 0 ? usdToMicros(budgetUsd) : 0;
    this.db = new DatabaseSync(file);
    // Hold the file lock until shutdown so recovery cannot settle another process's work.
    try {
      this.db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS budget_ledger (
          id INTEGER PRIMARY KEY,
          created_at INTEGER NOT NULL,
          day TEXT NOT NULL,
          month TEXT NOT NULL,
          task TEXT NOT NULL,
          model TEXT NOT NULL,
          passive INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
          reserved_micros INTEGER NOT NULL,
          actual_micros INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          thoughts_tokens INTEGER,
          audio_input_tokens INTEGER,
          ref TEXT,
          settled_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_budget_month ON budget_ledger (month);
        CREATE INDEX IF NOT EXISTS idx_budget_reserved ON budget_ledger (status, created_at) WHERE status = 'reserved';
      `);
      const cols = new Set(
        (this.db.prepare('PRAGMA table_info(budget_ledger)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      for (const col of ['thoughts_tokens', 'audio_input_tokens']) {
        if (!cols.has(col)) this.db.exec(`ALTER TABLE budget_ledger ADD COLUMN ${col} INTEGER`);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  snapshot(now: number): BudgetSnapshot {
    return this.snapshotFor(billingDate.format(now).slice(0, 7));
  }

  private snapshotFor(month: string): BudgetSnapshot {
    const row = this.db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros ELSE actual_micros END), 0) AS spent,
        COUNT(*) FILTER (WHERE status = 'reserved') AS active
      FROM budget_ledger WHERE month = ? AND status <> 'released'`).get(month)!;
    const monthSpentMicros = Number(row.spent);
    const monthlyLimitMicros = this.monthlyLimitMicros;
    return {
      month,
      monthSpentMicros,
      monthlyLimitMicros,
      activeReservations: Number(row.active),
      monthlyRemainingMicros: monthlyLimitMicros > 0 ? Math.max(0, monthlyLimitMicros - monthSpentMicros) : null,
    };
  }

  /** Atomically checks caps and records a preventive reservation before an API call. */
  reserve(input: ReserveInput): ReserveResult {
    const price = priceFor(this.pricing, input.model);
    const reservedMicros = costMicros(price, input.estimate);
    const day = billingDate.format(input.now);
    const month = day.slice(0, 7);

    return transaction(this.db, () => {
      const snap = this.snapshotFor(month);
      if (
        !input.continuation &&
        snap.monthlyLimitMicros > 0 &&
        ((snap.monthlyRemainingMicros ?? 0) === 0 || reservedMicros > (snap.monthlyRemainingMicros ?? 0))
      ) {
        return { ok: false, reason: 'monthly_limit' };
      }

      const r = this.db
        .prepare(
          `INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, ref)
           VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
        )
        .run(input.now, day, month, input.task, input.model, input.passive ? 1 : 0, reservedMicros, input.ref ?? null);

      return { ok: true, id: Number(r.lastInsertRowid) };
    });
  }

  /** Replaces a reservation with the actual billed token cost. */
  settle(id: number, model: string, usage: TokenUsage, now: number): number {
    const price = priceFor(this.pricing, model);
    const actualMicros = costMicros(price, usage);

    const result = this.db.prepare(
      `UPDATE budget_ledger
       SET status='settled', actual_micros=?, input_tokens=?, output_tokens=?,
           thoughts_tokens=?, audio_input_tokens=?, settled_at=?
       WHERE id=? AND status='reserved'`,
    ).run(actualMicros, usage.inputTokens, usage.outputTokens, usage.thoughtsTokens ?? null, usage.audioInputTokens ?? null, now, id);
    return result.changes ? actualMicros : 0;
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
  settleUnknown(id: number, now: number): number {
    const row = this.db.prepare(
      `UPDATE budget_ledger SET status='settled', actual_micros=reserved_micros, settled_at=?
       WHERE id=? AND status='reserved' RETURNING actual_micros`,
    ).get(now, id);
    return Number(row?.actual_micros ?? 0);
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
