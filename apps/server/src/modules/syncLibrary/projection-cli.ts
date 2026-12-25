/**
 * 同步投影运维 CLI。
 *
 * 用法：
 * - `node dist/modules/syncLibrary/projection-cli.js --verify [--library <库 ID>]`（缺省行为：一致性校验）
 * - `node dist/modules/syncLibrary/projection-cli.js --apply [--library <库 ID>]`（从合并状态与操作日志全量重建投影）
 * - `node dist/modules/syncLibrary/projection-cli.js --reconcile [--plan <计划 ID>]`（把旧表中绕过命令层写入的版本与生效指针反向补齐到同步寄存器，不覆盖已有寄存器）
 *
 * 环境变量与迁移 CLI 一致：`DATABASE_URL`（或 `DATA_DIR/trip.db`）、`DB_SSL`、`DB_POOL_MAX`。
 * 校验发现漂移时以退出码 1 结束；重建成功且校验通过以退出码 0 结束。
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { createLogger } from '../../logger.js';
import { runProjectionMaintenance } from './projectionMaintenance.js';
import { reconcileBoundPlanFromSql } from './reconcile.js';

interface CliOptions {
  apply: boolean;
  reconcile: boolean;
  libraryId?: string;
  planId?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let apply = false;
  let verify = false;
  let reconcile = false;
  let libraryId: string | undefined;
  let planId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--verify') {
      verify = true;
      continue;
    }
    if (arg === '--reconcile') {
      reconcile = true;
      continue;
    }
    if (arg === '--library') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('参数 --library 缺少取值');
      libraryId = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--library=')) {
      libraryId = arg.slice('--library='.length);
      continue;
    }
    if (arg === '--plan') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('参数 --plan 缺少取值');
      planId = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--plan=')) {
      planId = arg.slice('--plan='.length);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  const selected = [apply, verify, reconcile].filter(Boolean).length;
  if (selected > 1) throw new Error('--apply、--verify 与 --reconcile 不能同时使用');
  if (planId && !reconcile) throw new Error('--plan 仅与 --reconcile 搭配使用');
  return {
    apply,
    reconcile,
    ...(libraryId ? { libraryId } : {}),
    ...(planId ? { planId } : {}),
  };
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        message: 'projection.usage',
        detail: error instanceof Error ? error.message : String(error),
        usage: 'projection-cli.js [--verify|--apply] [--library <library-id>] | --reconcile [--plan <plan-id>]',
      })}\n`,
    );
    process.exit(2);
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
  try {
    if (options.reconcile) {
      const planIds = options.planId
        ? [options.planId]
        : (
            await db.query<{ plan_id: string }>(
              'SELECT plan_id FROM plan_library_bindings ORDER BY plan_id ASC',
            )
          ).rows.map((row) => row.plan_id);
      const logger = createLogger({ level: 'error', format: 'json' });
      const results = [];
      for (const planId of planIds) {
        results.push(await reconcileBoundPlanFromSql({ db, logger }, planId));
      }
      process.stdout.write(`${JSON.stringify({ command: 'reconcile', ok: true, results })}\n`);
      return;
    }
    const report = await runProjectionMaintenance(db, {
      apply: options.apply,
      ...(options.libraryId ? { libraryId: options.libraryId } : {}),
    });
    process.stdout.write(`${JSON.stringify({ command: 'projection', ...report })}\n`);
    if (!report.ok) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'projection.failed', detail })}\n`);
  process.exit(1);
});
