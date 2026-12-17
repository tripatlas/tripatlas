/**
 * 服务端备份 CLI。
 *
 * 用法：
 * - `node dist/backup/cli.js create`
 *   由 `DATA_DIR`、`BACKUP_DIR`、`DATABASE_URL`、`DB_SSL`、`BACKUP_RETENTION_DAYS`
 *   环境变量驱动，创建包含数据库 + uploads + secrets + 实例控制元数据 + manifest 的
 *   一致性备份，并按保留天数清理旧备份。
 * - `node dist/backup/cli.js verify <备份目录>`
 *   校验备份清单、缺失、大小、哈希与数据库副本可恢复性。
 */
import { resolve } from 'node:path';

import { createServerBackup, pruneServerBackups, verifyServerBackup } from './backup.js';

function readIntEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readBoolEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key];
  return raw === 'true' || raw === '1' || raw === 'yes';
}

async function runCreate(env: NodeJS.ProcessEnv): Promise<void> {
  const dataDir = resolve(env.DATA_DIR ?? resolve(process.cwd(), 'data'));
  const backupDir = resolve(env.BACKUP_DIR ?? resolve(dataDir, 'backups'));
  const databaseUrl =
    env.DATABASE_URL && env.DATABASE_URL.length > 0 ? env.DATABASE_URL : `file:${resolve(dataDir, 'trip.db')}`;
  const ssl = readBoolEnv(env, 'DB_SSL');
  const retentionDays = readIntEnv(env, 'BACKUP_RETENTION_DAYS', 7);

  const result = await createServerBackup({ databaseUrl, dataDir, backupDir, ssl, env });
  const pruned = pruneServerBackups(backupDir, retentionDays);
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      command: 'create',
      backupDir: result.backupDir,
      backupName: result.backupName,
      driver: result.manifest.driver,
      createdAt: result.manifest.createdAt,
      fileCount: result.manifest.files.length,
      identity: result.manifest.identity,
      pruned,
    })}\n`,
  );
}

async function runVerify(backupDirArg: string): Promise<void> {
  const verified = await verifyServerBackup(resolve(backupDirArg));
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      command: 'verify',
      backupDir: verified.backupDir,
      driver: verified.manifest.driver,
      createdAt: verified.manifest.createdAt,
      fileCount: verified.manifest.files.length,
      identity: verified.manifest.identity,
    })}\n`,
  );
}

async function main(): Promise<void> {
  const [command = 'create', ...rest] = process.argv.slice(2);
  if (command === 'create') {
    await runCreate(process.env);
    return;
  }
  if (command === 'verify') {
    const target = rest[0];
    if (!target) {
      process.stderr.write('usage: backup/cli.js verify <backup-dir>\n');
      process.exit(2);
    }
    await runVerify(target);
    return;
  }
  process.stderr.write('usage: backup/cli.js create | verify <backup-dir>\n');
  process.exit(2);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'backup.failed', detail })}\n`);
  process.exit(1);
});
