import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.ts';
import { BUDGET_SCHEMA } from '../memory/migrations.ts';
import { transaction } from '../memory/database.ts';
import { BudgetLedger, budgetPeriod } from './ledger.ts';
import type { PriceTable } from './pricing.ts';

/** The live process and paid CLIs use one billing file. SQLite releases ownership even after a crash. */
export function openSharedBudget(cfg: Config, pricing: PriceTable, now = Date.now()) {
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(cfg.dataDir, 'budget.db'));
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE');
    const budget = new BudgetLedger(db, cfg.budget, pricing);
    transaction(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='budget_ledger'").get()) db.exec(BUDGET_SCHEMA);
      const { day, month } = budgetPeriod(now, cfg.budget.timeZone);
      for (const file of ['sinobridge.db', 'phase2-eval.db', 'phase2-sandbox.db', 'phase4-memory-eval.db']) {
        const location = path.join(cfg.dataDir, file);
        const ref = 'migration:' + file + ':' + month;
        if (!existsSync(location) || db.prepare("SELECT 1 FROM budget_ledger WHERE task='migration' AND ref GLOB ?").get('migration:' + file + ':*')) continue;
        const source = new DatabaseSync(location, { readOnly: true });
        try {
          const row = source.prepare(`SELECT SUM(CASE WHEN status='reserved' THEN reserved_micros ELSE actual_micros END) AS spent
            FROM budget_ledger WHERE month=? AND status<>'released'`).get(month);
          db.prepare(`INSERT INTO budget_ledger(created_at,day,month,task,model,passive,status,reserved_micros,actual_micros,ref,settled_at)
            VALUES(?,?,?,'migration','legacy',0,'settled',0,?,?,?)`).run(now, day, month, Number(row?.spent ?? 0), ref, now);
        } finally { source.close(); }
      }
    });
    return { budget, db };
  } catch (err) {
    db.close();
    throw err;
  }
}
