import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, defaultDataDir, loadConfig } from '../src/config.ts';

describe('config', () => {
  it('applies consolidated defaults (billing file, dmLang pt, leave, rejectCalls)', () => {
    const cfg = loadConfig({}, 'linux', '/home/alice');
    assert.equal(cfg.botName, 'ICEstente');
    assert.equal(cfg.dmLang, 'pt');
    assert.equal(cfg.unauthorizedGroupAction, 'leave');
    assert.equal(cfg.rejectCalls, true);
    assert.equal(cfg.logMessageContent, false);
    assert.equal(cfg.budgetDbPath, '/home/alice/.local/share/sinobridge/budget.db');
    assert.equal(cfg.wa.sessionDbPath, '/home/alice/.local/share/sinobridge/wa-session.db');
    assert.equal(cfg.dbPath, '/home/alice/.local/share/sinobridge/sinobridge.db');
    assert.equal(cfg.forwardBatchWindowMs, 2500);
    assert.equal(cfg.monthlyBudgetUsd, 100);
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

  it('parses phone numbers, LIDs, and the authorized ICE identity', () => {
    const cfg = loadConfig(
      {
        AUTHORIZED_NUMBERS: '+55 (11) 99999-1111, 123456789@lid',
        GEMINI_API_KEY: 'dummy-not-stored',
        ICE_ID: '123456789@lid',
      },
      'linux',
      '/tmp',
    );
    assert.equal(cfg.authorizers.has('5511999991111'), true);
    assert.equal(cfg.authorizers.has('123456789@lid'), true);
    assert.equal(cfg.hasApiKey, true);
    assert.equal(cfg.iceId, '123456789@lid');
    // Secret value itself must never appear in serialized config.
    assert.equal(JSON.stringify(cfg).includes('dummy-not-stored'), false);
    assert.equal(loadConfig({ MONTHLY_BUDGET_USD: '0' }, 'linux', '/tmp').monthlyBudgetUsd, 0);
    assert.equal(loadConfig({ MONTHLY_BUDGET_USD: '25.5' }, 'linux', '/tmp').monthlyBudgetUsd, 25.5);
  });

  it('fails fast with clear errors on invalid settings', () => {
    assert.throws(
      () =>
        loadConfig({
          AUTHORIZED_NUMBERS: '5511999991111',
          ICE_ID: '5511000000000',
          TIMEZONE: 'Mars/Olympus',
          DM_DEFAULT_LANG: 'en',
          MONTHLY_BUDGET_USD: '-5',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.problems.length >= 4);
        return true;
      },
    );
  });
});
