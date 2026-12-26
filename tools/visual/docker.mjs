/**
 * 在固定 Playwright 镜像中运行视觉回归。
 *
 * 本地（Windows / macOS / Linux）与 CI 共用同一套 Linux 浏览器与字体环境；
 * 依赖安装在命名卷内，避免宿主 node_modules（例如 Windows 原生二进制）污染容器。
 * 镜像按 multi-arch digest 固定，容器以当前宿主用户（非 root）运行并移除全部 capability；
 * 超时或收到 SIGINT/SIGTERM 时强制移除容器并返回非零退出码。
 *
 * 用法：
 *   node tools/visual/docker.mjs
 *   node tools/visual/docker.mjs --update --page=draft-preview --target=desktop
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  VISUAL_NODE_MODULES_VOLUME,
  buildContainerRemoveArgs,
  buildDockerRunArgs,
  buildVolumeInitArgs,
  resolveHostIdentity,
  resolvePlaywrightImage,
  resolveVisualDockerTimeoutMs,
} from './config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const LOCK_PATH = resolve(REPO_ROOT, 'package-lock.json');

function readPlaywrightVersion() {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  return lock.packages?.['node_modules/playwright']?.version;
}

function runContainer(dockerArgs, containerName, timeoutMs) {
  return new Promise((resolveExit) => {
    const child = spawn('docker', dockerArgs, { stdio: 'inherit' });
    let termination = null;
    let spawnError = null;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      resolveExit(code);
    };

    const stopContainer = () => {
      spawnSync('docker', buildContainerRemoveArgs(containerName), { stdio: 'ignore', timeout: 15_000 });
    };

    const onSignal = (signal) => {
      if (termination) return;
      termination = signal;
      stopContainer();
      child.kill(signal);
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    const timer = setTimeout(() => {
      if (termination) return;
      termination = 'TIMEOUT';
      console.error(`视觉回归 Docker 运行超过 ${timeoutMs}ms，正在终止容器…`);
      stopContainer();
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (code) => {
      if (spawnError) {
        console.error(spawnError.message);
        finish(1);
        return;
      }
      if (termination === 'SIGINT') finish(130);
      else if (termination === 'SIGTERM') finish(143);
      else if (termination === 'TIMEOUT') finish(1);
      else finish(code ?? 1);
    });
  });
}

async function main() {
  const image = resolvePlaywrightImage(readPlaywrightVersion());
  const timeoutMs = resolveVisualDockerTimeoutMs(process.env);
  const identity = resolveHostIdentity(
    typeof process.getuid === 'function' ? process.getuid() : undefined,
    typeof process.getgid === 'function' ? process.getgid() : undefined,
  );
  const lockHash = createHash('sha256').update(readFileSync(LOCK_PATH)).digest('hex');

  const dockerCheck = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 30_000 });
  if (dockerCheck.error || dockerCheck.status !== 0) {
    console.error('无法使用 Docker：请确认已安装并启动 Docker（Docker Desktop / daemon）后重试。');
    return 1;
  }

  const volumeInit = spawnSync(
    'docker',
    buildVolumeInitArgs({
      image,
      volume: VISUAL_NODE_MODULES_VOLUME,
      uid: identity.uid,
      gid: identity.gid,
    }),
    { stdio: 'inherit', timeout: 600_000 },
  );
  if (volumeInit.error) {
    console.error(volumeInit.error.message);
    return 1;
  }
  if (volumeInit.status !== 0) {
    console.error(`初始化视觉回归依赖卷权限失败（exit ${volumeInit.status ?? 'signal'}）。`);
    return 1;
  }

  const containerName = `tripatlas-visual-${process.pid}-${Date.now().toString(36)}`;
  const extraEnv = {};
  if (process.env.VISUAL_MAX_DIFF_PIXELS !== undefined) {
    extraEnv.VISUAL_MAX_DIFF_PIXELS = process.env.VISUAL_MAX_DIFF_PIXELS;
  }
  if (process.env.VISUAL_RUN_TIMEOUT_MS !== undefined) {
    extraEnv.VISUAL_RUN_TIMEOUT_MS = process.env.VISUAL_RUN_TIMEOUT_MS;
  }
  const dockerArgs = buildDockerRunArgs({
    image,
    repoRoot: REPO_ROOT,
    volume: VISUAL_NODE_MODULES_VOLUME,
    lockHash,
    uid: identity.uid,
    gid: identity.gid,
    containerName,
    extraEnv,
    visualArgs: process.argv.slice(2),
  });
  return runContainer(dockerArgs, containerName, timeoutMs);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
