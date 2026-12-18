#!/usr/bin/env node
/**
 * TripAtlas 跨平台一键启动入口。
 *
 * 核心逻辑全部集中在本脚本与 `scripts/start/` 目录；所有平台统一通过
 * `npm start` 或 `node scripts/start.mjs` 调用，不再维护按系统区分的包装脚本。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStartArgs, resolveStartupConfig, START_HELP, UsageError } from './start/config.mjs';
import { assertSafeClearTargets, clearHistoricalData } from './start/data.mjs';
import {
  assertNodeVersion,
  buildWorkspaces,
  ensureWorkspaceDependencies,
  findNpmCli,
} from './start/workspace.mjs';
import {
  startServerProcess,
  stopExistingService,
  waitForForegroundExit,
} from './start/service.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function main(argv) {
  let args;
  try {
    args = parseStartArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      console.error('使用 --help 查看用法。');
      return 2;
    }
    throw error;
  }
  if (args.help) {
    console.log(START_HELP);
    return 0;
  }

  assertNodeVersion();
  const config = resolveStartupConfig(args, { repoRoot: REPO_ROOT });

  let clearPlan = null;
  if (config.clearData) {
    if (config.databaseKind !== 'sqlite') {
      throw new Error('--clear-data 仅支持 SQLite（DATABASE_URL 为空或使用 file: 路径）。');
    }
    if (!config.sqliteFile) {
      throw new Error('--clear-data 仅支持基于文件的 SQLite，不支持内存数据库。');
    }
    clearPlan = assertSafeClearTargets({
      repoRoot: REPO_ROOT,
      serverDir: config.serverDir,
      dataDir: config.dataDir,
      backupDir: config.backupDir,
      sqliteFile: config.sqliteFile,
    });
  }

  const npmCli = findNpmCli();
  ensureWorkspaceDependencies({ repoRoot: REPO_ROOT, npmCli, skipInstall: config.skipInstall });
  buildWorkspaces({ repoRoot: REPO_ROOT, npmCli, skipBuild: config.skipBuild });
  await stopExistingService({ config });

  if (config.clearData && clearPlan) {
    const result = clearHistoricalData(clearPlan);
    console.log(
      `[启动] 已清理历史数据（保留 secrets${result.keptSecrets ? '，已有密钥目录未改动' : '，当前无已有密钥目录'}）。`,
    );
  }

  const server = await startServerProcess({ config });

  console.log('');
  console.log('TripAtlas 已启动');
  console.log(`  地址: http://localhost:${config.port}`);
  console.log(`  PID: ${server.pid}（${config.foreground ? '前台运行' : '后台运行'}）`);
  console.log(`  监听: ${config.host}:${config.port}`);
  console.log(`  数据目录: ${config.dataDir}`);
  console.log(`  历史数据: ${config.clearData ? '已清空' : '已保留'}`);
  if (config.defaultAdminEmail) console.log(`  默认管理员: ${config.defaultAdminEmail}`);
  if (!config.foreground) {
    console.log(`  日志: ${server.logOut}`);
    console.log(`        ${server.logErr}`);
  }
  console.log('');

  if (config.foreground) {
    return waitForForegroundExit({ child: server.child, dataDir: config.dataDir });
  }
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error('');
    console.error(`[启动失败] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
