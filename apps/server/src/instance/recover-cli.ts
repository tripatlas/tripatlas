/**
 * 受控恢复 CLI。
 *
 * 用法：
 * - `node dist/instance/recover-cli.js --backup <备份目录>`（dry-run：校验并打印恢复计划）
 * - `node dist/instance/recover-cli.js --backup <备份目录> --apply [--reason <原因>]`
 *
 * 环境变量与备份 CLI 一致：`DATA_DIR`、`BACKUP_DIR`、`DATABASE_URL`、`DB_SSL`。
 * 服务端必须已停止（CLI 会先获取单实例锁）；恢复前会完整校验备份（缺失/损坏/哈希）。
 */
import { resolve } from 'node:path';

import { recoverInstance } from './recovery.js';

interface CliOptions {
  backupDir: string;
  apply: boolean;
  reason?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let backupDir: string | undefined;
  let apply = false;
  let reason: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--backup' || arg === '--reason') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      if (arg === '--backup') backupDir = value;
      else reason = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--backup=')) {
      backupDir = arg.slice('--backup='.length);
      continue;
    }
    if (arg.startsWith('--reason=')) {
      reason = arg.slice('--reason='.length);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }

  if (!backupDir) throw new Error('缺少必填参数 --backup <备份目录>');
  return { backupDir, apply, ...(reason !== undefined ? { reason } : {}) };
}

function readBoolEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key];
  return raw === 'true' || raw === '1' || raw === 'yes';
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        message: 'recovery.usage',
        detail: error instanceof Error ? error.message : String(error),
        usage: 'recover-cli.js --backup <backup-dir> [--apply] [--reason <text>]',
      })}\n`,
    );
    process.exit(2);
  }

  const env = process.env;
  const dataDir = resolve(env.DATA_DIR ?? resolve(process.cwd(), 'data'));
  const databaseUrl =
    env.DATABASE_URL && env.DATABASE_URL.length > 0 ? env.DATABASE_URL : `file:${resolve(dataDir, 'trip.db')}`;
  const ssl = readBoolEnv(env, 'DB_SSL');

  const result = await recoverInstance({
    backupDir: resolve(options.backupDir),
    dataDir,
    databaseUrl,
    ssl,
    apply: options.apply,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    env,
  });

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      command: 'recover',
      applied: result.applied,
      backupDir: result.backupDir,
      driver: result.driver,
      nextInstanceId: result.nextInstanceId,
      nextEpoch: result.nextEpoch,
      previous: result.previous,
      restored: result.restored,
      revoked: result.revoked,
      shareTokenSaltRotated: result.shareTokenSaltRotated,
      auditId: result.auditId,
    })}\n`,
  );
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'recovery.failed', detail })}\n`);
  process.exit(1);
});
