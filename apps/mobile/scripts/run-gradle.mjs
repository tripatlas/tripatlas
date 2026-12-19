import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkJavaVersion } from './java-version.mjs';

const androidDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'android');
const args = process.argv.slice(2);

if (args.length === 0) {
  console.error('缺少 Gradle 任务参数');
  process.exit(1);
}

const java = checkJavaVersion();
if (!java.ok) {
  console.error(java.message);
  process.exit(1);
}

const isWindows = process.platform === 'win32';
const result = isWindows
  ? spawnSync('gradlew.bat', args, { cwd: androidDir, stdio: 'inherit', shell: true })
  : spawnSync('bash', ['gradlew', ...args], { cwd: androidDir, stdio: 'inherit' });

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
