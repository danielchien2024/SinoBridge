import path from 'node:path';
import os from 'node:os';
import { normalizeJid, normalizePhone } from './domain/identity.ts';
import type { Lang } from './domain/types.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Config {
  logLevel: LogLevel;
  logMessageContent: boolean;
  dbPath: string;
  timeZone: string;
  botName: string;
  /** Phone digits and/or LID JIDs whose presence authorizes a group or DM. */
  authorizers: ReadonlySet<string>;
  /** Configured personal-memory principal, independently of admin privileges. */
  iceId: string | null;
  /** Subset allowed to run admin commands in DM. */
  admins: ReadonlySet<string>;
  dmLang: Lang;
  unauthorizedGroupAction: 'leave' | 'ignore';
  leaveConfirmDelayMs: number;
  rejectCalls: boolean;
  /** Debounce window (ms) for grouping consecutive forwarded DM messages into one request (0 disables). */
  forwardBatchWindowMs: number;
  audio: {
    mode: 'eager' | 'lazy' | 'off';
    maxSeconds: number;
  };
  retrieval: {
    recentMessages: number;
    contextTokenBudget: number;
  };
  hasApiKey: boolean;
  budgetDbPath: string;
  wa: {
    sessionDbPath: string;
    /** When true (shadow mode), suppresses all outgoing WhatsApp messages. */
    shadowMode: boolean;
    /** Digits-only phone number for 8-digit pairing code (optional; if unset, prints terminal QR). */
    pairingNumber: string | null;
    markOnline: boolean;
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
  const str = (key: string, fallback: string): string => env[key]?.trim() || fallback;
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
  const timeZone = str('TIMEZONE', 'America/Sao_Paulo');
  if (!isValidTimeZone(timeZone)) problems.push(`TIMEZONE: unknown time zone "${timeZone}"`);

  const dataDir = str('DATA_DIR', defaultDataDir(env, platform, home));
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const authorizers = people('AUTHORIZED_NUMBERS');
  const adminsRaw = people('ADMIN_NUMBERS');
  const admins = adminsRaw.size > 0 ? adminsRaw : new Set(authorizers);
  for (const a of admins) if (!authorizers.has(a)) problems.push(`ADMIN_NUMBERS: ${a} must also be listed in AUTHORIZED_NUMBERS`);

  const iceIds = people('ICE_ID');
  const iceId = [...iceIds][0] ?? null;
  if (iceIds.size > 1 || (iceId && !authorizers.has(iceId))) problems.push('ICE_ID must identify one authorized person');

  const pairingRaw = env['WA_PAIRING_NUMBER']?.trim();
  let pairingNumber: string | null = null;
  if (pairingRaw) {
    const p = normalizePhone(pairingRaw);
    if (p) pairingNumber = p;
    else problems.push(`WA_PAIRING_NUMBER: "${pairingRaw}" is not a valid phone number (digits with country code)`);
  }

  const config: Config = {
    logLevel: oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    logMessageContent: bool('LOG_MESSAGE_CONTENT', false),
    dbPath: pathApi.join(dataDir, 'sinobridge.db'),
    timeZone,
    botName: str('BOT_NAME', 'ICEstente'),
    authorizers,
    iceId,
    admins,
    dmLang: oneOf('DM_DEFAULT_LANG', ['pt', 'zh'] as const, 'pt'),
    unauthorizedGroupAction: oneOf('UNAUTHORIZED_GROUP_ACTION', ['leave', 'ignore'] as const, 'leave'),
    leaveConfirmDelayMs: num('LEAVE_CONFIRM_DELAY_MS', 10 * 60_000, { int: true }),
    rejectCalls: bool('REJECT_CALLS', true),
    forwardBatchWindowMs: num('FORWARD_BATCH_WINDOW_MS', 2500, { min: 0, max: 30_000, int: true }),
    audio: {
      mode: oneOf('AUDIO_TRANSCRIPTION', ['eager', 'lazy', 'off'] as const, 'eager'),
      maxSeconds: num('AUDIO_MAX_SECONDS', 600, { min: 1, int: true }),
    },
    retrieval: {
      recentMessages: num('HISTORY_WINDOW_MESSAGES', 30, { min: 0, max: 500, int: true }),
      contextTokenBudget: num('CONTEXT_TOKEN_BUDGET', 6000, { min: 500, int: true }),
    },
    hasApiKey: Boolean(env['GEMINI_API_KEY']?.trim()),
    budgetDbPath: pathApi.join(dataDir, 'budget.db'),
    wa: {
      sessionDbPath: pathApi.join(dataDir, 'wa-session.db'),
      shadowMode: bool('WA_SHADOW_MODE', true),
      pairingNumber,
      markOnline: bool('WA_MARK_ONLINE', false),
    },
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
