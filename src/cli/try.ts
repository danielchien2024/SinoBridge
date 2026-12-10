import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { GeminiLlmAdapter } from '../ai/gemini.ts';
import { resolvePricingTable } from '../ai/models.ts';
import { SinoBridgeEngine } from '../app/engine.ts';
import { systemClock, type WhatsAppPort } from '../app/ports.ts';
import { BudgetLedger } from '../budget/ledger.ts';
import { microsToUsd } from '../budget/pricing.ts';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../memory/database.ts';
import { Store } from '../memory/store.ts';
import { loadLocalEnv } from '../ops/env.ts';
import { createLogger } from '../ops/logger.ts';

/**
 * Local interactive sandbox CLI for testing SinoBridgeEngine + real Gemini API
 * without connecting WhatsApp. Supports simulated group/DM messages and local audio files.
 */
async function main(): Promise<void> {
  loadLocalEnv();
  const cfg = loadConfig({
    AUTHORIZED_NUMBERS: process.env['AUTHORIZED_NUMBERS'] || '5511999991111',
    GEMINI_MODEL_SMART: process.env['GEMINI_MODEL_SMART'] || 'gemini-4-hydrogen',
    GEMINI_MODEL_TRANSCRIBE: process.env['GEMINI_MODEL_TRANSCRIBE'] || 'gemini-4-hydrogen',
    GEMINI_MODEL_EXPAND: process.env['GEMINI_MODEL_EXPAND'] || 'gemini-4-hydrogen',
    GEMINI_THINKING_LEVEL: process.env['GEMINI_THINKING_LEVEL'] || 'low',
    ...process.env,
  });

  if (!cfg.llm.hasApiKey) {
    console.error('GEMINI_API_KEY não configurada. Crie .env localmente a partir de .env.example.');
    process.exit(1);
  }

  const db = openDatabase(path.join(cfg.dataDir, 'phase2-sandbox.db'));
  const store = new Store(db);
  const pricing = resolvePricingTable(cfg.llm.pricing);
  const budget = new BudgetLedger(store, cfg.budget, pricing);
  const llm = new GeminiLlmAdapter({
    botName: cfg.botName,
    timeZone: cfg.timeZone,
    thinkingLevel: cfg.llm.thinkingLevel ? (cfg.llm.thinkingLevel.toUpperCase() as 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH') : null,
  });
  const log = createLogger({ level: cfg.logLevel, logMessageContent: cfg.logMessageContent });

  const localAudios = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let msgSeq = 1;

  const wa: WhatsAppPort = {
    getBotIdentity: () => ({ ids: new Set(['bot@s.whatsapp.net']), name: cfg.botName }),
    getGroupParticipants: async () => [
      { jid: 'bot@s.whatsapp.net' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    ],
    leaveGroup: async () => {},
    downloadAudio: async (ref) => localAudios.get(ref) ?? null,
    sendMessage: async (_chatId, text) => {
      console.log(`\n[SinoBridge] ${text}\n`);
      return { waId: `bot_${msgSeq++}` };
    },
    rejectCall: async () => true,
  };

  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config: cfg, clock: systemClock, log });
  engine.recover();

  const rl = readline.createInterface({ input, output });
  console.log('SinoBridge Sandbox (sem WhatsApp). Prefixos:');
  console.log('  wei: <msg>    (amigo chinês no grupo)');
  console.log('  eu: <msg>     (você no grupo — use @SinoBridge ou /t para acionar)');
  console.log('  dm: <msg>     (mensagem encaminhada no privado)');
  console.log('  audio: <path> (áudio encaminhado no privado)');
  console.log('  sair          (encerra)\n');

  try {
    for (;;) {
      const line = (await rl.question('> ')).trim();
      if (!line) continue;
      if (line === 'sair' || line === 'exit') break;

      const now = Date.now();
      const id = `cli_${now}_${msgSeq++}`;

      if (line.startsWith('audio:')) {
        const filePath = line.slice(6).trim();
        if (!fs.existsSync(filePath)) {
          console.log('Arquivo não encontrado.');
          continue;
        }
        const bytes = fs.readFileSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mimeType = ext === '.mp3' ? 'audio/mpeg' : ext === '.wav' ? 'audio/wav' : ext === '.m4a' ? 'audio/mp4' : 'audio/ogg';
        localAudios.set(id, { bytes, mimeType });
        await engine.onMessage({
          chatId: '5511999991111@s.whatsapp.net',
          chatType: 'direct',
          messageId: id,
          sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
          senderName: 'Você',
          timestamp: now,
          kind: 'audio',
          audio: { seconds: 30, mimeType, mediaRef: id },
          mentions: [],
          isForwarded: true,
          fromMe: false,
        });
      } else if (line.startsWith('dm:')) {
        await engine.onMessage({
          chatId: '5511999991111@s.whatsapp.net',
          chatType: 'direct',
          messageId: id,
          sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
          senderName: 'Você',
          timestamp: now,
          kind: 'text',
          text: line.slice(3).trim(),
          mentions: [],
          isForwarded: true,
          fromMe: false,
        });
      } else {
        const isWei = line.toLowerCase().startsWith('wei:');
        const body = line.replace(/^(wei|eu):/i, '').trim();
        const outcome = await engine.onMessage({
          chatId: 'sandbox@g.us',
          chatType: 'group',
          chatName: 'Sandbox BR-CN',
          messageId: id,
          sender: isWei
            ? { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' }
            : { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
          senderName: isWei ? 'Wei' : 'Você',
          timestamp: now,
          kind: 'text',
          text: body,
          mentions: body.includes(`@${cfg.botName}`) ? ['bot@s.whatsapp.net'] : [],
          isForwarded: false,
          fromMe: false,
        });
        if (outcome.status === 'stored_silent') console.log('(silêncio — mensagem salva na memória)');
      }
    }
  } finally {
    const snap = budget.snapshot(Date.now());
    console.log(`Consumo acumulado hoje: US$ ${microsToUsd(snap.daySpentMicros).toFixed(5)}`);
    rl.close();
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
