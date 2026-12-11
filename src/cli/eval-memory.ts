import { readFileSync } from 'node:fs';
import { GeminiLlmAdapter } from '../ai/gemini.ts';
import { resolvePricingTable } from '../ai/models.ts';
import { SinoBridgeEngine } from '../app/engine.ts';
import { systemClock } from '../app/ports.ts';
import { openSharedBudget } from '../budget/shared.ts';
import { loadConfig } from '../config.ts';
import type { InboundMessage } from '../domain/types.ts';
import { openDatabase } from '../memory/database.ts';
import { Store } from '../memory/store.ts';
import { loadLocalEnv } from '../ops/env.ts';
import { createLogger } from '../ops/logger.ts';
import { FakeWhatsApp } from '../../test/fakes.ts';

// Paid, synthetic transport. The published fixture and answer key are also the input to this CLI.
const fixture = readFileSync(new URL('../../docs/FASE4_ENSAIO_MEMORIA.md', import.meta.url), 'utf8');
const cases = fixture.slice(fixture.indexOf('## Material sintético')).split(/^### /m).slice(1).map(section => ({
  name: section.split(/\r?\n/, 1)[0]!.trim(),
  rows: section.split(/\r?\n/).filter(l => l.startsWith('|')).map(l => l.split('|').slice(1,-1).map(s => s.trim())),
}));
const iceNumber = '5511999991111';
const ice = iceNumber + '@s.whatsapp.net';
loadLocalEnv();
const config = loadConfig({ ...process.env, AUTHORIZED_NUMBERS: iceNumber, ADMIN_NUMBERS: iceNumber,
  ICE_ID: iceNumber, FORWARD_BATCH_WINDOW_MS: '0', DM_DEFAULT_LANG: 'pt' });
const llm = new GeminiLlmAdapter({ timeZone: config.timeZone });
const { budget, db: billing } = openSharedBudget(config, resolvePricingTable(config.llm.pricing));
budget.reconcileStale(Date.now());
const initial = budget.snapshot(Date.now()).monthSpentMicros;
const store = new Store(openDatabase(':memory:'));
const wa = new FakeWhatsApp();
const log = createLogger({ level: 'info', logMessageContent: false });
const engine = new SinoBridgeEngine({ store, wa, llm, config, budget, clock: systemClock, log });
let seq = 0;
const send = (chatId: string, name: string, text: string, extra: Partial<InboundMessage> = {}) => engine.onMessage({
  chatId, chatType: chatId === ice ? 'direct' : 'group', chatName: name, messageId: 'fixture-' + ++seq,
  sender: { jid: ice }, senderName: 'ICE', timestamp: Date.now(), kind: 'text', text,
  mentions: [], isForwarded: false, fromMe: false, ...extra,
});
const reference = Date.parse('2026-12-11T12:00:00-03:00');
// Shift dates by whole days, preserving the local hours in the answer key.
const start = reference + Math.floor((Date.now() - reference) / 86_400_000) * 86_400_000;
try {
  for (const { name, rows } of cases) {
    const group = name + '@g.us';
    wa.groups.set(group, [{ jid: ice }]);
    await engine.auth.evaluateGroup(group, { chatName: name });
    // The synthetic roster includes ICE throughout the two days preceding the questions.
    store.setIcePresence(group, null, start);
    store.setIcePresence(group, iceNumber, start - 3 * 86_400_000);
    const records = rows.filter(r => r.length === 5 && /^\d+$/.test(r[0]!));
    for (const batch of new Set(records.map(r => r[0]))) {
      for (const [, id, when, by, text] of records.filter(r => r[0] === batch)) {
        const [day, hour] = when!.split(' ');
        const timestamp = start + Date.parse('2026-12-' + day!.slice(0,2) + 'T' + hour + ':00-03:00') - reference;
        const senderName = by!.split(' (')[0]!;
        await send(group, name, text!, { messageId: id!, timestamp, offline: true, senderName,
          sender: { jid: senderName === 'ICE' ? ice : senderName + '-' + name + '@lid' }, isForwarded: by!.includes('encaminhada') });
      }
      const result = await send(group, name, '@SinoBridge resuma as novidades');
      if (result.status !== 'replied') throw Error('Group request: ' + result.status);
      await engine.memory.idle();
      if (store.pendingMemories().includes(group)) throw Error('Pending consolidation: ' + name);
    }
  }
  for (const { name, rows } of cases) {
    for (const [question, expected, evidence] of rows.filter(r => r.length === 3 && r[0] !== 'Pergunta do leitor' && !r[0]!.startsWith('-'))) {
      const t = performance.now();
      const result = await send(ice, 'ICE', 'No grupo ' + name + ', ' + question + ' Responda brevemente em português.');
      if (result.status !== 'replied') throw Error('Private request: ' + result.status);
      const sources = result.sources.map(id => store.getMessage(id)?.waId).filter(id => id && /^[AB]\d+$/.test(id));
      console.log(JSON.stringify({ group: name, question, expected, evidence, answer: wa.sent.at(-1)?.text,
        sources, latencyMs: Math.round(performance.now() - t) }));
    }
  }
} finally {
  await engine.flushBatches();
  console.log(JSON.stringify({ accountedMicros: budget.snapshot(Date.now()).monthSpentMicros - initial }));
  store.db.close();
  billing.close();
}
