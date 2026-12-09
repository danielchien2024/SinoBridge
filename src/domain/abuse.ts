/** Simple, deterministic abuse controls (pure). */

export interface RateLimits {
  userCooldownMs: number;
  userMaxPerHour: number;
  chatMaxPerHour: number;
}

export interface RateState {
  now: number;
  lastUserRequestAt: number | null;
  userRequestsLastHour: number;
  chatRequestsLastHour: number;
}

export type RateDecision = { ok: true } | { ok: false; reason: 'user_cooldown' | 'user_hourly_limit' | 'chat_hourly_limit' };

export function checkRate(state: RateState, limits: RateLimits): RateDecision {
  if (state.lastUserRequestAt !== null && state.now - state.lastUserRequestAt < limits.userCooldownMs) {
    return { ok: false, reason: 'user_cooldown' };
  }
  if (state.userRequestsLastHour >= limits.userMaxPerHour) return { ok: false, reason: 'user_hourly_limit' };
  if (state.chatRequestsLastHour >= limits.chatMaxPerHour) return { ok: false, reason: 'chat_hourly_limit' };
  return { ok: true };
}
