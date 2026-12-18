/**
 * 服务生命周期：停止旧服务、创建日志、启动新进程、健康检查与前台退出处理。
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  canBindPort,
  findListeningPids,
  isOurServerCommand,
  isProcessAlive,
  queryProcessCommandLine,
  readPidFile,
  removePidFile,
  terminateProcess,
  writePidFile,
} from './process.mjs';

const READY_TIMEOUT_MS = 30_000;
const READY_INTERVAL_MS = 500;

/** 健康检查使用的本地主机：0.0.0.0 走 127.0.0.1，IPv6 通配走 ::1。 */
export function localProbeHost(host) {
  if (!host || host === '0.0.0.0' || host === 'localhost') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

/** 单次请求 `/readyz`；使用短连接，避免后台模式因 keep-alive 延迟退出。 */
export function probeReady(port, host = '127.0.0.1', timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const request = http.get(
      {
        hostname: host,
        port,
        path: '/readyz',
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
        headers: { connection: 'close' },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            finish({ ready: false, status: response.statusCode });
            return;
          }
          try {
            const parsed = JSON.parse(body);
            finish({ ready: parsed?.status === 'ready', status: response.statusCode });
          } catch {
            finish({ ready: false, status: response.statusCode });
          }
        });
        response.on('error', () => finish({ ready: false }));
      },
    );
    request.on('timeout', () => {
      request.destroy(Object.assign(new Error('readyz timeout'), { code: 'ETIMEDOUT' }));
    });
    request.on('error', () => finish({ ready: false }));
  });
}

/**
 * 轮询 `/readyz` 直到就绪、进程退出或超时。
 *
 * @param {{ port: number, host?: string, pid?: number, timeoutMs?: number, intervalMs?: number, probe?: typeof probeReady }} options
 */
export async function waitForReady({
  port,
  host = '0.0.0.0',
  pid,
  timeoutMs = READY_TIMEOUT_MS,
  intervalMs = READY_INTERVAL_MS,
  probe = probeReady,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  const probeHost = localProbeHost(host);
  let lastStatus = null;

  while (Date.now() < deadline) {
    if (pid && !isProcessAlive(pid)) {
      throw new Error(`服务进程已提前退出（PID ${pid}）。`);
    }
    const result = await probe(port, probeHost, 1000);
    if (result.ready) return result;
    if (typeof result.status === 'number') lastStatus = result.status;
    await delay(intervalMs);
  }

  const detail = lastStatus ? `，最后一次状态码 ${lastStatus}` : '';
  throw new Error(`服务未在 ${Math.round(timeoutMs / 1000)} 秒内就绪（/readyz${detail}）。`);
}

/** 读取日志末尾若干行，用于启动失败时排障。 */
export function tailLogs(logPaths, maxLines = 30) {
  const sections = [];
  for (const logPath of logPaths) {
    if (!logPath || !existsSync(logPath)) continue;
    try {
      const lines = readFileSync(logPath, 'utf8').trimEnd().split(/\r?\n/);
      const tail = lines.slice(-maxLines).join('\n');
      if (tail.trim() !== '') sections.push(`${logPath}:\n${tail}`);
    } catch {
      /* 日志读取失败不影响主错误抛出 */
    }
  }
  return sections.join('\n');
}

/**
 * 停止占用目标端口的旧服务。只停止可确认属于本项目的进程。
 *
 * @param {{ config: any, log?: (line: string) => void }} options
 */
export async function stopExistingService({ config, log = console.log }) {
  const { port, host, dataDir, serverDir } = config;
  const ownPids = new Set();
  const foreignPids = new Map();

  const pidFromFile = readPidFile(dataDir);
  if (pidFromFile) {
    if (isProcessAlive(pidFromFile)) {
      const commandLine = queryProcessCommandLine(pidFromFile);
      if (isOurServerCommand(commandLine, serverDir)) {
        ownPids.add(pidFromFile);
      } else {
        log(`[启动] 忽略失效的 PID 文件（PID ${pidFromFile} 不是本项目服务）。`);
        removePidFile(dataDir);
      }
    } else {
      removePidFile(dataDir);
    }
  }

  const listeningPids = findListeningPids(port);
  for (const pid of listeningPids) {
    if (ownPids.has(pid)) continue;
    if (!isProcessAlive(pid)) continue;
    const commandLine = queryProcessCommandLine(pid);
    if (isOurServerCommand(commandLine, serverDir)) {
      ownPids.add(pid);
    } else {
      foreignPids.set(pid, commandLine);
    }
  }

  if (foreignPids.size > 0) {
    const detail = [...foreignPids.entries()]
      .map(([pid, commandLine]) => (commandLine ? `PID ${pid}（${commandLine}）` : `PID ${pid}`))
      .join('；');
    throw new Error(
      `端口 ${port} 已被其他进程占用：${detail}。不会自动停止非本项目进程，请释放端口或使用 --port 指定其他端口。`,
    );
  }

  for (const pid of ownPids) {
    log(`[启动] 停止旧服务 PID ${pid}…`);
    await terminateProcess(pid);
  }
  if (ownPids.size > 0 || pidFromFile !== null) removePidFile(dataDir);

  if (listeningPids.length > 0 || ownPids.size > 0) {
    const deadline = Date.now() + 10_000;
    let released = false;
    while (Date.now() < deadline) {
      const remaining = findListeningPids(port);
      if (remaining.length === 0 && (await canBindPort({ port, host }))) {
        released = true;
        break;
      }
      await delay(250);
    }
    if (!released) {
      const remaining = findListeningPids(port);
      const suffix = remaining.length > 0 ? `（仍被 PID ${remaining.join('、')} 占用）` : '';
      throw new Error(`等待端口 ${port} 释放超时${suffix}。`);
    }
    return;
  }

  if (!(await canBindPort({ port, host }))) {
    throw new Error(
      `端口 ${port} 当前不可用：可能被无法识别的进程占用，或当前用户无权绑定。请更换 --port 或手动检查。`,
    );
  }
}

function waitForSpawn(child) {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve();
    };
    const onError = (error) => {
      child.off('spawn', onSpawn);
      reject(error);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/**
 * 启动服务端并等待 `/readyz` 就绪。
 *
 * @param {{ config: any, log?: (line: string) => void }} options
 * @returns {Promise<{ child: import('node:child_process').ChildProcess, pid: number, logOut: string, logErr: string }>}
 */
export async function startServerProcess({ config, log = console.log }) {
  const { dataDir, serverDir, envFile, envFileExists, cliEnv, foreground, port, host } = config;
  const entry = path.join(serverDir, 'dist', 'index.js');
  if (!existsSync(entry)) {
    throw new Error(`缺少服务端构建产物 ${entry}，请去掉 --skip-build 重新构建。`);
  }

  mkdirSync(dataDir, { recursive: true });
  const logOut = path.join(dataDir, 'server.out.log');
  const logErr = path.join(dataDir, 'server.err.log');
  const args = [...(envFileExists ? [`--env-file=${envFile}`] : []), entry];
  const childEnv = { ...process.env, ...cliEnv };

  log(foreground ? '[启动] 前台启动服务端…' : '[启动] 后台启动服务端…');

  const child = await (async () => {
    if (foreground) {
      const spawned = spawn(process.execPath, args, {
        cwd: serverDir,
        env: childEnv,
        stdio: 'inherit',
      });
      await waitForSpawn(spawned);
      return spawned;
    }

    const outFd = openSync(logOut, 'w');
    const errFd = openSync(logErr, 'w');
    try {
      const spawned = spawn(process.execPath, args, {
        cwd: serverDir,
        env: childEnv,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      });
      await waitForSpawn(spawned);
      return spawned;
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
  })();

  const pid = child.pid;
  if (!pid) throw new Error('服务进程未能启动（缺少 PID）。');
  writePidFile(dataDir, pid);

  try {
    await waitForReady({ port, host, pid });
  } catch (error) {
    await terminateProcess(pid).catch(() => undefined);
    removePidFile(dataDir);
    const tail = tailLogs([logErr, logOut]);
    const suffix = tail ? `\n--- 服务日志（末尾）---\n${tail}` : '';
    throw new Error(`${error instanceof Error ? error.message : String(error)}${suffix}`);
  }

  if (!foreground) child.unref();
  return { child, pid, logOut, logErr };
}

/**
 * 前台模式下等待服务退出，并把 Ctrl+C / SIGTERM 转发给子进程。
 *
 * @param {{ child: import('node:child_process').ChildProcess, dataDir: string }} options
 * @returns {Promise<number>} 退出码。
 */
export async function waitForForegroundExit({ child, dataDir }) {
  let requestedSignal = null;
  const forward = (signal) => {
    if (requestedSignal) return;
    requestedSignal = signal;
    if (isProcessAlive(child.pid)) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* 子进程已退出时忽略 */
      }
    }
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    const result = await new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      const onExit = (code, signal) => {
        child.off('error', onError);
        resolve({ code, signal });
      };
      const onError = (error) => {
        child.off('exit', onExit);
        reject(error);
      };
      child.once('exit', onExit);
      child.once('error', onError);
    });
    if (typeof result.code === 'number') return result.code;
    if (requestedSignal === 'SIGINT') return 130;
    if (requestedSignal === 'SIGTERM') return 143;
    return result.signal ? 1 : 0;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    removePidFile(dataDir);
  }
}
