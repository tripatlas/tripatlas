/**
 * 在固定 Playwright 镜像中运行视觉回归。
 *
 * 本地（Windows / macOS / Linux）与 CI 共用同一套 Linux 浏览器与字体环境；
 * 依赖安装在命名卷内，避免宿主 node_modules（例如 Windows 原生二进制）污染容器。
 *
 * 用法：
 *   node tools/visual/docker.mjs
 *   node tools/visual/docker.mjs --update --page=draft-preview --target=desktop
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const LOCK_PATH = resolve(REPO_ROOT, 'package-lock.json');
const NODE_MODULES_VOLUME = 'tripatlas-visual-node_modules';

const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
const playwrightVersion = lock.packages?.['node_modules/playwright']?.version;
if (typeof playwrightVersion !== 'string' || playwrightVersion === '') {
  throw new Error('package-lock.json 缺少 node_modules/playwright 的已锁定版本');
}
const IMAGE = `mcr.microsoft.com/playwright:v${playwrightVersion}-noble`;

const dockerCheck = spawnSync('docker', ['info'], { stdio: 'ignore' });
if (dockerCheck.error || dockerCheck.status !== 0) {
  console.error('无法使用 Docker：请确认已安装并启动 Docker（Docker Desktop / daemon）后重试。');
  process.exit(1);
}

const lockHash = createHash('sha256').update(readFileSync(LOCK_PATH)).digest('hex');

const containerScript = `set -euo pipefail
cd /work
marker=node_modules/.visual-lock-hash
if [ ! -f "$marker" ] || [ "$(cat "$marker")" != "$VISUAL_LOCK_HASH" ]; then
  npm ci --no-audit --no-fund
  printf '%s' "$VISUAL_LOCK_HASH" > "$marker"
fi
exec node tools/visual/run.mjs "$@"`;

const dockerArgs = [
  'run',
  '--rm',
  '-v',
  `${REPO_ROOT}:/work`,
  '--mount',
  `type=volume,source=${NODE_MODULES_VOLUME},target=/work/node_modules,volume-nocopy`,
  '-w',
  '/work',
  '-e',
  `VISUAL_LOCK_HASH=${lockHash}`,
];
if (process.env.VISUAL_MAX_DIFF_PIXELS !== undefined) {
  dockerArgs.push('-e', `VISUAL_MAX_DIFF_PIXELS=${process.env.VISUAL_MAX_DIFF_PIXELS}`);
}
dockerArgs.push(IMAGE, 'bash', '-lc', containerScript, '--', ...process.argv.slice(2));

const result = spawnSync('docker', dockerArgs, { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
