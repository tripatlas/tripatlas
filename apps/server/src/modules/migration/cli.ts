/**
 * 账号导出/导入与运营单计划迁移 CLI。
 *
 * 用法：
 *   migration export-account --account <id|email> --package-dir <dir> --reason <text>
 *   migration import-account --package-dir <dir> --reason <text>
 *   migration migrate-plan --plan-id <id> --from-account <id|email> --to-account <id|email> --confirm-plan-id <id> --reason <text>
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { createLogger } from '../../logger.js';
import { exportAccountPackage, importAccountPackage } from './accountPackage.js';
import { migratePlanForOperator } from './operatorMigrate.js';

function usage(): string {
  return [
    '用法：',
    '  migration export-account --account <id|email> --package-dir <dir> --reason <text>',
    '  migration import-account --package-dir <dir> --reason <text>',
    '  migration migrate-plan --plan-id <id> --from-account <id|email> --to-account <id|email> --confirm-plan-id <id> --reason <text>',
  ].join('\n');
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
  const rest = argv.slice(1);
  let commandName = '';
  try {
    if (command === 'export-account') {
      commandName = 'migration.export-account';
      const account = option(rest, '--account');
      const packageDir = option(rest, '--package-dir');
      const reason = option(rest, '--reason');
      if (!account || !packageDir || !reason) {
        process.stderr.write(`缺少必填参数\n${usage()}\n`);
        process.exitCode = 2;
        return;
      }
      const config = loadConfig();
      const logger = createLogger({ level: config.logLevel, format: config.logFormat });
      const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
      try {
        const report = await exportAccountPackage(
          { db, config, logger },
          { account, packageDir, reason },
        );
        process.stdout.write(`${JSON.stringify({ command: commandName, ok: true, report }, null, 2)}\n`);
      } finally {
        await db.close();
      }
      return;
    }
    if (command === 'import-account') {
      commandName = 'migration.import-account';
      const packageDir = option(rest, '--package-dir');
      const reason = option(rest, '--reason');
      if (!packageDir || !reason) {
        process.stderr.write(`缺少必填参数\n${usage()}\n`);
        process.exitCode = 2;
        return;
      }
      const config = loadConfig();
      const logger = createLogger({ level: config.logLevel, format: config.logFormat });
      const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
      try {
        const report = await importAccountPackage(
          { db, config, logger },
          { packageDir, reason },
        );
        process.stdout.write(`${JSON.stringify({ command: commandName, ok: true, report }, null, 2)}\n`);
      } finally {
        await db.close();
      }
      return;
    }
    if (command === 'migrate-plan') {
      commandName = 'migration.migrate-plan';
      const planId = option(rest, '--plan-id');
      const fromAccount = option(rest, '--from-account');
      const toAccount = option(rest, '--to-account');
      const confirmPlanId = option(rest, '--confirm-plan-id');
      const reason = option(rest, '--reason');
      if (!planId || !fromAccount || !toAccount || !confirmPlanId || !reason) {
        process.stderr.write(`缺少必填参数\n${usage()}\n`);
        process.exitCode = 2;
        return;
      }
      const config = loadConfig();
      const logger = createLogger({ level: config.logLevel, format: config.logFormat });
      const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
      try {
        const report = await migratePlanForOperator({ db, logger }, {
          planId,
          fromAccount,
          toAccount,
          confirmPlanId,
          reason,
        });
        process.stdout.write(`${JSON.stringify({ command: commandName, ok: true, report }, null, 2)}\n`);
      } finally {
        await db.close();
      }
      return;
    }
    process.stderr.write(`未知命令：${command}\n${usage()}\n`);
    process.exitCode = 2;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const details =
      error && typeof error === 'object' && 'details' in error
        ? (error as { details?: unknown }).details
        : undefined;
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
    process.stdout.write(
      `${JSON.stringify({ command: commandName, ok: false, error: message, ...(code ? { code } : {}), ...(details ? { details } : {}) })}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
