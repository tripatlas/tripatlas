/**
 * 删除可再生的构建、视觉回归与 Android 同步/构建产物。
 *
 * 仅处理 CLEAN_TARGETS 白名单，不触碰 .env*、服务端数据、密钥/签名、
 * node_modules、.slim/deepwork 或任何未忽略的源码。
 */
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CLEAN_TARGETS = Object.freeze([
  'apps/server/dist',
  'apps/web/dist',
  'apps/mobile/dist',
  'packages/core/dist',
  'coverage',
  'tools/visual/dist',
  'tools/visual/artifacts',
  'apps/mobile/android/build',
  'apps/mobile/android/app/build',
  'apps/mobile/android/capacitor-cordova-android-plugins',
  'apps/mobile/android/app/src/main/assets/public',
  'apps/mobile/android/app/src/main/assets/capacitor.config.json',
  'apps/mobile/android/app/src/main/assets/capacitor.plugins.json',
]);

export function cleanWorkspace(root = process.cwd(), { dryRun = false } = {}) {
  const base = resolve(root);
  const results = [];
  for (const target of CLEAN_TARGETS) {
    const absolute = resolve(base, target);
    const rel = relative(base, absolute);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`清理目标超出仓库目录：${target}`);
    }
    if (!existsSync(absolute)) {
      results.push({ path: target, action: 'absent' });
      continue;
    }
    if (!dryRun) rmSync(absolute, { recursive: true, force: true });
    results.push({ path: target, action: dryRun ? 'would-remove' : 'removed' });
  }
  return results;
}

function parseArgs(argv) {
  let dryRun = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return { dryRun, help };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (options.help) {
    console.log('用法：npm run clean [-- --dry-run]');
    console.log('按白名单删除可再生的构建、视觉回归与 Android 同步/构建产物；--dry-run 只列出目标。');
    return;
  }

  try {
    const results = cleanWorkspace(process.cwd(), { dryRun: options.dryRun });
    let changed = 0;
    for (const item of results) {
      if (item.action === 'absent') continue;
      changed += 1;
      console.log(`[clean] ${item.action === 'would-remove' ? '将删除' : '已删除'} ${item.path}`);
    }
    if (options.dryRun) {
      console.log(`[clean] 演练完成：将删除 ${changed} 个目标，未做任何删除。`);
    } else {
      console.log(`[clean] 清理完成：已删除 ${changed} 个目标。`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main();
}
