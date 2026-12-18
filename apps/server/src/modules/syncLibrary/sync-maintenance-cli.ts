/**
 * 同步回填维护窗口 CLI：在回填期间暂停服务端写入。
 *
 * 用法：
 *   node dist/modules/syncLibrary/sync-maintenance-cli.js begin --reason backfill --owner ops
 *   node dist/modules/syncLibrary/sync-maintenance-cli.js status
 *   node dist/modules/syncLibrary/sync-maintenance-cli.js end
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import {
  beginMaintenanceWindow,
  endMaintenanceWindow,
  getMaintenanceWindow,
} from './maintenanceWindow.js';

function usage(): string {
  return [
    '用法：sync-maintenance <begin|status|end> [--reason <原因>] [--owner <操作者>] [--now <iso>]',
    '  begin   激活维护窗口（停写），需提供原因与操作者（默认 operator）',
    '  status  查看当前窗口状态',
    '  end     结束维护窗口并恢复写入',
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
  if (command !== 'begin' && command !== 'status' && command !== 'end') {
    process.stderr.write(`未知命令：${command}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (command === 'begin' && !option(argv, '--reason')) {
    process.stderr.write(`begin 必须提供 --reason\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, {
    max: config.dbPoolMax,
    ssl: config.dbSsl,
  });
  try {
    const now = option(argv, '--now');
    const state =
      command === 'begin'
        ? await beginMaintenanceWindow(db, {
            reason: option(argv, '--reason') ?? 'backfill',
            owner: option(argv, '--owner') ?? 'operator',
            ...(now ? { now } : {}),
          })
        : command === 'end'
          ? await endMaintenanceWindow(db, now)
          : await getMaintenanceWindow(db);
    process.stdout.write(`${JSON.stringify({ command: `maintenance.${command}`, ok: true, window: state })}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ command: `maintenance.${command}`, ok: false, error: message })}\n`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
