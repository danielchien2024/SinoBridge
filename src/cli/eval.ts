import fs from 'node:fs';
import path from 'node:path';
import { GeminiLlmAdapter, listAvailableGeminiModels } from '../ai/gemini.ts';
import { resolvePricingTable } from '../ai/models.ts';
import { PROMPT_VERSION } from '../ai/prompts.ts';
import { BudgetLedger } from '../budget/ledger.ts';
import { microsToUsd } from '../budget/pricing.ts';
import { loadConfig } from '../config.ts';
import { detectLang } from '../domain/text.ts';
import { openDatabase } from '../memory/database.ts';
import { buildFtsQuery, extractTerms } from '../memory/search.ts';
import { Store } from '../memory/store.ts';
import { loadLocalEnv } from '../ops/env.ts';
import { buildRespondEvalCases, buildRetrievalEvalCases } from './eval-suite.ts';

interface ModelStats {
  model: string;
  respondCases: number;
  respondPass: number;
  langPass: number;
  ragHits: number;
  ragTotal: number;
  audioCount: number;
  latenciesMs: number[];
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  errors: string[];
  samples: Array<{ id: string; desc: string; output: string; passed: boolean; latencyMs: number; costMicros: number }>;
  audioSamples: Array<{ file: string; lang: string; transcript: string; latencyMs: number; costMicros: number }>;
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
  const audioDir = parseArg('audio-dir');

  let candidateModels = (parseArg('models') ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  if (candidateModels.length === 0) {
    const available = await listAvailableGeminiModels();
    const preferredOrder = [
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-3.1-flash-lite-preview',
      'gemini-3.1-flash-lite',
      'gemini-3-flash-preview',
      'gemini-3.5-flash-lite',
      'gemini-3.6-flash',
      'gemini-3.8-flash',
    ];
    candidateModels = preferredOrder.filter((m) => available.includes(m) && pricing[m] !== undefined);
    if (candidateModels.length === 0) {
      console.error('Nenhum modelo candidato encontrado com preço configurado. Disponíveis:', available.join(', '));
      process.exit(1);
    }
  }

  const evalDbPath = path.join(cfg.dataDir, 'phase2-eval.db');
  const db = openDatabase(evalDbPath);
  const store = new Store(db);
  const budget = new BudgetLedger(
    store,
    {
      dailyLimitUsd: maxUsd,
      monthlyAlertUsd: Math.min(cfg.budget.monthlyAlertUsd, cfg.budget.monthlyLimitUsd),
      monthlyLimitUsd: cfg.budget.monthlyLimitUsd,
      passiveDailyShare: 1,
      timeZone: cfg.budget.timeZone,
      reservationTtlMs: cfg.budget.reservationTtlMs,
    },
    pricing,
  );
  const adapter = new GeminiLlmAdapter({ timeZone: cfg.timeZone });

  const respondCases = buildRespondEvalCases();
  const ragCases = buildRetrievalEvalCases();
  const audioFiles =
    audioDir && fs.existsSync(audioDir)
      ? fs
          .readdirSync(audioDir)
          .filter((f) => /\.(ogg|opus|mp3|wav|m4a)$/i.test(f))
          .sort()
      : [];

  console.log(`SinoBridge Phase 2 Eval | prompt=${PROMPT_VERSION} | teto=US$ ${maxUsd.toFixed(2)}`);
  console.log(`Modelos: ${candidateModels.join(', ')} | casos=${respondCases.length} | rag=${ragCases.length} | áudios=${audioFiles.length}`);

  const results: ModelStats[] = [];

  for (const model of candidateModels) {
    if (!pricing[model]) {
      console.warn(`Pulando ${model}: sem preço configurado.`);
      continue;
    }
    const stats: ModelStats = {
      model,
      respondCases: respondCases.length,
      respondPass: 0,
      langPass: 0,
      ragHits: 0,
      ragTotal: ragCases.length,
      audioCount: 0,
      latenciesMs: [],
      inputTokens: 0,
      outputTokens: 0,
      costMicros: 0,
      errors: [],
      samples: [],
      audioSamples: [],
    };

    // 1. Contextual comprehension, explicit overrides, ambiguity & anti-hallucination
    for (const c of respondCases) {
      const res = budget.reserve({
        task: 'respond',
        model,
        passive: false,
        estimate: { inputTokens: 1200, outputTokens: 512 },
        ref: `eval:${model}:${c.id}`,
        now: Date.now(),
      });
      if (!res.ok) {
        stats.errors.push(`${c.id}: budget ${res.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.respond({ ...c.input, model, maxOutputTokens: 512 });
        const latencyMs = Math.round(performance.now() - t0);
        const settled = budget.settle(res.id, model, out.usage, Date.now());
        stats.latenciesMs.push(latencyMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settled.actualMicros;

        const langOk = detectLang(out.text) === c.expectedLang;
        if (langOk) stats.langPass++;
        const lower = out.text.toLowerCase();
        const mentionOk = !c.mustMentionAny || c.mustMentionAny.some((kw) => lower.includes(kw.toLowerCase()));
        const forbidOk = !c.mustNotMention || !c.mustNotMention.some((kw) => lower.includes(kw.toLowerCase()));
        const passed = langOk && mentionOk && forbidOk;
        if (passed) stats.respondPass++;

        stats.samples.push({ id: c.id, desc: c.description, output: out.text, passed, latencyMs, costMicros: settled.actualMicros });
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
      const res = budget.reserve({
        task: 'expand',
        model,
        passive: false,
        estimate: { inputTokens: 300, outputTokens: 128 },
        ref: `eval-rag:${model}:${rc.id}`,
        now: Date.now(),
      });
      if (!res.ok) {
        stats.errors.push(`${rc.id}: budget ${res.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.expandQuery({ text: rc.query, lang: rc.queryLang, model, maxOutputTokens: 128 });
        const latencyMs = Math.round(performance.now() - t0);
        const settled = budget.settle(res.id, model, out.usage, Date.now());
        stats.latenciesMs.push(latencyMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settled.actualMicros;

        const q = buildFtsQuery([...extractTerms(rc.query), ...out.terms]);
        const hits = q ? memStore.search('rag@g.us', q, 3) : [];
        if (hits.some((h) => h.message.waId === rc.expectedWaId)) stats.ragHits++;
      } catch (err) {
        budget.settleUnknown(res.id, Date.now());
        stats.errors.push(`${rc.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. Real audio transcription (when --audio-dir is provided)
    for (const file of audioFiles) {
      const bytes = fs.readFileSync(path.join(audioDir!, file));
      const res = budget.reserve({
        task: 'transcribe',
        model,
        passive: false,
        estimate: { inputTokens: 2000, audioInputTokens: 1500, outputTokens: 512 },
        ref: `eval-audio:${model}:${file}`,
        now: Date.now(),
      });
      if (!res.ok) {
        stats.errors.push(`${file}: budget ${res.reason}`);
        break;
      }
      const t0 = performance.now();
      try {
        const out = await adapter.transcribe({ audio: bytes, mimeType: mimeForExt(file), model, maxOutputTokens: 512 });
        const latencyMs = Math.round(performance.now() - t0);
        const settled = budget.settle(res.id, model, out.usage, Date.now());
        stats.audioCount++;
        stats.latenciesMs.push(latencyMs);
        stats.inputTokens += out.usage.inputTokens;
        stats.outputTokens += out.usage.outputTokens;
        stats.costMicros += settled.actualMicros;
        stats.audioSamples.push({ file, lang: out.lang, transcript: out.text, latencyMs, costMicros: settled.actualMicros });
      } catch (err) {
        budget.settleUnknown(res.id, Date.now());
        stats.errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    results.push(stats);
  }

  // Write human-readable report to DATA_DIR (never committed to Git).
  const reportLines: string[] = [
    `# SinoBridge — Relatório de Avaliação Fase 2 (${new Date().toISOString()})`,
    '',
    `Prompt version: \`${PROMPT_VERSION}\``,
    '',
    '| Modelo | Rubrica | Idioma | RAG bilíngue | Áudios | Latência p50 | Latência p95 | Tokens (in/out) | Custo (USD) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const r of results) {
    const p50 = percentile(r.latenciesMs, 50);
    const p95 = percentile(r.latenciesMs, 95);
    const row = `| \`${r.model}\` | ${r.respondPass}/${r.respondCases} | ${r.langPass}/${r.respondCases} | ${r.ragHits}/${r.ragTotal} | ${r.audioCount} | ${p50} ms | ${p95} ms | ${r.inputTokens}/${r.outputTokens} | $${microsToUsd(r.costMicros).toFixed(5)} |`;
    reportLines.push(row);
    console.log(row);
  }

  for (const r of results) {
    reportLines.push('', `## ${r.model}`);
    if (r.errors.length > 0) reportLines.push(`Erros: ${r.errors.join(' ; ')}`);
    for (const s of r.samples) {
      reportLines.push(`- **${s.id}** (${s.passed ? 'OK' : 'CHECK'}, ${s.latencyMs}ms, $${microsToUsd(s.costMicros).toFixed(5)}) — ${s.desc}`, `  > ${s.output.replace(/\n/g, '\n  > ')}`);
    }
    for (const a of r.audioSamples) {
      reportLines.push(`- **audio:${a.file}** (lang=${a.lang}, ${a.latencyMs}ms, $${microsToUsd(a.costMicros).toFixed(5)})`, `  > ${a.transcript}`);
    }
  }

  const snap = budget.snapshot(Date.now());
  reportLines.push('', `**Consumo total acumulado hoje (${snap.day}):** US$ ${microsToUsd(snap.daySpentMicros).toFixed(5)} / US$ ${microsToUsd(snap.dailyLimitMicros).toFixed(2)}`);

  const reportPath = path.join(cfg.dataDir, 'phase2-eval-report.md');
  fs.writeFileSync(reportPath, reportLines.join('\n'), 'utf8');
  console.log(`\nRelatório salvo em: ${reportPath}`);
  console.log(`Consumo acumulado hoje: US$ ${microsToUsd(snap.daySpentMicros).toFixed(5)}`);
  db.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
