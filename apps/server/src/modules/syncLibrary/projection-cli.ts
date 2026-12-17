/**
 * 同步投影运维 CLI。
 *
 * 用法：
 * - `node dist/modules/syncLibrary/projection-cli.js --verify [--library <库 ID>]`（缺省行为：一致性校验）
 * - `node dist/modules/syncLibrary/projection-cli.js --apply [--library <库 ID>]`（从合并状态与操作日志全量重建投影）
 *
 * 环境变量与迁移 CLI 一致：`DATABASE_URL`（或 `DATA_DIR/trip.db`）、`DB_SSL`、`DB_POOL_MAX`。
 * 校验发现漂移时以退出码 1 结束；重建成功且校验通过以退出码 0 结束。
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { runProjectionMaintenance } from './projectionMaintenance.js';

interface CliOptions {
  apply: boolean;
  libraryId?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let apply = false;
  let verify = false;
  let libraryId: string | undefined;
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
    throw new Error(`未知参数：${arg}`);
  }
  if (apply && verify) throw new Error('--apply 与 --verify 不能同时使用');
  return { apply, ...(libraryId ? { libraryId } : {}) };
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
        usage: 'projection-cli.js [--verify|--apply] [--library <library-id>]',
      })}\n`,
    );
    process.exit(2);
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
  try {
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
