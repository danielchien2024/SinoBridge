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
  | { ok: false; kind: 'llm_error'; error: string; retryable: boolean; possiblyBilled: boolean }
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
    const costMicros = budget.settle(reservation.id, reserveInput.model, output.usage, clock.now());
    work.costMicros += costMicros;
    return { ok: true, output, costMicros };
  } catch (err) {
    const retryable = err instanceof LlmError && err.retryable;
    const possiblyBilled = !(err instanceof LlmError) || err.possiblyBilled;
    if (possiblyBilled) work.costMicros += budget.settleUnknown(reservation.id, clock.now());
    else budget.release(reservation.id, clock.now());
    return { ok: false, kind: 'llm_error', error: err instanceof Error ? err.message : 'llm_error', retryable, possiblyBilled };
  }
}
