import type { BudgetDenyReason, BudgetLedger, ReserveInput } from '../budget/ledger.ts';
import type { TokenUsage } from '../budget/pricing.ts';
import { LlmError, type Clock } from './ports.ts';

export interface PaidWork {
  admitted: boolean;
  costMicros: number;
}

export async function callPaid<T extends { usage: TokenUsage }>(
  budget: BudgetLedger,
  clock: Clock,
  authorized: () => Promise<boolean>,
  work: PaidWork,
  reserveInput: Omit<ReserveInput, 'now' | 'continuation'>,
  invoke: () => Promise<T>,
): Promise<
  | { ok: true; output: T; costMicros: number }
  | { ok: false; kind: 'unauthorized' }
  | { ok: false; kind: 'budget_denied'; reason: BudgetDenyReason }
  | { ok: false; kind: 'config_error'; reason: string }
  | { ok: false; kind: 'llm_error'; error: string; retryable: boolean; possiblyBilled: boolean; costMicros: number }
> {
  if (!(await authorized())) return { ok: false, kind: 'unauthorized' };

  let reservation;
  try {
    reservation = budget.reserve({ ...reserveInput, now: clock.now(), continuation: work.admitted });
  } catch (err) {
    return { ok: false, kind: 'config_error', reason: err instanceof Error ? err.message : 'pricing_error' };
  }
  if (!reservation.ok) return { ok: false, kind: 'budget_denied', reason: reservation.reason };

  work.admitted = true;
  try {
    const output = await invoke();
    const settled = budget.settle(reservation.id, reserveInput.model, output.usage, clock.now());
    work.costMicros += settled.actualMicros;
    return { ok: true, output, costMicros: settled.actualMicros };
  } catch (err) {
    const llmErr = err instanceof LlmError ? err : null;
    const possiblyBilled = llmErr ? llmErr.possiblyBilled : true;
    const retryable = llmErr ? llmErr.retryable : false;
    const costMicros = accountFailedCall(budget, reservation.id, err, clock.now());
    work.costMicros += costMicros;
    return { ok: false, kind: 'llm_error', error: err instanceof Error ? err.message : 'llm_error', retryable, possiblyBilled, costMicros };
  }
}


/** The provider can reject before billing or fail after accepting the request. */
export function accountFailedCall(budget: BudgetLedger, id: number, err: unknown, now: number): number {
  if (err instanceof LlmError && !err.possiblyBilled) {
    budget.release(id, now);
    return 0;
  }
  return budget.settleUnknown(id, now).actualMicros;
}
