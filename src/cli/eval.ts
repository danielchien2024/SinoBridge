import fs from 'node:fs';
import path from 'node:path';
import { GeminiLlmAdapter, listAvailableGeminiModels } from '../ai/gemini.ts';
import { resolvePricingTable, STEADY_STATE_2027_PRICING, type GeminiThinkingLevel } from '../ai/models.ts';
import { PROMPT_VERSION } from '../ai/prompts.ts';
import { SinoBridgeEngine } from '../app/engine.ts';
import { systemClock, type WhatsAppPort } from '../app/ports.ts';
import { BudgetLedger } from '../budget/ledger.ts';
import { costMicros, effectiveMaxOutputTokens, microsToUsd, usdToMicros } from '../budget/pricing.ts';
import { loadConfig } from '../config.ts';
import { detectLang } from '../domain/text.ts';
import type { Lang, StoredMessage } from '../domain/types.ts';
import { openDatabase } from '../memory/database.ts';
import { buildFtsQuery, extractTerms } from '../memory/search.ts';
import { Store } from '../memory/store.ts';
import { loadLocalEnv } from '../ops/env.ts';
import { createLogger } from '../ops/logger.ts';
import { buildBusinessEvalCases, buildRespondEvalCases, buildRetrievalEvalCases } from './eval-suite.ts';

interface ModelStats {
  model: string;
  respondCases: number;
  respondHeuristicPass: number;
  langPass: number;
  truncatedCount: number;
  estimatedUsageCount: number;
  ragHits: number;
  ragTotal: number;
  audioCount: number;
  latenciesMs: number[];
  audioLatenciesMs: number[];
  inputTokens: number;
  audioInputTokens: number;
  outputTokens: number;
  costMicros: number;
  steady2027CostMicros: number;
  errors: string[];
  samples: Array<{
    id: string;
    category: string;
    desc: string;
    output: string;
    heuristicOk: boolean;
    langOk: boolean;
    truncated: boolean;
    latencyMs: number;
    inTok: number;
    outTok: number;
    costMicros: number;
  }>;
  ragSamples: Array<{ id: string; query: string; expandedTerms: string[]; hit: boolean; latencyMs: number }>;
  audioSamples: Array<{
    file: string;
    lang: string;
    transcript: string;
    interpretationLang: Lang;
    interpretation: string;
    transcribeMs: number;
    interpretMs: number;
    audioTokens: number;
    costMicros: number;
  }>;
}

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function mimeForExt(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  return 'audio/ogg';
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function avg(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

/** Runs an end-to-end SinoBridgeEngine check with real Gemini + real SQLite + real audio files. */
async function runE2EValidation(opts: {
  respondModel: string;
  transcribeModel: string;
  expandModel: string;
  audioDir: string;
  audioFiles: string[];
  pricing: ReturnType<typeof resolvePricingTable>;
  budget: BudgetLedger;
  maxCumulativeMicros: number;
  timeZone: string;
}): Promise<string[]> {
  const lines: string[] = [
    `## Validação Ponta a Ponta (SinoBridgeEngine real: respond=\`${opts.respondModel}\`, transcribe=\`${opts.transcribeModel}\`, expand=\`${opts.expandModel}\`)`,
    '',
  ];
  if (opts.budget.totalSpentMicros() >= opts.maxCumulativeMicros) {
    lines.push('Abortado: orçamento acumulado de avaliação atingido.');
    return lines;
  }

  const db = openDatabase(':memory:');
  const store = new Store(db);
  const cfg = loadConfig({
    NODE_ENV: 'test',
    AUTHORIZED_NUMBERS: '5511999991111',
    ADMIN_NUMBERS: '5511999991111',
    HISTORY_WINDOW_MESSAGES: '4',
    FORWARD_BATCH_WINDOW_MS: '0',
    AUDIO_TRANSCRIPTION: 'eager',
    GEMINI_MODEL_FAST: opts.expandModel,
    GEMINI_MODEL_SMART: opts.respondModel,
    GEMINI_MODEL_TRANSCRIBE: opts.transcribeModel,
    GEMINI_MODEL_EXPAND: opts.expandModel,
    GEMINI_MAX_OUTPUT_TOKENS: '1024',
    BUDGET_DAILY_LIMIT_USD: '2',
    BUDGET_MONTHLY_LIMIT_USD: '20',
  });

  // Share the persistent cumulative eval ledger so E2E spend counts toward the US$ 2 cap.
  const llm = new GeminiLlmAdapter({ timeZone: opts.timeZone });
  const log = createLogger({ level: 'warn', logMessageContent: false });
  const localAudios = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  const sent: Array<{ chatId: string; text: string; waId: string }> = [];
  let seq = 1;

  const wa: WhatsAppPort = {
    getBotIdentity: () => ({ ids: new Set(['bot@s.whatsapp.net']), name: 'SinoBridge' }),
    getGroupParticipants: async () => [
      { jid: 'bot@s.whatsapp.net' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    ],
    leaveGroup: async () => {},
    downloadAudio: async (ref) => localAudios.get(ref) ?? null,
    sendMessage: async (chatId, text) => {
      const waId = `bot_${seq++}`;
      sent.push({ chatId, text, waId });
      return { waId };
    },
    rejectCall: async () => true,
  };

  const engine = new SinoBridgeEngine({
    store,
    wa,
    llm,
    budget: opts.budget,
    config: { ...cfg, llm: { ...cfg.llm, pricing: opts.pricing } },
    clock: systemClock,
    log,
  });

  const groupId = 'e2e@g.us';
  const dmId = '5511999991111@s.whatsapp.net';
  const baseTs = Date.now() - 60_000;
  const audioMeta: Array<{ waId: string; file: string; lang: string; transcript: string }> = [];

  // 1. Ingest both real audios passively (no mention -> silence).
  for (let i = 0; i < opts.audioFiles.length; i++) {
    const file = opts.audioFiles[i]!;
    const bytes = fs.readFileSync(path.join(opts.audioDir, file));
    const mimeType = mimeForExt(file);
    const ref = `e2e_audio_${i}`;
    const waId = `aud_${i}`;
    localAudios.set(ref, { bytes, mimeType });
    const res = await engine.onMessage({
      chatId: groupId,
      chatType: 'group',
      chatName: 'Amigos BR-CN',
      messageId: waId,
      sender:
        i === 0
          ? { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }
          : { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
      senderName: i === 0 ? 'Daniel' : 'Wei',
      timestamp: baseTs + i * 1000,
      kind: 'audio',
      audio: { seconds: Math.max(5, Math.round(bytes.byteLength / 2000)), mimeType, mediaRef: ref },
      mentions: [],
      isForwarded: false,
      fromMe: false,
    });
    lines.push(`- Ingestão passiva \`${file}\`: \`${res.status}\` (esperado: \`stored_silent\`)`);
  }

  // 2. Drain passive queue (single-pass transcription) and verify media_ref cleared.
  const drained = await engine.drainTranscriptions();
  lines.push(`- Transcrições passivas concluídas: **${drained}/${opts.audioFiles.length}**`);
  for (let i = 0; i < opts.audioFiles.length; i++) {
    const m = store.getMessageByWaId(groupId, `aud_${i}`);
    audioMeta.push({
      waId: `aud_${i}`,
      file: opts.audioFiles[i]!,
      lang: m?.transcriptLang ?? 'und',
      transcript: m?.transcript ?? '(falhou)',
    });
    lines.push(`  - \`${opts.audioFiles[i]}\` (lang=\`${m?.transcriptLang}\`, media_ref=\`${m?.mediaRef}\`): "${m?.transcript}"`);
  }

  // 3. Pure /transcrever reuses transcript at 0 extra tokens.
  if (audioMeta[0]) {
    const trReq = await engine.onMessage({
      chatId: groupId,
      chatType: 'group',
      chatName: 'Amigos BR-CN',
      messageId: 'req_verbatim',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      senderName: 'Daniel',
      timestamp: baseTs + 5000,
      kind: 'text',
      text: '/transcrever',
      quoted: { messageId: audioMeta[0].waId },
      mentions: [],
      isForwarded: false,
      fromMe: false,
    });
    lines.push(
      `- Reuso via \`/transcrever\` (\`${audioMeta[0].file}\`): status=\`${trReq.status}\`, custo=\`${trReq.status === 'replied' ? trReq.costMicros : -1} µ$\` (esperado: 0)`,
    );
  }

  // 4. Forward exact same Chinese (or second) audio into DM -> SHA-256 hash dedup (0 transcription cost) + contextual DM explanation in pt-BR.
  const zhAudio = audioMeta.find((a) => a.lang === 'zh') ?? audioMeta[0];
  if (zhAudio) {
    const spentBeforeDm = opts.budget.totalSpentMicros();
    const bytes = fs.readFileSync(path.join(opts.audioDir, zhAudio.file));
    localAudios.set('dm_dup_ref', { bytes, mimeType: mimeForExt(zhAudio.file) });
    const dmRes = await engine.onMessage({
      chatId: dmId,
      chatType: 'direct',
      messageId: 'dm_fwd_aud',
      sender: { jid: dmId, phone: '5511999991111' },
      senderName: 'Daniel',
      timestamp: baseTs + 8000,
      kind: 'audio',
      audio: { seconds: 15, mimeType: mimeForExt(zhAudio.file), mediaRef: 'dm_dup_ref' },
      mentions: [],
      isForwarded: true,
      fromMe: false,
    });
    const dmMsg = store.getMessageByWaId(dmId, 'dm_fwd_aud');
    const dmDelta = opts.budget.totalSpentMicros() - spentBeforeDm;
    lines.push(
      `- Encaminhamento do mesmo áudio no privado (\`${zhAudio.file}\`): status=\`${dmRes.status}\`, lang=\`${dmRes.status === 'replied' ? dmRes.responseLang : '?'}\`, perfil_sender=\`${JSON.stringify(store.getProfile(dmId))}\`, media_ref=\`${dmMsg?.mediaRef}\`, delta=\$ ${microsToUsd(dmDelta).toFixed(5)}`,
    );
    lines.push(`  > ${sent.at(-1)?.text.replace(/\n/g, '\n  > ') ?? '(sem resposta)'}`);
  }

  // 5. Push audios outside the recent window (HISTORY_WINDOW_MESSAGES=4) with filler messages,
  // then run cross-language follow-up questions requiring expandQuery + FTS5 retrieval!
  const fillers = [
    'Pessoal, alguém sabe se vai chover amanhã em São Paulo?',
    '今天天气挺凉快的，记得多穿点。',
    'Acabei de chegar no escritório, vou pegar um café.',
    '好的，我下午也在公司。',
    'Beleza, nos falamos mais tarde então!',
    '没问题，回头聊。',
  ];
  for (let i = 0; i < fillers.length; i++) {
    await engine.onMessage({
      chatId: groupId,
      chatType: 'group',
      chatName: 'Amigos BR-CN',
      messageId: `filler_${i}`,
      sender:
        i % 2 === 0
          ? { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }
          : { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
      senderName: i % 2 === 0 ? 'Daniel' : 'Wei',
      timestamp: baseTs + 15_000 + i * 1000,
      kind: 'text',
      text: fillers[i]!,
      mentions: [],
      isForwarded: false,
      fromMe: false,
    });
  }

  // Cross-language follow-up in PT asking about what was said in the ZH audio (now outside recent window!).
  if (zhAudio) {
    const askPt = await engine.onMessage({
      chatId: groupId,
      chatType: 'group',
      chatName: 'Amigos BR-CN',
      messageId: 'e2e_ask_zh_audio',
      sender: { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      senderName: 'Daniel',
      timestamp: baseTs + 30_000,
      kind: 'text',
      text: '@SinoBridge o que o Wei falou no áudio sobre a Débora?',
      mentions: ['bot@s.whatsapp.net'],
      isForwarded: false,
      fromMe: false,
    });
    const zhStoredId = store.getMessageByWaId(groupId, zhAudio.waId)?.id ?? -1;
    const hitAudio = askPt.status === 'replied' && askPt.sources.includes(zhStoredId);
    lines.push(
      `- Pergunta posterior em PT sobre o áudio ZH (fora da janela recente): status=\`${askPt.status}\`, áudio_recuperado_em_sources=\`${hitAudio}\`, sources=\`${askPt.status === 'replied' ? JSON.stringify(askPt.sources) : '[]'}\``,
    );
    lines.push(`  > ${sent.at(-1)?.text.replace(/\n/g, '\n  > ') ?? '(sem resposta)'}`);
  }

  const ptAudio = audioMeta.find((a) => a.lang === 'pt');
  if (ptAudio) {
    const askZh = await engine.onMessage({
      chatId: groupId,
      chatType: 'group',
      chatName: 'Amigos BR-CN',
      messageId: 'e2e_ask_pt_audio',
      sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
      senderName: 'Wei',
      timestamp: baseTs + 35_000,
      kind: 'text',
      text: '@SinoBridge Daniel刚才发的那条语音说了什么？产品文件发了吗？',
      mentions: ['bot@s.whatsapp.net'],
      isForwarded: false,
      fromMe: false,
    });
    const ptStoredId = store.getMessageByWaId(groupId, ptAudio.waId)?.id ?? -1;
    const hitAudio = askZh.status === 'replied' && askZh.sources.includes(ptStoredId);
    lines.push(
      `- Pergunta posterior em ZH sobre o áudio PT (fora da janela recente): status=\`${askZh.status}\`, áudio_recuperado_em_sources=\`${hitAudio}\`, sources=\`${askZh.status === 'replied' ? JSON.stringify(askZh.sources) : '[]'}\``,
    );
    lines.push(`  > ${sent.at(-1)?.text.replace(/\n/g, '\n  > ') ?? '(sem resposta)'}`);
  }

  db.close();
  return lines;
}

/** Compares LOW, MEDIUM and HIGH thinking levels on a single model across representative business scenarios. */
async function runThinkingEval(opts: {
  model: string;
  levels: readonly GeminiThinkingLevel[];
  pricing: ReturnType<typeof resolvePricingTable>;
  budget: BudgetLedger;
  maxCumulativeMicros: number;
  timeZone: string;
}): Promise<string[]> {
  const cases = buildBusinessEvalCases();
  const lines: string[] = [
    `# SinoBridge — Avaliação de Thinking Levels (\`${opts.model}\`, ${new Date().toISOString()})`,
    '',
    `Prompt version: \`${PROMPT_VERSION}\` · Cenários empresariais: ${cases.length}`,
    '',
    '| Thinking | Idioma | Lat. avg / p95 | Chars avg | Tokens in | Visível out | Thinking tok | Total out | Custo (USD) | Trunc |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  const byCase = new Map<
    string,
    { desc: string; category: string; outputs: Record<string, { text: string; ms: number; chars: number; visibleOut: number; thoughts: number; cost: number; truncated: boolean }> }
  >();
  for (const c of cases) byCase.set(c.id, { desc: c.description, category: c.category, outputs: {} });

  for (const level of opts.levels) {
    if (opts.budget.totalSpentMicros() >= opts.maxCumulativeMicros) break;
    const adapter = new GeminiLlmAdapter({ timeZone: opts.timeZone, thinkingLevel: level, timeoutMs: 120_000 });
    let langOkCount = 0;
    let totalIn = 0;
    let totalOut = 0;
    let totalThoughts = 0;
    let totalCost = 0;
    let truncCount = 0;
    const latencies: number[] = [];
    const charLengths: number[] = [];

    for (const c of cases) {
      if (opts.budget.totalSpentMicros() >= opts.maxCumulativeMicros) break;
      const maxOut = effectiveMaxOutputTokens('respond', 1536, level.toLowerCase() as 'low' | 'medium' | 'high');
      const res = opts.budget.reserve({
        task: 'respond',
        model: opts.model,
        passive: false,
        estimate: { inputTokens: 1500, outputTokens: maxOut },
        ref: `think:${opts.model}:${level}:${c.id}`,
        now: Date.now(),
      });
      if (!res.ok) break;
      const t0 = performance.now();
      try {
        const out = await adapter.respond({ ...c.input, model: opts.model, maxOutputTokens: maxOut });
        const ms = Math.round(performance.now() - t0);
        const settled = opts.budget.settle(res.id, opts.model, out.usage, Date.now());
        const thoughts = out.usage.thoughtsTokens ?? 0;
        const visibleOut = Math.max(0, out.usage.outputTokens - thoughts);

        latencies.push(ms);
        charLengths.push(out.text.length);
        totalIn += out.usage.inputTokens;
        totalOut += out.usage.outputTokens;
        totalThoughts += thoughts;
        totalCost += settled.actualMicros;
        if (detectLang(out.text) === c.expectedLang) langOkCount++;
        if (out.truncated) truncCount++;

        byCase.get(c.id)!.outputs[level] = {
          text: out.text,
          ms,
          chars: out.text.length,
          visibleOut,
          thoughts,
          cost: settled.actualMicros,
          truncated: out.truncated === true,
        };
      } catch (err) {
        opts.budget.settleUnknown(res.id, Date.now());
        byCase.get(c.id)!.outputs[level] = {
          text: `(erro: ${err instanceof Error ? err.message : String(err)})`,
          ms: Math.round(performance.now() - t0),
          chars: 0,
          visibleOut: 0,
          thoughts: 0,
          cost: 0,
          truncated: false,
        };
      }
    }

    const totalVisible = Math.max(0, totalOut - totalThoughts);
    const row = `| \`${level}\` | ${langOkCount}/${cases.length} | ${avg(latencies)} / ${percentile(latencies, 95)} ms | ${avg(charLengths)} | ${totalIn} | ${totalVisible} | ${totalThoughts} | ${totalOut} | $${microsToUsd(totalCost).toFixed(5)} | ${truncCount} |`;
    lines.push(row);
    console.log(row);
  }

  for (const [id, entry] of byCase) {
    lines.push('', `## ${id} (${entry.category})`, `_${entry.desc}_`, '');
    for (const level of opts.levels) {
      const o = entry.outputs[level];
      if (!o) continue;
      lines.push(
        `### ${level} — ${o.ms}ms · ${o.chars} chars · vis=${o.visibleOut} tok · think=${o.thoughts} tok · $${microsToUsd(o.cost).toFixed(5)}${o.truncated ? ' · TRUNCATED' : ''}`,
        `> ${o.text.replace(/\n/g, '\n> ')}`,
        '',
      );
    }
  }

  return lines;
}

async function main(): Promise<void> {
  loadLocalEnv();
  const cfg = loadConfig(process.env);
  if (!cfg.llm.hasApiKey) {
    console.error('GEMINI_API_KEY não encontrada. Configure localmente em .env (nunca versione ou cole no chat).');
    process.exit(1);
  }

  if (hasFlag('list-models')) {
    const available = await listAvailableGeminiModels();
    console.log('Modelos Gemini disponíveis para esta chave:');
    for (const m of available) console.log(`- ${m}`);
    return;
  }

  const pricing = resolvePricingTable(cfg.llm.pricing);
  const maxUsd = Number(parseArg('max-usd') ?? '2');
  const maxCumulativeMicros = usdToMicros(maxUsd);
  const audioDir = parseArg('audio-dir') ?? path.join(cfg.dataDir, 'audio-samples');
  const e2eArg = parseArg('e2e');
  const thinkingModelArg = parseArg('thinking-eval');

  const evalDbPath = path.join(cfg.dataDir, 'phase2-eval.db');
  const db = openDatabase(evalDbPath);
  const store = new Store(db);
  const budget = new BudgetLedger(
    store,
    {
      dailyLimitUsd: maxUsd,
      monthlyAlertUsd: maxUsd,
      monthlyLimitUsd: maxUsd,
      passiveDailyShare: 1,
      timeZone: cfg.budget.timeZone,
      reservationTtlMs: cfg.budget.reservationTtlMs,
    },
    pricing,
  );

  const alreadySpent = budget.totalSpentMicros();
  if (alreadySpent >= maxCumulativeMicros) {
    console.error(
      `Orçamento acumulado de avaliação já atingido: US$ ${microsToUsd(alreadySpent).toFixed(5)} / US$ ${maxUsd.toFixed(2)}.`,
    );
    db.close();
    process.exit(1);
  }

  if (thinkingModelArg) {
    console.log(
      `SinoBridge Thinking Eval | model=${thinkingModelArg} | prompt=${PROMPT_VERSION} | gasto prévio=$${microsToUsd(alreadySpent).toFixed(5)} | teto acumulado=$${maxUsd.toFixed(2)}`,
    );
    const thinkLines = await runThinkingEval({
      model: thinkingModelArg,
      levels: ['LOW', 'MEDIUM', 'HIGH'],
      pricing,
      budget,
      maxCumulativeMicros,
      timeZone: cfg.timeZone,
    });
    const totalAfter = budget.totalSpentMicros();
    const runDelta = totalAfter - alreadySpent;
    thinkLines.push(
      '---',
      `**Consumo desta execução:** US$ ${microsToUsd(runDelta).toFixed(5)}`,
      `**Consumo acumulado total da Fase 2:** US$ ${microsToUsd(totalAfter).toFixed(5)} / US$ ${maxUsd.toFixed(2)}`,
    );
    const reportPath = path.join(cfg.dataDir, 'phase2-thinking-report.md');
    fs.writeFileSync(reportPath, thinkLines.join('\n'), 'utf8');
    console.log(`\nRelatório salvo em: ${reportPath}`);
    console.log(`Consumo desta execução: US$ ${microsToUsd(runDelta).toFixed(5)} | Acumulado Fase 2: US$ ${microsToUsd(totalAfter).toFixed(5)} / US$ ${maxUsd.toFixed(2)}`);
    db.close();
    return;
  }

  let candidateModels = (parseArg('models') ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  if (candidateModels.length === 0 && !e2eArg) {
    const available = await listAvailableGeminiModels();
    const preferredOrder = [
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
      'gemini-3.8-flash',
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ];
    candidateModels = preferredOrder.filter((m) => available.includes(m) && pricing[m] !== undefined);
    if (candidateModels.length === 0) {
      console.error('Nenhum modelo candidato encontrado com preço configurado. Disponíveis:', available.join(', '));
      db.close();
      process.exit(1);
    }
  }

  const adapter = new GeminiLlmAdapter({ timeZone: cfg.timeZone });
  const respondCases = buildRespondEvalCases();
  const ragCases = buildRetrievalEvalCases();
  const audioFiles = fs.existsSync(audioDir)
    ? fs
        .readdirSync(audioDir)
        .filter((f) => /\.(ogg|opus|mp3|wav|m4a)$/i.test(f))
        .sort()
    : [];

  console.log(
    `SinoBridge Phase 2 Eval | prompt=${PROMPT_VERSION} | gasto prévio=$${microsToUsd(alreadySpent).toFixed(5)} | teto acumulado=$${maxUsd.toFixed(2)}`,
  );
  console.log(`Modelos: ${candidateModels.join(', ') || '(somente E2E)'} | casos=${respondCases.length} | rag=${ragCases.length} | áudios=${audioFiles.length}`);

  const results: ModelStats[] = [];

  for (const model of candidateModels) {
    if (budget.totalSpentMicros() >= maxCumulativeMicros) {
      console.warn(`Parando antes de ${model}: orçamento acumulado atingido.`);
      break;
    }
    if (!pricing[model]) {
      console.warn(`Pulando ${model}: sem preço configurado.`);
      continue;
    }
    const stats: ModelStats = {
      model,
      respondCases: respondCases.length,
      respondHeuristicPass: 0,
      langPass: 0,
      truncatedCount: 0,
      estimatedUsageCount: 0,
      ragHits: 0,
      ragTotal: ragCases.length,
      audioCount: 0,
      latenciesMs: [],
      audioLatenciesMs: [],
      inputTokens: 0,
      audioInputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      steady2027CostMicros: 0,
      errors: [],
      samples: [],
      ragSamples: [],
      audioSamples: [],
    };
    const p2027 = STEADY_STATE_2027_PRICING[model] ?? pricing[model]!;

    // 1. Contextual comprehension, explicit overrides, ambiguity & anti-hallucination
    for (const c of respondCases) {
      if (budget.totalSpentMicros() >= maxCumulativeMicros) {
        stats.errors.push(`${c.id}: cumulative_budget_reached`);
        break;
      }
      const respondMaxOut = effectiveMaxOutputTokens('respond', 1024, null);
      const res = budget.reserve({
        task: 'respond',
        model,
        passive: false,
        estimate: { inputTokens: 1200, outputTokens: respondMaxOut },
        ref: `eval:${model}:${c.id}`,
        now: Date.now(),
      });
      if (!res.ok) {
        stats.errors.push(`${c.id}: budget ${res.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.respond({ ...c.input, model, maxOutputTokens: respondMaxOut });
        const latencyMs = Math.round(performance.now() - t0);
        const settled = budget.settle(res.id, model, out.usage, Date.now());
        stats.latenciesMs.push(latencyMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settled.actualMicros;
        stats.steady2027CostMicros += costMicros(p2027, out.usage);
        if (out.truncated) stats.truncatedCount++;
        if (out.usageEstimated) stats.estimatedUsageCount++;

        const langOk = detectLang(out.text) === c.expectedLang;
        if (langOk) stats.langPass++;
        const lower = out.text.toLowerCase();
        const mentionOk = !c.mustMentionAny || c.mustMentionAny.some((kw) => lower.includes(kw.toLowerCase()));
        const forbidOk = !c.mustNotMention || !c.mustNotMention.some((kw) => lower.includes(kw.toLowerCase()));
        const heuristicOk = langOk && mentionOk && forbidOk;
        if (heuristicOk) stats.respondHeuristicPass++;

        stats.samples.push({
          id: c.id,
          category: c.category,
          desc: c.description,
          output: out.text,
          heuristicOk,
          langOk,
          truncated: out.truncated === true,
          latencyMs,
          inTok: out.usage.inputTokens,
          outTok: out.usage.outputTokens,
          costMicros: settled.actualMicros,
        });
      } catch (err) {
        budget.settleUnknown(res.id, Date.now());
        stats.errors.push(`${c.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Cross-language retrieval via expandQuery + SQLite FTS5
    const memStore = new Store(openDatabase(':memory:'));
    memStore.ensureChat('rag@g.us', 'group', 'RAG', 1000);
    for (const [idx, h] of (ragCases[0]?.history ?? []).entries()) {
      memStore.insertMessage(
        {
          chatId: 'rag@g.us',
          waId: h.waId,
          senderId: h.sender,
          senderName: h.sender,
          timestamp: 1000 + idx * 1000,
          kind: 'text',
          text: h.text,
          lang: h.lang,
          quotedWaId: null,
          quotedText: null,
          isBot: false,
          isForwarded: false,
          audioSeconds: null,
          mediaRef: null,
          transcriptStatus: 'none',
        },
        1000 + idx * 1000,
      );
    }

    for (const rc of ragCases) {
      if (budget.totalSpentMicros() >= maxCumulativeMicros) {
        stats.errors.push(`${rc.id}: cumulative_budget_reached`);
        break;
      }
      const expandMaxOut = effectiveMaxOutputTokens('expand', 1024, null);
      const res = budget.reserve({
        task: 'expand',
        model,
        passive: false,
        estimate: { inputTokens: 300, outputTokens: expandMaxOut },
        ref: `eval-rag:${model}:${rc.id}`,
        now: Date.now(),
      });
      if (!res.ok) {
        stats.errors.push(`${rc.id}: budget ${res.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.expandQuery({ text: rc.query, lang: rc.queryLang, model, maxOutputTokens: expandMaxOut });
        const latencyMs = Math.round(performance.now() - t0);
        const settled = budget.settle(res.id, model, out.usage, Date.now());
        stats.latenciesMs.push(latencyMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settled.actualMicros;
        stats.steady2027CostMicros += costMicros(p2027, out.usage);
        if (out.usageEstimated) stats.estimatedUsageCount++;

        const q = buildFtsQuery([...extractTerms(rc.query), ...out.terms]);
        const hits = q ? memStore.search('rag@g.us', q, 3) : [];
        const hit = hits.some((h) => h.message.waId === rc.expectedWaId);
        if (hit) stats.ragHits++;
        stats.ragSamples.push({ id: rc.id, query: rc.query, expandedTerms: out.terms, hit, latencyMs });
      } catch (err) {
        budget.settleUnknown(res.id, Date.now());
        stats.errors.push(`${rc.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. Real audio transcription + contextual interpretation
    for (const file of audioFiles) {
      if (budget.totalSpentMicros() >= maxCumulativeMicros) {
        stats.errors.push(`${file}: cumulative_budget_reached`);
        break;
      }
      const bytes = fs.readFileSync(path.join(audioDir, file));
      const resT = budget.reserve({
        task: 'transcribe',
        model,
        passive: false,
        estimate: { inputTokens: 2000, audioInputTokens: 1500, outputTokens: 1024 },
        ref: `eval-audio:${model}:${file}`,
        now: Date.now(),
      });
      if (!resT.ok) {
        stats.errors.push(`${file}: budget ${resT.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.transcribe({ audio: bytes, mimeType: mimeForExt(file), model, maxOutputTokens: 2048 });
        const transcribeMs = Math.round(performance.now() - t0);
        const settledT = budget.settle(resT.id, model, out.usage, Date.now());
        stats.audioCount++;
        stats.audioLatenciesMs.push(transcribeMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.audioInputTokens += out.usage.audioInputTokens ?? 0;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settledT.actualMicros;
        stats.steady2027CostMicros += costMicros(p2027, out.usage);
        if (out.usageEstimated) stats.estimatedUsageCount++;

        // Interpret the transcribed audio into the opposite language (pt audio -> zh friend, zh audio -> pt friend).
        const interpretationLang: Lang = out.lang === 'pt' ? 'zh' : 'pt';
        let interpretation = '(pulado)';
        let interpretMs = 0;
        let interpretCost = 0;

        if (budget.totalSpentMicros() < maxCumulativeMicros) {
          const resI = budget.reserve({
            task: 'respond',
            model,
            passive: false,
            estimate: { inputTokens: 800, outputTokens: 1024 },
            ref: `eval-audio-interp:${model}:${file}`,
            now: Date.now(),
          });
          if (resI.ok) {
            const audioMsg: StoredMessage = {
              id: 99,
              chatId: 'eval@g.us',
              waId: file,
              senderId: 'friend@s.whatsapp.net',
              senderName: out.lang === 'pt' ? 'Daniel' : 'Wei',
              timestamp: Date.now(),
              kind: 'audio',
              text: null,
              lang: 'und',
              quotedWaId: null,
              quotedText: null,
              isBot: false,
              isForwarded: false,
              audioSeconds: Math.max(5, Math.round(bytes.byteLength / 2000)),
              mediaRef: null,
              transcript: out.text,
              transcriptLang: out.lang,
              transcriptStatus: 'done',
              transcriptAttempts: 1,
            };
            const t1 = performance.now();
            try {
              const interp = await adapter.respond({
                chatId: 'eval@g.us',
                chatType: 'group',
                chatName: 'Amigos BR-CN',
                intent: 'explain',
                instruction: '',
                responseLang: interpretationLang,
                requesterName: interpretationLang === 'pt' ? 'Daniel' : 'Wei',
                target: audioMsg,
                quotedFallbackText: null,
                targetUnavailable: false,
                targetImplicit: false,
                ambiguousTarget: false,
                context: [audioMsg],
                model,
                maxOutputTokens: 1024,
              });
              interpretMs = Math.round(performance.now() - t1);
              const settledI = budget.settle(resI.id, model, interp.usage, Date.now());
              interpretCost = settledI.actualMicros;
              interpretation = interp.text;
              stats.inputTokens += interp.usage.inputTokens;
              stats.outputTokens += interp.usage.outputTokens;
              stats.costMicros += settledI.actualMicros;
              stats.steady2027CostMicros += costMicros(p2027, interp.usage);
            } catch (err) {
              budget.settleUnknown(resI.id, Date.now());
              interpretation = `(erro: ${err instanceof Error ? err.message : String(err)})`;
            }
          }
        }

        stats.audioSamples.push({
          file,
          lang: out.lang,
          transcript: out.text,
          interpretationLang,
          interpretation,
          transcribeMs,
          interpretMs,
          audioTokens: out.usage.audioInputTokens ?? 0,
          costMicros: settledT.actualMicros + interpretCost,
        });
      } catch (err) {
        budget.settleUnknown(resT.id, Date.now());
        stats.errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    results.push(stats);
  }

  // Optional E2E SinoBridgeEngine validation with real audios + cross-language history retrieval
  let e2eLines: string[] = [];
  if (e2eArg) {
    const [respModel, transcribeModel, expandModel] = e2eArg.split(',').map((s) => s.trim());
    if (respModel) {
      e2eLines = await runE2EValidation({
        respondModel: respModel,
        transcribeModel: transcribeModel || respModel,
        expandModel: expandModel || transcribeModel || respModel,
        audioDir,
        audioFiles,
        pricing,
        budget,
        maxCumulativeMicros,
        timeZone: cfg.timeZone,
      });
    }
  }

  const reportLines: string[] = [
    `# SinoBridge — Relatório de Avaliação Fase 2 (${new Date().toISOString()})`,
    '',
    `Prompt version: \`${PROMPT_VERSION}\``,
    '',
  ];

  if (results.length > 0) {
    reportLines.push(
      '| Modelo | Heur. | Idioma | RAG | Áudios | Lat. avg/p95 | Áudio ms | Tokens in(aud)/out | Custo atual | Custo Jan/2027 | Trunc |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    );
    for (const r of results) {
      const row = `| \`${r.model}\` | ${r.respondHeuristicPass}/${r.respondCases} | ${r.langPass}/${r.respondCases} | ${r.ragHits}/${r.ragTotal} | ${r.audioCount} | ${avg(r.latenciesMs)}/${percentile(r.latenciesMs, 95)} ms | ${avg(r.audioLatenciesMs)} ms | ${r.inputTokens}(${r.audioInputTokens})/${r.outputTokens} | $${microsToUsd(r.costMicros).toFixed(5)} | $${microsToUsd(r.steady2027CostMicros).toFixed(5)} | ${r.truncatedCount} |`;
      reportLines.push(row);
      console.log(row);
    }

    for (const r of results) {
      reportLines.push('', `## ${r.model}`);
      if (r.errors.length > 0) reportLines.push(`**Erros:** ${r.errors.join(' ; ')}`);
      if (r.estimatedUsageCount > 0) reportLines.push(`**Aviso:** ${r.estimatedUsageCount} resposta(s) sem usageMetadata (usou fallback conservador).`);
      for (const s of r.samples) {
        reportLines.push(
          `### ${s.id} (${s.category}) — ${s.latencyMs}ms · ${s.inTok}/${s.outTok} tok · $${microsToUsd(s.costMicros).toFixed(5)}${s.truncated ? ' · TRUNCATED' : ''}`,
          `_${s.desc}_`,
          `> ${s.output.replace(/\n/g, '\n> ')}`,
          '',
        );
      }
      reportLines.push('### RAG expandQuery');
      for (const rs of r.ragSamples) {
        reportLines.push(`- \`${rs.id}\` (${rs.hit ? 'HIT' : 'MISS'}, ${rs.latencyMs}ms): termos=\`${JSON.stringify(rs.expandedTerms)}\``);
      }
      reportLines.push('', '### Áudios reais');
      for (const a of r.audioSamples) {
        reportLines.push(
          `- **${a.file}** (lang=\`${a.lang}\`, audioTok=${a.audioTokens}, transcr=${a.transcribeMs}ms, interp=${a.interpretMs}ms, custo=$${microsToUsd(a.costMicros).toFixed(5)})`,
          `  - **Transcrição:** ${a.transcript}`,
          `  - **Interpretação (${a.interpretationLang}):** ${a.interpretation.replace(/\n/g, '\n    ')}`,
        );
      }
    }
  }

  if (e2eLines.length > 0) {
    reportLines.push('', ...e2eLines);
    console.log('\n' + e2eLines.join('\n'));
  }

  const totalAfter = budget.totalSpentMicros();
  const runDelta = totalAfter - alreadySpent;
  reportLines.push(
    '',
    '---',
    `**Consumo desta execução:** US$ ${microsToUsd(runDelta).toFixed(5)}`,
    `**Consumo acumulado total da Fase 2:** US$ ${microsToUsd(totalAfter).toFixed(5)} / US$ ${maxUsd.toFixed(2)}`,
  );

  const reportName = e2eArg ? 'phase2-e2e-report.md' : 'phase2-eval-report.md';
  const reportPath = path.join(cfg.dataDir, reportName);
  fs.writeFileSync(reportPath, reportLines.join('\n'), 'utf8');
  console.log(`\nRelatório salvo em: ${reportPath}`);
  console.log(`Consumo desta execução: US$ ${microsToUsd(runDelta).toFixed(5)} | Acumulado Fase 2: US$ ${microsToUsd(totalAfter).toFixed(5)} / US$ ${maxUsd.toFixed(2)}`);
  db.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
