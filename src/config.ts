import path from 'node:path';
import os from 'node:os';
import { hasAuthorizedPhone } from './domain/authorization.ts';
import { normalizeJid, normalizePhone } from './domain/identity.ts';
import type { Lang } from './domain/types.ts';
import type { PriceTable } from './budget/pricing.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type ThinkingLevelSetting = 'minimal' | 'low' | 'medium' | 'high';

export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  logLevel: LogLevel;
  logMessageContent: boolean;
  dataDir: string;
  dbPath: string;
  timeZone: string;
  botName: string;
  /** Phone digits and/or LID JIDs whose presence authorizes a group or DM. */
  authorizers: ReadonlySet<string>;
  /** Subset allowed to run admin commands in DM. */
  admins: ReadonlySet<string>;
  dmLang: Lang;
  unauthorizedGroupAction: 'leave' | 'ignore';
  leaveConfirmDelayMs: number;
  rejectCalls: boolean;
  limits: {
    maxInstructionChars: number;
    requestMaxAgeMs: number;
    /** Debounce window (ms) for grouping consecutive forwarded DM messages into one request (0 disables). */
    forwardBatchWindowMs: number;
  };
  audio: {
    mode: 'eager' | 'lazy' | 'off';
    maxSeconds: number;
    tokensPerSecond: number;
    concurrency: number;
    maxAttempts: number;
  };
  retrieval: {
    recentMessages: number;
    maxRetrieved: number;
    contextTokenBudget: number;
  };
  llm: {
    /** Only whether a key is present; the key itself is read by the adapter (Phase 2). */
    hasApiKey: boolean;
    models: { transcribe: string; respond: string; expand: string };
    /** Optional global reasoning level override (minimal | low | medium | high). Defaults to model policy (LOW for Gemini 4). */
    thinkingLevel: ThinkingLevelSetting | null;
    maxOutputTokens: number;
    promptOverheadTokens: number;
    maxAttempts: number;
    pricing: PriceTable;
  };
  budget: {
    dailyLimitUsd: number;
    monthlyAlertUsd: number;
    monthlyLimitUsd: number;
    passiveDailyShare: number;
    timeZone: string;
    reservationTtlMs: number;
  };
  wa: {
    sessionDbPath: string;
    /** When true (Phase 3 silent validation), suppresses all outgoing WhatsApp messages while running full ingestion/auth/audio. */
    shadowMode: boolean;
    /** Digits-only phone number for 8-digit pairing code (optional; if unset, prints terminal QR). */
    pairingNumber: string | null;
    markOnline: boolean;
    mediaCacheTtlMs: number;
    mediaCacheMaxItems: number;
    reconnectMaxDelayMs: number;
    maintenanceIntervalMs: number;
  };
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Default data directory, outside the repository (and outside OneDrive on Windows). */
export function defaultDataDir(env: Env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === 'win32') {
    const base = env['LOCALAPPDATA'] || path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(base, 'SinoBridge');
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'SinoBridge');
  const base = env['XDG_DATA_HOME'] || path.posix.join(home, '.local', 'share');
  return path.posix.join(base, 'sinobridge');
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): Config {
  const problems: string[] = [];
  const str = (key: string, fallback: string): string => {
    const v = env[key]?.trim();
    return v ? v : fallback;
  };
  const num = (key: string, fallback: number, opts: { min?: number; max?: number; int?: boolean } = {}): number => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    const { min = 0, max = Number.MAX_SAFE_INTEGER, int = false } = opts;
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      problems.push(`${key} must be a${int ? 'n integer' : ' number'} between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const bool = (key: string, fallback: boolean): boolean => {
    const raw = env[key]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    problems.push(`${key} must be true or false (got "${raw}")`);
    return fallback;
  };
  const oneOf = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const raw = env[key]?.trim().toLowerCase();
    if (!raw) return fallback;
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${key} must be one of ${allowed.join(', ')} (got "${raw}")`);
    return fallback;
  };
  const people = (key: string): Set<string> => {
    const out = new Set<string>();
    for (const item of (env[key] ?? '').split(/[,;\n]/)) {
      const v = item.trim();
      if (!v) continue;
      if (v.toLowerCase().endsWith('@lid')) {
        out.add(normalizeJid(v));
        continue;
      }
      const phone = normalizePhone(v);
      if (phone) out.add(phone);
      else problems.push(`${key}: "${v}" is not a phone number (digits with country code) or a LID`);
    }
    return out;
  };
  const tz = (key: string, fallback: string): string => {
    const v = str(key, fallback);
    if (!isValidTimeZone(v)) {
      problems.push(`${key}: unknown time zone "${v}"`);
      return fallback;
    }
    return v;
  };

  const dataDir = str('DATA_DIR', defaultDataDir(env, platform, home));
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const authorizers = people('AUTHORIZED_NUMBERS');
  const adminsRaw = people('ADMIN_NUMBERS');
  const admins = adminsRaw.size > 0 ? adminsRaw : new Set(authorizers);
  for (const a of admins) {
    const allowed = a.includes('@') ? authorizers.has(a) : hasAuthorizedPhone(a, authorizers);
    if (!allowed) problems.push(`ADMIN_NUMBERS: ${a} must also be listed in AUTHORIZED_NUMBERS`);
  }

  let pricing: PriceTable = {};
  const pricingRaw = env['GEMINI_PRICING_JSON']?.trim();
  if (pricingRaw) {
    try {
      const parsed: unknown = JSON.parse(pricingRaw);
      pricing = validatePricing(parsed, problems);
    } catch {
      problems.push('GEMINI_PRICING_JSON is not valid JSON');
    }
  }

  const budget = {
    dailyLimitUsd: num('BUDGET_DAILY_LIMIT_USD', 2),
    monthlyAlertUsd: num('BUDGET_MONTHLY_ALERT_USD', 15),
    monthlyLimitUsd: num('BUDGET_MONTHLY_LIMIT_USD', 20),
    passiveDailyShare: num('BUDGET_PASSIVE_DAILY_SHARE', 0.5, { max: 1 }),
    timeZone: tz('BUDGET_TIMEZONE', 'America/Los_Angeles'),
    reservationTtlMs: num('BUDGET_RESERVATION_TTL_MS', 10 * 60_000, { min: 1000, int: true }),
  };
  if (budget.monthlyAlertUsd > budget.monthlyLimitUsd) problems.push('BUDGET_MONTHLY_ALERT_USD must not exceed BUDGET_MONTHLY_LIMIT_USD');

  const fast = str('GEMINI_MODEL_FAST', '');
  const smart = str('GEMINI_MODEL_SMART', '');
  const thinkingRaw = env['GEMINI_THINKING_LEVEL']?.trim().toLowerCase();
  let thinkingLevel: ThinkingLevelSetting | null = null;
  if (thinkingRaw) {
    if (['minimal', 'low', 'medium', 'high'].includes(thinkingRaw)) {
      thinkingLevel = thinkingRaw as ThinkingLevelSetting;
    } else {
      problems.push(`GEMINI_THINKING_LEVEL must be one of minimal, low, medium, high (got "${thinkingRaw}")`);
    }
  }

  const pairingRaw = env['WA_PAIRING_NUMBER']?.trim();
  let pairingNumber: string | null = null;
  if (pairingRaw) {
    const p = normalizePhone(pairingRaw);
    if (p) pairingNumber = p;
    else problems.push(`WA_PAIRING_NUMBER: "${pairingRaw}" is not a valid phone number (digits with country code)`);
  }

  const config: Config = {
    nodeEnv: oneOf('NODE_ENV', ['development', 'production', 'test'] as const, 'development'),
    logLevel: oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    logMessageContent: bool('LOG_MESSAGE_CONTENT', false),
    dataDir,
    dbPath: pathApi.join(dataDir, 'sinobridge.db'),
    timeZone: tz('TIMEZONE', 'America/Sao_Paulo'),
    botName: str('BOT_NAME', 'SinoBridge'),
    authorizers,
    admins,
    dmLang: oneOf('DM_DEFAULT_LANG', ['pt', 'zh'] as const, 'pt'),
    unauthorizedGroupAction: oneOf('UNAUTHORIZED_GROUP_ACTION', ['leave', 'ignore'] as const, 'leave'),
    leaveConfirmDelayMs: num('LEAVE_CONFIRM_DELAY_MS', 10 * 60_000, { int: true }),
    rejectCalls: bool('REJECT_CALLS', true),
    limits: {
      maxInstructionChars: num('MAX_INSTRUCTION_CHARS', 2000, { min: 10, int: true }),
      requestMaxAgeMs: num('REQUEST_MAX_AGE_MS', 10 * 60_000, { min: 1000, int: true }),
      forwardBatchWindowMs: num('FORWARD_BATCH_WINDOW_MS', 2500, { min: 0, max: 30_000, int: true }),
    },
    audio: {
      mode: oneOf('AUDIO_TRANSCRIPTION', ['eager', 'lazy', 'off'] as const, 'eager'),
      maxSeconds: num('AUDIO_MAX_SECONDS', 600, { min: 1, int: true }),
      tokensPerSecond: num('AUDIO_TOKENS_PER_SECOND', 32, { min: 1 }),
      concurrency: num('AUDIO_CONCURRENCY', 1, { min: 1, max: 8, int: true }),
      maxAttempts: num('AUDIO_MAX_ATTEMPTS', 3, { min: 1, max: 10, int: true }),
    },
    retrieval: {
      recentMessages: num('HISTORY_WINDOW_MESSAGES', 30, { min: 0, max: 500, int: true }),
      maxRetrieved: num('SEARCH_MAX_RESULTS', 20, { min: 0, max: 200, int: true }),
      contextTokenBudget: num('CONTEXT_TOKEN_BUDGET', 6000, { min: 500, int: true }),
    },
    llm: {
      hasApiKey: Boolean(env['GEMINI_API_KEY']?.trim()),
      models: {
        transcribe: str('GEMINI_MODEL_TRANSCRIBE', fast || smart),
        respond: smart,
        expand: str('GEMINI_MODEL_EXPAND', fast || smart),
      },
      thinkingLevel,
      maxOutputTokens: num('GEMINI_MAX_OUTPUT_TOKENS', 1024, { min: 64, int: true }),
      promptOverheadTokens: num('PROMPT_OVERHEAD_TOKENS', 800, { int: true }),
      maxAttempts: num('GEMINI_MAX_ATTEMPTS', 2, { min: 1, max: 5, int: true }),
      pricing,
    },
    budget,
    wa: {
      sessionDbPath: pathApi.join(dataDir, 'wa-session.db'),
      shadowMode: bool('WA_SHADOW_MODE', true),
      pairingNumber,
      markOnline: bool('WA_MARK_ONLINE', false),
      mediaCacheTtlMs: num('WA_MEDIA_CACHE_TTL_MS', 30 * 60_000, { min: 10_000, int: true }),
      mediaCacheMaxItems: num('WA_MEDIA_CACHE_MAX_ITEMS', 200, { min: 10, max: 5000, int: true }),
      reconnectMaxDelayMs: num('WA_RECONNECT_MAX_DELAY_MS', 60_000, { min: 1000, int: true }),
      maintenanceIntervalMs: num('WA_MAINTENANCE_INTERVAL_MS', 60_000, { min: 5000, int: true }),
    },
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

function validatePricing(value: unknown, problems: string[]): PriceTable {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    problems.push('GEMINI_PRICING_JSON must be an object keyed by model name');
    return {};
  }
  const out: Record<string, { inputPerMTok: number; audioInputPerMTok?: number; outputPerMTok: number }> = {};
  for (const [model, price] of Object.entries(value as Record<string, unknown>)) {
    const p = price as Record<string, unknown> | null;
    const input = p?.['input'];
    const output = p?.['output'];
    const audio = p?.['audioInput'];
    const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
    if (!ok(input) || !ok(output) || (audio !== undefined && !ok(audio))) {
      problems.push(`GEMINI_PRICING_JSON.${model} needs numeric "input" and "output" (USD per 1M tokens), optional "audioInput"`);
      continue;
    }
    out[model] = ok(audio) ? { inputPerMTok: input, outputPerMTok: output, audioInputPerMTok: audio } : { inputPerMTok: input, outputPerMTok: output };
  }
  return out;
}
