/**
 * 单条数据物理清除 CLI（后台合规 / GC 入口）。
 *
 * 用法：
 *   node dist/modules/compliance/cli.js purge --plan-id <id> --kind <kind> --id <entityId> --reason <text> [--dry-run]
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { createLogger } from '../../logger.js';
import { purgeSingleEntity, type ComplianceEntityKind } from './purgeSingle.js';

function usage(): string {
  return '用法：compliance purge --plan-id <id> --kind <itinerary_version|expense|attachment> --id <entityId> --reason <text> [--dry-run]';
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (command !== 'purge') {
    process.stderr.write(`未知命令：${command}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }

  const planId = option(argv, '--plan-id');
  const kind = option(argv, '--kind');
  const entityId = option(argv, '--id');
  const reason = option(argv, '--reason');
  if (!planId || !kind || !entityId || !reason) {
    process.stderr.write(`缺少必填参数\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (kind !== 'itinerary_version' && kind !== 'expense' && kind !== 'attachment') {
    process.stderr.write(`--kind 仅支持 itinerary_version、expense、attachment\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  const dryRun = argv.includes('--dry-run');

  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const db = createDatabase(config.databaseUrl, {
    max: config.dbPoolMax,
    ssl: config.dbSsl,
  });
  try {
    const report = await purgeSingleEntity(
      { db, config, logger },
      {
        planId,
        kind: kind as ComplianceEntityKind,
        entityId,
        reason,
        ...(dryRun ? { dryRun: true } : {}),
      },
    );
    const ok = report.status !== 'blocked';
    process.stdout.write(
      `${JSON.stringify({ command: 'compliance.purge', ok, report }, null, 2)}\n`,
    );
    if (!ok) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(
      `${JSON.stringify({ command: 'compliance.purge', ok: false, error: message })}\n`,
    );
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
