/**
 * 桌面端 Tauri 构建入口：从根 package.json 读取版本，避免在 Cargo/Tauri 配置重复维护版本号。
 * Linux 默认只打 AppImage（可通过参数覆盖）。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveReleaseVersion } from '../../../scripts/release/version.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const rawVersion = String(rootPkg.version ?? '').trim();
if (!rawVersion) throw new Error('根 package.json 缺少版本号');
const { version } = resolveReleaseVersion(rawVersion);

const args = process.argv.slice(2);
const hasBundles = args.some((arg) => arg === '--bundles' || arg.startsWith('--bundles='));
const effectiveArgs = [...args];
if (process.platform === 'linux' && !hasBundles) {
  effectiveArgs.push('--bundles', 'appimage');
}
const configOverride = JSON.stringify({ version });
const tauriArgs = ['tauri', 'build', '--config', configOverride, ...effectiveArgs];

const result = spawnSync('cargo', tauriArgs, {
  cwd: desktopRoot,
  stdio: 'inherit',
  env: process.env,
});
if (result.error) {
  console.error(`[desktop] 无法启动 cargo tauri：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
