import type { Config } from '../config.ts';
import type { BudgetLedger } from '../budget/ledger.ts';
import { GEMINI_MODEL } from '../budget/pricing.ts';
import { estimateTokens } from '../domain/text.ts';
import type { StoredMessage } from '../domain/types.ts';
import type { Store, StoredNote } from '../memory/store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, LlmPort, Logger } from './ports.ts';
import { callPaid } from './paid-call.ts';

/** Durable watermarks live in SQLite. Only wakeups and the single running worker are in memory. */
export class MemoryWorker {
  private readonly deps: { store: Store; auth: AuthService; config: Config; llm: LlmPort; budget: BudgetLedger; clock: Clock; log: Logger; paused: () => boolean };
  private readonly queued = new Set<string>();
  private running: Promise<void> | null = null;

  constructor(deps: MemoryWorker['deps']) { this.deps = deps; }

  wake(scope?: string): void {
    if (this.deps.paused()) return;
    for (const key of scope ? [scope] : this.deps.store.pendingMemories()) this.queued.add(key);
    if (this.running || !this.queued.size) return;
    this.running = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      while (this.queued.size && !this.deps.paused()) {
        const key = this.queued.values().next().value!;
        this.queued.delete(key);
        try {
          if (await this.process(key)) this.queued.add(key);
        } catch (err) {
          this.deps.log.warn('memory.update_failed', { scope: key, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }).finally(() => {
      this.running = null;
      const next = this.queued.values().next().value;
      if (next) this.wake(next);
    });
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async process(scope: string): Promise<boolean> {
    const { store, auth, config, clock, budget, llm, log, paused } = this.deps;
    const state = store.memory(scope);
    if (!state || state.cursor >= state.wanted) return false;
    const personal = store.getChat(state.chatId)?.type === 'direct';
    const authorized = async () => !paused() && await auth.isChatAuthorized(state.chatId) &&
      (!personal || (scope === auth.iceMemoryScope && auth.isIce({ jid: state.chatId })));
    if (!await authorized()) return false;
    const delta = store.memoryDelta(scope, state.cursor, state.wanted, Math.max(1, config.retrieval.recentMessages));
    const messages: StoredMessage[] = [];
    let next = state.cursor;
    let inputTokens = 300 + estimateTokens(JSON.stringify(state.notes));
    for (const item of delta) {
      const cost =
        36 +
        estimateTokens(item.message.mediaName) +
        estimateTokens(item.message.text) +
        estimateTokens(item.message.transcript) +
        estimateTokens(item.message.mediaExtract);
      if (messages.length && inputTokens + cost > config.retrieval.contextTokenBudget) break;
      inputTokens += cost;
      next = item.seq;
      messages.push(auth.contextMessage(item.message));
    }
    if (!messages.length) {
      store.saveMemory(scope, state.cursor, state.wanted, state.notes);
      return false;
    }
    const model = GEMINI_MODEL;
    const maxOutputTokens = 4096;
    const start = clock.now();
    // An all-visible delta can produce private-readable notes again after ICE rejoins.
    // Keep older restricted notes in the group's memory but outside this generation.
    const ice = config.iceId;
    const shareable = !personal && !!ice && messages.every(m => store.wasVisible(m.id, ice));
    const selected = shareable ? state.notes.filter(n => n.audience === ice) : state.notes;
    const retained = shareable ? state.notes.filter(n => n.audience !== ice) : [];
    const previous = selected.map(({ text, sources }) => ({ text, sources }));
    const step = await callPaid(budget, clock, authorized, { admitted: false, costMicros: 0 }, {
      task: 'consolidate', model, passive: true, estimate: { inputTokens, outputTokens: maxOutputTokens },
      ref: 'memory:' + scope + ':' + next,
    }, () => llm.consolidate({ scope: personal ? 'private' : 'group', notes: previous, messages, model, maxOutputTokens }));
    if (!step.ok) {
      log.warn('memory.deferred', { scope, reason: step.kind });
      return false;
    }
    if (!await authorized()) return false;
    const valid = new Set([...messages.map(m => m.id), ...selected.flatMap(n => n.sources)]);
    const notes = step.output.notes ?? selected;
    if (!notes.every(n => n.text.trim() && n.sources.length && n.sources.every(id => valid.has(id)))) {
      log.warn('memory.invalid_sources', { scope });
      return false;
    }
    // A note rewritten from mixed-access inputs stays local even if the model omits one citation.
    const stored: StoredNote[] = step.output.notes === null ? state.notes : retained.concat(notes.map(({ text, sources }) => {
      const unchanged = selected.find(n => n.text === text && n.sources.length === sources.length &&
        sources.every(id => n.sources.includes(id)));
      return unchanged ?? (shareable ? { text, sources, audience: ice } : { text, sources });
    }));
    if (!store.saveMemory(scope, state.cursor, next, stored)) return false;
    log.info('memory.updated', { scope, cursor: next, notes: stored.length, latencyMs: clock.now() - start,
      ...step.output.usage, costMicros: step.costMicros });
    return next < state.wanted;
  }
}
