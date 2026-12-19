/**
 * 回收站自动过期清扫 CLI。
 *
 * 用法：
 *   node dist/modules/plans/recycle-bin-cli.js sweep [--dry-run] [--now <iso>] [--limit <n>]
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { createLogger } from '../../logger.js';
import { sweepExpiredRecycleBin } from './recycleBin.js';

function usage(): string {
  return '用法：recycle-bin sweep [--dry-run] [--now <iso>] [--limit <n>]';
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
  if (command !== 'sweep') {
    process.stderr.write(`未知命令：${command}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }

  const rawLimit = option(argv, '--limit');
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    limit = Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(limit) || limit < 1) {
      process.stderr.write(`--limit 必须是正整数\n${usage()}\n`);
      process.exitCode = 2;
      return;
    }
  }
  const now = option(argv, '--now');
  const dryRun = argv.includes('--dry-run');

  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const db = createDatabase(config.databaseUrl, {
    max: config.dbPoolMax,
    ssl: config.dbSsl,
  });
  try {
    const report = await sweepExpiredRecycleBin(
      { db, config, logger },
      {
        ...(now ? { now } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    );
    process.stdout.write(
      `${JSON.stringify({ command: 'recycle-bin.sweep', ok: true, report }, null, 2)}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(
      `${JSON.stringify({ command: 'recycle-bin.sweep', ok: false, error: message })}\n`,
    );
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
