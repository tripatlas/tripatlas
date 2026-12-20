/**
 * iOS 打包构建（需 macOS + Xcode + XcodeGen）。
 * 版本号统一从根 package.json 注入，不维护独立版本文件。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveReleaseVersion } from '../../../scripts/release/version.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const iosRoot = path.resolve(here, '..');
const repoRoot = path.resolve(iosRoot, '../..');

if (process.platform !== 'darwin') {
  console.error('[ios] iOS 客户端构建需在 macOS + Xcode 环境执行');
  process.exit(1);
}
const rootVersion = String(JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version ?? '').trim();
if (!rootVersion) throw new Error('根 package.json 缺少版本号');
const { version, versionCode } = resolveReleaseVersion(rootVersion);
const buildNumber = String(versionCode);

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: iosRoot, stdio: 'inherit', env });
  if (result.error) {
    console.error(`[ios] 无法执行 ${command}：${result.error.message}`);
    process.exit(1);
  }
  if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
}

run('node', ['scripts/sync-web.mjs']);
run('xcodegen', ['generate', '--spec', 'project.yml']);
const signingAllowed = process.env.IOS_ALLOW_SIGNING === 'true' ? 'YES' : 'NO';
run('xcodebuild', [
  '-project',
  'TripAtlas.xcodeproj',
  '-scheme',
  'TripAtlas',
  '-configuration',
  'Release',
  '-sdk',
  'iphoneos',
  '-archivePath',
  'build/TripAtlas.xcarchive',
  `MARKETING_VERSION=${version}`,
  `CURRENT_PROJECT_VERSION=${buildNumber}`,
  `CODE_SIGNING_ALLOWED=${signingAllowed}`,
  'archive',
]);
