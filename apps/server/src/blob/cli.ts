/**
 * 票据对账 / blob 存储校验 CLI。
 *
 * 用法：
 *   node dist/blob/cli.js reconcile [--apply]
 * 环境变量：
 *   DATA_DIR（默认 ./data）
 *   DATABASE_URL（缺省 file:<DATA_DIR>/trip.db）
 */
import { join } from 'node:path';

import { createDatabase } from '../db/connection.js';
import { reconcileReceipts } from './reconcile.js';

function parseArgs(argv: readonly string[]): { apply: boolean } {
  const apply = argv.includes('--apply');
  const unknown = argv.filter((arg) => arg !== 'reconcile' && arg !== '--apply');
  if (unknown.length > 0) {
    throw new Error(`未知参数：${unknown.join(' ')}`);
  }
  if (!argv.includes('reconcile')) {
    throw new Error('用法：blob/cli.js reconcile [--apply]');
  }
  return { apply };
}

async function main(): Promise<void> {
  let args: { apply: boolean };
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exitCode = 2;
    return;
  }
  const dataDir = process.env['DATA_DIR'] || join(process.cwd(), 'data');
  const databaseUrl = process.env['DATABASE_URL'] || `file:${join(dataDir, 'trip.db')}`;
  const db = createDatabase(databaseUrl);
  try {
    const report = await reconcileReceipts(db, { dataDir, apply: args.apply });
    process.stdout.write(`${JSON.stringify({ ok: true, ...report })}\n`);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined,
      })}\n`,
    );
    process.exitCode = 1;
  } finally {
    await db.close().catch(() => undefined);
  }
}

void main();
