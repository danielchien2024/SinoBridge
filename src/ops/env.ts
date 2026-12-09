import fs from 'node:fs';
import path from 'node:path';

/**
 * Loads local `.env` into `process.env` using Node's native loader when present.
 * Existing process environment variables take precedence; missing `.env` is ignored.
 */
export function loadLocalEnv(cwd: string = process.cwd()): boolean {
  const file = path.join(cwd, '.env');
  if (!fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}
