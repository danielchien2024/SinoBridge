import { transaction, type Db } from '../memory/database.ts';
import type { Store } from '../memory/store.ts';
import { costMicros, priceFor, usdToMicros, type PriceTable, type TokenUsage } from './pricing.ts';

export interface BudgetConfig {
  dailyLimitUsd: number;
  monthlyAlertUsd: number;
  monthlyLimitUsd: number;
  passiveDailyShare: number;
  timeZone: string;
  reservationTtlMs: number;
}

export type BudgetDenyReason = 'monthly_limit' | 'daily_limit' | 'passive_daily_limit';

export interface BudgetSnapshot {
  day: string;
  month: string;
  daySpentMicros: number;
  monthSpentMicros: number;
  passiveDaySpentMicros: number;
  dailyLimitMicros: number;
  monthlyAlertMicros: number;
  monthlyLimitMicros: number;
  passiveDailyLimitMicros: number;
  monthlyRemainingMicros: number;
  effectiveDailyRemainingMicros: number;
  activeReservations: number;
}

export interface ReserveInput {
  task: 'transcribe' | 'expand' | 'respond';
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
  monthlyAlertTriggered: boolean;
  snapshot: BudgetSnapshot;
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
 * - Monthly limit always overrides the daily limit.
 * - Passive work (background audio transcription) has its own daily sub-cap so it
 *   cannot starve interactive requests.
 * - Fails closed when a model has no configured price.
 */
export class BudgetLedger {
  private readonly store: Store;
  private readonly db: Db;
  private readonly cfg: BudgetConfig;
  private readonly pricing: PriceTable;

  constructor(store: Store, cfg: BudgetConfig, pricing: PriceTable) {
    this.store = store;
    this.db = store.db;
    this.cfg = cfg;
    this.pricing = pricing;
  }

  snapshot(now: number): BudgetSnapshot {
    const { day, month } = budgetPeriod(now, this.cfg.timeZone);
    return this.snapshotFor(day, month);
  }

  /** Total cumulative spend (settled + active reservations) across all dates in this ledger. */
  totalSpentMicros(): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros WHEN status = 'settled' THEN actual_micros ELSE 0 END), 0) AS total
         FROM budget_ledger`,
      )
      .get() as { total?: number } | undefined;
    return Number(row?.total ?? 0);
  }

  private snapshotFor(day: string, month: string): BudgetSnapshot {
    const sumSql = `SELECT
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros WHEN status = 'settled' THEN actual_micros ELSE 0 END), 0) AS total,
        COALESCE(SUM(CASE WHEN passive = 1 AND status = 'reserved' THEN reserved_micros WHEN passive = 1 AND status = 'settled' THEN actual_micros ELSE 0 END), 0) AS passive_total,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END), 0) AS active_res
      FROM budget_ledger`;

    const dayRow = this.db.prepare(`${sumSql} WHERE day = ?`).get(day) as Record<string, unknown>;
    const monthRow = this.db.prepare(`${sumSql} WHERE month = ?`).get(month) as Record<string, unknown>;

    const daySpentMicros = Number(dayRow['total'] ?? 0);
    const passiveDaySpentMicros = Number(dayRow['passive_total'] ?? 0);
    const monthSpentMicros = Number(monthRow['total'] ?? 0);
    const activeReservations = Number(monthRow['active_res'] ?? 0);

    const dailyLimitMicros = usdToMicros(this.cfg.dailyLimitUsd);
    const monthlyAlertMicros = usdToMicros(this.cfg.monthlyAlertUsd);
    const monthlyLimitMicros = usdToMicros(this.cfg.monthlyLimitUsd);
    const passiveDailyLimitMicros = Math.floor(dailyLimitMicros * this.cfg.passiveDailyShare);

    const monthlyRemainingMicros = Math.max(0, monthlyLimitMicros - monthSpentMicros);
    const dailyRemainingMicros = Math.max(0, dailyLimitMicros - daySpentMicros);
    // Monthly limit always overrides the daily limit.
    const effectiveDailyRemainingMicros = Math.min(dailyRemainingMicros, monthlyRemainingMicros);

    return {
      day,
      month,
      daySpentMicros,
      monthSpentMicros,
      passiveDaySpentMicros,
      dailyLimitMicros,
      monthlyAlertMicros,
      monthlyLimitMicros,
      passiveDailyLimitMicros,
      monthlyRemainingMicros,
      effectiveDailyRemainingMicros,
      activeReservations,
    };
  }

  /** Atomically checks caps and records a preventive reservation before an API call. */
  reserve(input: ReserveInput): ReserveResult {
    const price = priceFor(this.pricing, input.model);
    const reservedMicros = costMicros(price, input.estimate);
    const { day, month } = budgetPeriod(input.now, this.cfg.timeZone);

    return transaction(this.db, () => {
      const snap = this.snapshotFor(day, month);
      const isContinuation = input.continuation === true && !input.passive;

      if (!isContinuation) {
        if (input.passive) {
          // Passive background work stops strictly before touching direct-request headroom or caps.
          if (snap.monthSpentMicros >= snap.monthlyLimitMicros || snap.monthSpentMicros + reservedMicros > snap.monthlyLimitMicros) {
            return { ok: false, reason: 'monthly_limit', reservedMicros, snapshot: snap };
          }
          if (snap.daySpentMicros >= snap.dailyLimitMicros || snap.daySpentMicros + reservedMicros > snap.dailyLimitMicros) {
            return { ok: false, reason: 'daily_limit', reservedMicros, snapshot: snap };
          }
          if (snap.passiveDaySpentMicros + reservedMicros > snap.passiveDailyLimitMicros) {
            return { ok: false, reason: 'passive_daily_limit', reservedMicros, snapshot: snap };
          }
        } else {
          // Direct user requests: block once cap is already reached (monthly overrides daily).
          // A task starting strictly below the cap is allowed to complete even if its
          // worst-case estimate slightly exceeds the boundary; its reservation immediately
          // blocks subsequent concurrent tasks.
          if (snap.monthSpentMicros >= snap.monthlyLimitMicros) {
            return { ok: false, reason: 'monthly_limit', reservedMicros, snapshot: snap };
          }
          if (snap.daySpentMicros >= snap.dailyLimitMicros) {
            return { ok: false, reason: 'daily_limit', reservedMicros, snapshot: snap };
          }
        }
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

  /** Replaces a reservation with the actual billed token cost. Triggers monthly alert at most once per month. */
  settle(id: number, model: string, usage: TokenUsage, now: number): SettleResult {
    const price = priceFor(this.pricing, model);
    const actualMicros = costMicros(price, usage);

    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT day, month, status FROM budget_ledger WHERE id = ?').get(id) as
        | { day: string; month: string; status: string }
        | undefined;
      if (!row) {
        const snap = this.snapshot(now);
        return { actualMicros: 0, monthlyAlertTriggered: false, snapshot: snap };
      }
      if (row.status === 'reserved') {
        this.db
          .prepare(
            `UPDATE budget_ledger
             SET status = 'settled', actual_micros = ?, input_tokens = ?, output_tokens = ?, settled_at = ?
             WHERE id = ? AND status = 'reserved'`,
          )
          .run(actualMicros, usage.inputTokens, usage.outputTokens, now, id);
      }
      const snap = this.snapshotFor(row.day, row.month);
      const monthlyAlertTriggered =
        snap.monthSpentMicros >= snap.monthlyAlertMicros &&
        this.store.setKvOnce(`budget_alert:${row.month}`, String(snap.monthSpentMicros), now);
      return { actualMicros, monthlyAlertTriggered, snapshot: snap };
    });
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
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT day, month, status, reserved_micros FROM budget_ledger WHERE id = ?').get(id) as
        | { day: string; month: string; status: string; reserved_micros: number }
        | undefined;
      if (!row) return { actualMicros: 0, monthlyAlertTriggered: false, snapshot: this.snapshot(now) };
      const actualMicros = Number(row.reserved_micros);
      if (row.status === 'reserved') {
        this.db
          .prepare(
            `UPDATE budget_ledger SET status = 'settled', actual_micros = reserved_micros, settled_at = ?
             WHERE id = ? AND status = 'reserved'`,
          )
          .run(now, id);
      }
      const snap = this.snapshotFor(row.day, row.month);
      const monthlyAlertTriggered =
        snap.monthSpentMicros >= snap.monthlyAlertMicros &&
        this.store.setKvOnce(`budget_alert:${row.month}`, String(snap.monthSpentMicros), now);
      return { actualMicros, monthlyAlertTriggered, snapshot: snap };
    });
  }

  /**
   * Crash recovery: settles reservations older than reservationTtlMs at their reserved amount
   * so an abrupt crash during an in-flight API call never undercounts spend.
   */
  reconcileStale(now: number): number {
    const cutoff = now - this.cfg.reservationTtlMs;
    const r = this.db
      .prepare(
        `UPDATE budget_ledger SET status = 'settled', actual_micros = reserved_micros, settled_at = ?
         WHERE status = 'reserved' AND created_at < ?`,
      )
      .run(now, cutoff);
    return Number(r.changes);
  }
}
