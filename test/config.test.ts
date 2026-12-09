import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, defaultDataDir, loadConfig } from '../src/config.ts';

describe('config', () => {
  it('applies consolidated defaults (budget $2/$15/$20, dmLang pt, leave, rejectCalls)', () => {
    const cfg = loadConfig({}, 'linux', '/home/alice');
    assert.equal(cfg.dmLang, 'pt');
    assert.equal(cfg.unauthorizedGroupAction, 'leave');
    assert.equal(cfg.rejectCalls, true);
    assert.equal(cfg.logMessageContent, false);
    assert.equal(cfg.budget.dailyLimitUsd, 2);
    assert.equal(cfg.budget.monthlyAlertUsd, 15);
    assert.equal(cfg.budget.monthlyLimitUsd, 20);
    assert.equal(cfg.budget.timeZone, 'America/Los_Angeles');
    assert.equal(cfg.dataDir, '/home/alice/.local/share/sinobridge');
    assert.equal(cfg.dbPath, '/home/alice/.local/share/sinobridge/sinobridge.db');
    assert.equal(cfg.limits.forwardBatchWindowMs, 2500);
  });

  it('resolves portable DATA_DIR outside OneDrive on Windows and XDG on Linux', () => {
    assert.equal(
      defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\daniel\\AppData\\Local' }, 'win32', 'C:\\Users\\daniel'),
      'C:\\Users\\daniel\\AppData\\Local\\SinoBridge',
    );
    assert.equal(
      defaultDataDir({}, 'win32', 'C:\\Users\\daniel'),
      'C:\\Users\\daniel\\AppData\\Local\\SinoBridge',
    );
    assert.equal(defaultDataDir({ XDG_DATA_HOME: '/var/lib/sb' }, 'linux', '/home/u'), '/var/lib/sb/sinobridge');
    assert.equal(defaultDataDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/SinoBridge');
  });

  it('parses phone numbers, LIDs, single-model fallback, and thinkingLevel', () => {
    const cfg = loadConfig(
      {
        AUTHORIZED_NUMBERS: '+55 (11) 99999-1111, 123456789@lid',
        GEMINI_API_KEY: 'dummy-not-stored',
        GEMINI_MODEL_SMART: 'gemini-4-hydrogen',
        GEMINI_THINKING_LEVEL: 'medium',
      },
      'linux',
      '/tmp',
    );
    assert.equal(cfg.authorizers.has('5511999991111'), true);
    assert.equal(cfg.authorizers.has('123456789@lid'), true);
    assert.equal(cfg.admins.size, 2);
    assert.equal(cfg.llm.hasApiKey, true);
    assert.equal(cfg.llm.models.respond, 'gemini-4-hydrogen');
    assert.equal(cfg.llm.models.transcribe, 'gemini-4-hydrogen');
    assert.equal(cfg.llm.models.expand, 'gemini-4-hydrogen');
    assert.equal(cfg.llm.thinkingLevel, 'medium');
    // Secret value itself must never appear in serialized config.
    assert.equal(JSON.stringify(cfg).includes('dummy-not-stored'), false);

    // Brazilian 12/13-digit mobile variant is accepted consistently between AUTHORIZED_NUMBERS and ADMIN_NUMBERS.
    const brCfg = loadConfig(
      { AUTHORIZED_NUMBERS: '5541988881111', ADMIN_NUMBERS: '554188881111' },
      'linux',
      '/tmp',
    );
    assert.equal(brCfg.admins.size, 1);
  });

  it('fails fast with clear errors on invalid settings', () => {
    assert.throws(
      () =>
        loadConfig({
          AUTHORIZED_NUMBERS: '5511999991111',
          ADMIN_NUMBERS: '5511888887777',
          BUDGET_MONTHLY_ALERT_USD: '25',
          BUDGET_MONTHLY_LIMIT_USD: '20',
          TIMEZONE: 'Mars/Olympus',
          GEMINI_PRICING_JSON: '{"bad":{"input":-1,"output":"x"}}',
          DM_DEFAULT_LANG: 'en',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.problems.length >= 5);
        return true;
      },
    );
  });
});
