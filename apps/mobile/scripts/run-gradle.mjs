import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveReleaseVersion } from '../../../scripts/release/version.mjs';
import { checkJavaVersion } from './java-version.mjs';

export function gradleVersionArgs(root) {
  const packagePath = path.join(root, 'package.json');
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error(`${packagePath} 缺少 version 字段`);
  }
  const release = resolveReleaseVersion(pkg.version);
  return [
    `-PtripatlasVersionName=${release.version}`,
    `-PtripatlasVersionCode=${release.versionCode}`,
  ];
}

export function buildGradleArgs(args, root) {
  return [...gradleVersionArgs(root), ...args];
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('缺少 Gradle 任务参数');
    process.exit(1);
  }

  const mobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = path.resolve(mobileDir, '..', '..');
  const androidDir = path.join(mobileDir, 'android');
  let gradleArgs;
  try {
    gradleArgs = buildGradleArgs(args, repoRoot);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const java = checkJavaVersion();
  if (!java.ok) {
    console.error(java.message);
    process.exit(1);
  }

  const isWindows = process.platform === 'win32';
  const result = isWindows
    ? spawnSync('gradlew.bat', gradleArgs, { cwd: androidDir, stdio: 'inherit', shell: true })
    : spawnSync('bash', ['gradlew', ...gradleArgs], { cwd: androidDir, stdio: 'inherit' });

  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
