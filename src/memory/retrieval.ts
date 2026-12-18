import type { Config } from '../config.ts';
import { estimateTokens, fold } from '../domain/text.ts';
import type { Intent, StoredMessage } from '../domain/types.ts';
import { buildFtsQuery, extractTerms } from './search.ts';
import type { Store, StoredNote } from './store.ts';

const SEARCH_LIMIT = 20;

interface RetrievalInput {
  triggerMessage: StoredMessage;
  intent: Intent;
  targets?: readonly StoredMessage[];
  priorReply?: StoredMessage;
  notes?: readonly StoredNote[];
  terms: string[];
  ice?: { id: string; groups: ReadonlyMap<string, string>; named: readonly string[] };
  readable?: (m: StoredMessage) => boolean;
  expandedTerms?: readonly string[];
}

export function matchesTopic(text: string, terms: readonly string[]): boolean {
  const normalized = fold(text);
  return terms.some(term => normalized.includes(term));
}

function body(message: StoredMessage): string {
  return [message.mediaName, message.text, message.transcript, message.mediaExtract].filter(Boolean).join(' ');
}

/** Keep the evidence for each note even when the original itself does not need to be quoted. */
export function retrieveContext(store: Store, cfg: Config['retrieval'], input: RetrievalInput) {
  const { triggerMessage, intent, terms, targets = [], priorReply, ice } = input;
  const { chatId } = triggerMessage;
  const readable = input.readable ?? ((m: StoredMessage) => m.chatId === chatId);
  const target = targets[0];
  const history = intent !== 'translate';
  const picked = new Map<number, StoredMessage>();
  const evidence = new Set<number>();
  const memory: string[] = [];
  const groupNames: Record<string, string> = {};
  let estimatedTokens = 0;

  function add(m: StoredMessage | null, required = false) {
    if (!m || picked.has(m.id) || (!required && m.id === triggerMessage.id) || !readable(m)) return;
    const group = ice?.groups.get(m.chatId);
    const cost = 14 + estimateTokens(body(m)) + estimateTokens(group);
    if (!required && estimatedTokens + cost > cfg.contextTokenBudget) return;
    if (group) groupNames[m.chatId] = group;
    picked.set(m.id, m);
    estimatedTokens += cost;
    evidence.add(m.id);
    if (ice && m.isBot) {
      for (const id of store.requestByResponseMessage(m.id)?.sources ?? []) {
        if (store.getMessage(id)?.chatId !== chatId) evidence.add(id);
      }
    }
  }

  for (const m of targets) add(m, true);
  const prior = priorReply && store.requestByResponseMessage(priorReply.id);

  const markRelevance = (scope: string, notes: readonly StoredNote[]) =>
    notes.map(note => ({ scope, note, relevant: matchesTopic(note.text, terms) }));
  const notes = markRelevance(chatId, input.notes ?? []);
  const query = history ? buildFtsQuery(terms) : null;
  const hits = query && ice?.groups.size ? store.search([...ice.groups.keys()], query, SEARCH_LIMIT, {
    audience: ice.id, terms, since: triggerMessage.timestamp - 86_400_000,
  }) : [];
  const related = new Set(hits.map(m => m.chatId));
  if (ice && history) {
    for (const id of prior?.sources ?? []) {
      const origin = store.getMessage(id)?.chatId;
      if (origin && ice.groups.has(origin)) related.add(origin);
    }
    for (const scope of ice.groups.keys()) {
      const visible = store.memory(scope)?.notes.filter(note => note.audience === ice.id) ?? [];
      const candidates = markRelevance(scope, visible);
      if (ice.named.includes(scope) || candidates.some(n => n.relevant)) related.add(scope);
      if (related.has(scope)) notes.push(...candidates);
    }
  }

  // Protect the latest human update before a large memory or old sources can fill the prompt.
  const recent: StoredMessage[] = [];
  const recentLimit = history ? cfg.recentMessages : Math.min(cfg.recentMessages, 6);
  for (const id of [chatId, ...related]) {
    const window = store.recentBefore(id, triggerMessage.id, recentLimit, id === chatId ? undefined : ice?.id);
    add(window.findLast(m => !m.isBot) ?? null);
    recent.push(...window);
  }

  const originals: StoredMessage[] = [];
  notes.sort((a, b) => Number(b.relevant) - Number(a.relevant));
  for (const { scope, note, relevant } of notes) {
    const sources = note.sources.map(id => store.getMessage(id));
    if (!sources.every((m): m is StoredMessage => !!m && readable(m))) continue;
    const line = `[${ice?.groups.get(scope) ?? 'conversa'} #${note.sources.join(',#')}] ${note.text}`;
    const cost = estimateTokens(line);
    if (estimatedTokens + cost > cfg.contextTokenBudget) continue;
    memory.push(line);
    estimatedTokens += cost;
    for (const id of note.sources) evidence.add(id);
    if (history && relevant) originals.push(...sources);
  }

  if (priorReply) add(priorReply);
  if (prior?.targetMessageId) add(store.getMessage(prior.targetMessageId));
  if (target) {
    for (const m of store.neighbors(chatId, target.id, history ? 3 : 2)) add(m);
  }
  recent.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);
  for (const m of recent.slice(0, recentLimit)) add(m);
  for (const hit of hits) add(hit);
  for (const m of originals) add(m);
  // An explicit continuation can also require older originals from the previous reply.
  if (prior && (!ice || target)) {
    for (const id of prior.sources) add(store.getMessage(id));
  }

  if (history) {
    // Only quoted, previous and forwarded content adds terms beyond the request itself.
    const extra = targets.filter(m => m.id !== triggerMessage.id || m.isForwarded).flatMap(m => extractTerms(body(m)));
    if (input.expandedTerms) extra.push(...input.expandedTerms);
    const localQuery = extra.length ? buildFtsQuery([...terms, ...extra]) : query;
    if (localQuery) for (const m of store.search(chatId, localQuery, SEARCH_LIMIT)) add(m);
  }
  const messages = [...picked.values()].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
  return { messages, memory, groupNames, sourceIds: [...evidence], estimatedTokens };
}
