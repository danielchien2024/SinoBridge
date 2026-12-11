import { estimateTokens } from '../domain/text.ts';
import type { Intent, StoredMessage } from '../domain/types.ts';
import { buildFtsQuery, extractTerms } from './search.ts';
import type { Store } from './store.ts';

export interface RetrievalConfig {
  recentMessages: number;
  maxRetrieved?: number;
  contextTokenBudget: number;
}

export interface RetrievalInput {
  chatId: string;
  triggerMessage: StoredMessage;
  intent: Intent;
  instruction: string;
  target: StoredMessage | null;
  /** Additional target messages when a forwarded burst is interpreted jointly. */
  extraTargets?: readonly StoredMessage[];
  /** Prior source message ids when continuing a previous bot reply. */
  memoryScope?: string;
  groupIds?: readonly string[];
  iceId?: string | null;
  readable?: (m: StoredMessage) => boolean;
  priorSourceIds?: readonly number[];
  /** Extra bilingual search terms (e.g., from query expansion) for cross-language recall. */
  expandedTerms?: readonly string[];
}

export interface RetrievedContext {
  /** Target message being translated/explained/transcribed, if any. */
  target: StoredMessage | null;
  /** Selected context messages in chronological order, strictly within the same chat and token budget. */
  messages: StoredMessage[];
  /** Traceable IDs of all stored messages included in the context (including target). */
  sourceIds: number[];
  memory: string[];
  groupNames: Record<string, string>;
  /** Estimated tokens consumed by the retrieved messages. */
  estimatedTokens: number;
  /** FTS query executed, if any (useful for observability/tests). */
  ftsQuery: string | null;
}

function messageBody(m: StoredMessage): string {
  const parts: string[] = [];
  if (m.text) parts.push(m.text);
  if (m.transcript) parts.push(m.transcript);
  return parts.join('\n');
}

function messageTokens(m: StoredMessage): number {
  // Small fixed header overhead per message (sender + timestamp + id tag).
  return 14 + estimateTokens(messageBody(m));
}

/**
 * Selective context retrieval scoped to a single chat:
 * 1. Target message (highest priority, always included if present) + its immediate neighbors.
 * 2. Prior sources when continuing a bot response.
 * 3. Recent chronological window before the trigger message (newest first so current decisions survive trimming).
 * 4. Lexical FTS hits filling remaining budget (Portuguese + 1+ char Chinese + cross-language expanded terms).
 * All candidates are deduplicated, strictly isolated to `chatId`, capped by `contextTokenBudget`,
 * and returned in chronological order with traceable `sourceIds`.
 */
export function retrieveContext(store: Store, cfg: RetrievalConfig, input: RetrievalInput): RetrievedContext {
  const { chatId, triggerMessage, intent, instruction, target } = input;
  const maxTokens = cfg.contextTokenBudget;

  // Ordered priority buckets: earlier buckets survive token budget trimming.
  const picked = new Map<number, StoredMessage>();
  let usedTokens = 0;

  const groups = new Set(input.groupIds);
  const readable = input.readable ?? ((m: StoredMessage) => m.chatId === chatId);
  const memory: string[] = [];
  const groupNames: Record<string, string> = {};
  const noteSources = new Set<number>();
  const tryAdd = (m: StoredMessage | null | undefined, force = false): boolean => {
    if (!m) return false;
    // Strict chat isolation invariant.
    if (!readable(m)) return false;
    if (picked.has(m.id)) return true;
    const cost = messageTokens(m);
    if (!force && usedTokens + cost > maxTokens) return false;
    picked.set(m.id, m);
    usedTokens += cost;
    return true;
  };

  // 1. Target message(s) always enter first (even if large, caller still needs them).
  if (target) tryAdd(target, true);
  if (input.extraTargets) {
    for (const extra of input.extraTargets) tryAdd(extra, true);
  }

  // 2. Immediate neighbors around the target (for implicit references / pronoun resolution).
  const neighborRadius = intent === 'translate' || intent === 'transcribe' ? 2 : 3;
  if (target) {
    for (const nb of store.neighbors(chatId, target.id, neighborRadius)) {
      if (nb.id !== triggerMessage.id) tryAdd(nb);
    }
  }

  // 3. Prior sources when continuing a bot reply.
  if (input.priorSourceIds) {
    for (const id of input.priorSourceIds) {
      const m = store.getMessage(id);
      tryAdd(m);
    }
  }

  const terms = extractTerms(instruction);
  const match = (body: string) => terms.filter(t => body.toLowerCase().includes(t.toLowerCase())).length;
  const localScope = input.memoryScope ?? (store.getChat(chatId)?.type === 'group' ? chatId : null);
  const scopes = localScope ? [localScope, ...groups] : [...groups];
  const namedGroups = new Set([...groups].filter(id => {
    const name = store.getChat(id)?.name;
    return name && instruction.toLowerCase().includes(name.toLowerCase());
  }));
  const notes = scopes.flatMap(scope => (store.memory(scope)?.notes ?? []).map(note => ({ scope, note })));
  notes.sort((a,b) => match(b.note.text) - match(a.note.text));
  for (const { scope, note } of notes) {
    if (groups.has(scope) && (note.audience !== input.iceId || !['ask','explain','continue'].includes(intent) ||
      (!namedGroups.has(scope) && !match(note.text)))) continue;
    if (!note.sources.every(id => { const m = store.getMessage(id); return m && readable(m); })) continue;
    const origin = groups.has(scope) ? store.getChat(scope)?.name ?? scope : 'conversa';
    const line = '[' + origin + ' #' + note.sources.join(',#') + '] ' + note.text;
    const cost = estimateTokens(line);
    if (usedTokens + cost > maxTokens) continue;
    memory.push(line);
    usedTokens += cost;
    for (const id of note.sources) noteSources.add(id);
  }

  const query = buildFtsQuery(terms);
  if (query && input.iceId && groups.size && ['ask', 'continue', 'explain'].includes(intent)) {
    const hits = store.search([...groups], query, cfg.maxRetrieved ?? 20, {
      audience: input.iceId, terms, since: triggerMessage.timestamp - 86_400_000,
    });
    for (const hit of hits) tryAdd(hit.message);
  }

  // 4. Recent chronological window first (newest first so recent state & revised decisions survive token trimming).
  const recentLimit = intent === 'translate' || intent === 'transcribe' ? Math.min(cfg.recentMessages, 6) : cfg.recentMessages;
  const recent = store.recentBefore(chatId, triggerMessage.id, recentLimit);
  for (let i = recent.length - 1; i >= 0; i--) {
    tryAdd(recent[i]);
  }

  // 5. Lexical search across older messages & transcripts within remaining budget (for ask / explain / continue).
  const maxRetrieved = cfg.maxRetrieved ?? 20;
  let ftsQuery: string | null = null;
  const wantsSearch = intent === 'ask' || intent === 'explain' || intent === 'continue';
  if (wantsSearch && maxRetrieved > 0) {
    const querySeed = [
      instruction,
      target ? messageBody(target) : '',
      ...(input.extraTargets ?? []).map(messageBody),
    ]
      .filter(Boolean)
      .join(' ');
    const terms = [...extractTerms(querySeed), ...(input.expandedTerms ?? [])];
    ftsQuery = buildFtsQuery(terms);
    if (ftsQuery) {
      for (const hit of store.search(chatId, ftsQuery, maxRetrieved)) {
        if (hit.message.id === triggerMessage.id) continue;
        if (!tryAdd(hit.message)) continue;
        // Include 1 neighbor before/after hits so older matches retain immediate conversational context.
        for (const nb of store.neighbors(chatId, hit.message.id, 1)) {
          if (nb.id !== triggerMessage.id) tryAdd(nb);
        }
      }
    }
  }

  const messages = [...picked.values()].sort((a, b) => (a.timestamp - b.timestamp) || (a.id - b.id));
  const evidenceIds = new Set([...messages.map(m => m.id), ...noteSources]);
  // Keep transitive group origins on private answers without accumulating the entire private history.
  for (const m of messages) {
    if (!m.isBot || !input.iceId || store.getChat(chatId)?.type !== 'direct') continue;
    for (const id of store.requestByResponseMessage(m.id)?.sources ?? []) {
      if (store.getMessage(id)?.chatId !== chatId) evidenceIds.add(id);
    }
  }
  const sourceIds = [...evidenceIds];
  for (const m of messages) if (groups.has(m.chatId)) groupNames[m.chatId] = store.getChat(m.chatId)?.name ?? m.chatId;

  return {
    target,
    messages, memory, groupNames,
    sourceIds,
    estimatedTokens: usedTokens,
    ftsQuery,
  };
}
