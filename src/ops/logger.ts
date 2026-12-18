import type { LogLevel } from '../config.ts';
import type { Clock, Logger } from '../app/ports.ts';
import { systemClock } from '../app/ports.ts';

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const CONTENT_KEYS = new Set([
  'text', 'transcript', 'instruction', 'reply', 'quotedText',
  'extract', 'mediaExtract', 'fileName', 'mediaName', 'caption',
]);

export interface LoggerOptions {
  level: LogLevel;
  logMessageContent: boolean;
  clock?: Clock;
  write?: (line: string) => void;
}

/** Structured JSON logger that strips message content by default (privacy / LGPD). */
export function createLogger(opts: LoggerOptions): Logger {
  const minRank = LEVEL_RANK[opts.level];
  const clock = opts.clock ?? systemClock;
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  const emit = (level: LogLevel, event: string, data?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < minRank) return;
    const payload: Record<string, unknown> = { ts: new Date(clock.now()).toISOString(), level, event };
    if (data) {
      for (const [k, v] of Object.entries(data)) {
        if (!opts.logMessageContent && CONTENT_KEYS.has(k)) continue;
        payload[k] = v;
      }
    }
    write(JSON.stringify(payload));
  };

  return {
    debug: (e, d) => emit('debug', e, d),
    info: (e, d) => emit('info', e, d),
    warn: (e, d) => emit('warn', e, d),
    error: (e, d) => emit('error', e, d),
  };
}
