/**
 * 视觉回归固定渲染环境与 Docker 运行参数（纯函数，供脚本与门禁自测共用）。
 */

/** Playwright 官方镜像按 package-lock 版本登记不可变 multi-arch digest。 */
export const PLAYWRIGHT_IMAGE_DIGESTS = Object.freeze({
  '1.66.1': 'sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199',
});

export const VISUAL_NODE_MODULES_VOLUME = 'tripatlas-visual-node_modules';

export const DEFAULT_VISUAL_RUN_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_VISUAL_DOCKER_TIMEOUT_MS = 15 * 60 * 1000;

export const VISUAL_CONTAINER_SCRIPT = `set -euo pipefail
cd /work
marker=node_modules/.visual-lock-hash
if [ ! -f "$marker" ] || [ "$(cat "$marker")" != "$VISUAL_LOCK_HASH" ]; then
  npm ci --no-audit --no-fund
  printf '%s' "$VISUAL_LOCK_HASH" > "$marker"
fi
exec node tools/visual/run.mjs "$@"`;

export function resolvePlaywrightImage(playwrightVersion) {
  if (typeof playwrightVersion !== 'string' || playwrightVersion === '') {
    throw new Error('package-lock.json 缺少 node_modules/playwright 的已锁定版本');
  }
  const digest = PLAYWRIGHT_IMAGE_DIGESTS[playwrightVersion];
  if (typeof digest !== 'string' || digest === '') {
    throw new Error(
      `视觉回归 Playwright 镜像缺少 ${playwrightVersion} 的固定 digest，请在 tools/visual/config.mjs 登记后重试`,
    );
  }
  return `mcr.microsoft.com/playwright:v${playwrightVersion}-noble@${digest}`;
}

/** 容器内进程使用宿主 uid/gid（Windows 无 uid 时回退到镜像内 uid/gid 1000）。 */
export function resolveHostIdentity(uid = typeof process.getuid === 'function' ? process.getuid() : undefined, gid = typeof process.getgid === 'function' ? process.getgid() : undefined) {
  return {
    uid: Number.isInteger(uid) && uid >= 0 ? uid : 1000,
    gid: Number.isInteger(gid) && gid >= 0 ? gid : 1000,
  };
}

export function parseVisualTimeoutMs(raw, name) {
  const text = String(raw).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${name} 必须是正整数毫秒：${raw}`);
  }
  return Number.parseInt(text, 10);
}

export function resolveVisualRunTimeoutMs(env = process.env) {
  if (env.VISUAL_RUN_TIMEOUT_MS !== undefined && env.VISUAL_RUN_TIMEOUT_MS !== '') {
    return parseVisualTimeoutMs(env.VISUAL_RUN_TIMEOUT_MS, 'VISUAL_RUN_TIMEOUT_MS');
  }
  return DEFAULT_VISUAL_RUN_TIMEOUT_MS;
}

export function resolveVisualDockerTimeoutMs(env = process.env) {
  if (env.VISUAL_DOCKER_TIMEOUT_MS !== undefined && env.VISUAL_DOCKER_TIMEOUT_MS !== '') {
    return parseVisualTimeoutMs(env.VISUAL_DOCKER_TIMEOUT_MS, 'VISUAL_DOCKER_TIMEOUT_MS');
  }
  return DEFAULT_VISUAL_DOCKER_TIMEOUT_MS;
}

/** 首次（或回收旧 root 归属卷时）递归把命名卷改归运行用户；随后主容器以非 root 用户运行。 */
export function buildVolumeInitArgs({ image, volume, uid, gid }) {
  return [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'CHOWN',
    '-v',
    `${volume}:/deps`,
    '--entrypoint',
    'chown',
    image,
    '-R',
    `${uid}:${gid}`,
    '/deps',
  ];
}

export function buildDockerRunArgs({
  image,
  repoRoot,
  volume = VISUAL_NODE_MODULES_VOLUME,
  lockHash,
  uid,
  gid,
  containerName,
  extraEnv = {},
  visualArgs = [],
}) {
  const args = [
    'run',
    '--rm',
    '--init',
    '--name',
    containerName,
    '--user',
    `${uid}:${gid}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-v',
    `${repoRoot}:/work`,
    '--mount',
    `type=volume,source=${volume},target=/work/node_modules,volume-nocopy`,
    '-w',
    '/work',
    '-e',
    'HOME=/tmp',
    '-e',
    `VISUAL_LOCK_HASH=${lockHash}`,
  ];
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) args.push('-e', `${key}=${value}`);
  }
  args.push(image, 'bash', '-lc', VISUAL_CONTAINER_SCRIPT, '--', ...visualArgs);
  return args;
}

export function buildContainerRemoveArgs(containerName) {
  return ['rm', '-f', containerName];
}
