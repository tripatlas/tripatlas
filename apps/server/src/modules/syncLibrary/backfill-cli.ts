/**
 * 历史回填 CLI：在维护窗口内按账号（可选单个计划）执行旧表到同步库的确定性回填。
 *
 * 用法：
 *   node dist/modules/syncLibrary/backfill-cli.js --account <userId> [--plan <planId>]
 *   node dist/modules/syncLibrary/backfill-cli.js --help
 *
 * 退出码：0 成功且无失败计划；1 执行失败或存在失败计划；2 参数错误。
 */
import { loadConfig } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import { runBackfillForAccount } from './backfill.js';
import { getMaintenanceWindow } from './maintenanceWindow.js';

function usage(): string {
  return [
    '用法：backfill-cli --account <userId> [--plan <planId>] [--now <iso>]',
    '',
    '  --account <userId>  必填，要回填的计划所属账号',
    '  --plan <planId>     可选，仅回填指定计划；省略时回填该账号全部符合资格的自有单人计划',
    '  --now <iso>         可选，注入固定当前时间（测试/演练用）',
    '  --help              显示帮助',
  ].join('\n');
}

interface ParsedArgs {
  account: string;
  planId?: string;
  now?: string;
}

function parseArgs(argv: readonly string[]): ParsedArgs | 'help' {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--account' || arg === '--plan' || arg === '--now') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`参数 ${arg} 缺少取值\n${usage()}`);
      }
      values[arg.slice(2)] = next;
      i += 1;
      continue;
    }
    throw new Error(`未知参数：${arg}\n${usage()}`);
  }
  if (!values['account']) {
    throw new Error(`缺少必填参数 --account\n${usage()}`);
  }
  return {
    account: values['account'],
    planId: values['plan'],
    now: values['now'],
  };
}

async function main(): Promise<void> {
  let parsed: ParsedArgs | 'help';
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed === 'help') {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, {
    max: config.dbPoolMax,
    ssl: config.dbSsl,
  });
  try {
    const window = await getMaintenanceWindow(db);
    if (!window.active) {
      throw new Error('回填必须在维护窗口停写期间执行，请先运行 sync-maintenance begin');
    }
    const report = await runBackfillForAccount({
      db,
      dataDir: config.dataDir,
      ownerUserId: parsed.account,
      planIds: parsed.planId ? [parsed.planId] : undefined,
      now: parsed.now,
    });
    const ok = report.failures.length === 0;
    process.stdout.write(`${JSON.stringify({ command: 'backfill', ok, ...report })}\n`);
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ command: 'backfill', ok: false, error: message })}\n`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
