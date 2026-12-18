/**
 * 跨平台进程与端口工具：监听进程发现、命令行校验、PID 文件、终止进程。
 *
 * 安全约束：只终止能确认属于本仓库的 Node 服务（绝对入口路径，
 * 或旧版脚本以相对 `dist/index.js` 启动的进程）；其他进程一律拒绝自动停止。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PID_FILE_NAME = 'server.pid';

/** 解析 Windows `netstat -ano` 中监听指定端口的 PID。 */
export function parseNetstatListeners(output, port) {
  const pids = new Set();
  const suffix = `:${port}`;
  for (const line of String(output).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || parts[0].toUpperCase() !== 'TCP') continue;
    const local = parts[1];
    const foreign = parts[2];
    const pidToken = parts[parts.length - 1];
    if (!/^\d+$/.test(pidToken)) continue;
    const pid = Number(pidToken);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!local.endsWith(suffix) || !foreign.endsWith(':0')) continue;
    pids.add(pid);
  }
  return [...pids];
}

/** 解析 `lsof -t` 输出中的 PID。 */
export function parseLsofPids(output) {
  const pids = new Set();
  for (const line of String(output).split(/\r?\n/)) {
    const token = line.trim();
    if (!/^\d+$/.test(token)) continue;
    const pid = Number(token);
    if (pid > 0) pids.add(pid);
  }
  return [...pids];
}

/** 解析 `ss -ltnpH` 输出中的 `pid=...`。 */
export function parseSsPids(output) {
  const pids = new Set();
  for (const line of String(output).split(/\r?\n/)) {
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      if (pid > 0) pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * 查询监听指定 TCP 端口的进程 PID。
 *
 * @param {number} port 端口。
 * @param {NodeJS.Platform} [platform] 便于测试的平台参数。
 * @returns {number[]} 监听进程 PID 列表。
 */
export function findListeningPids(port, platform = process.platform) {
  if (platform === 'win32') {
    const pids = new Set();
    let powershellError = null;
    let netstatError = null;

    // 某些 Windows 环境下 netstat 不列出 libuv/Node 的监听套接字（表现为 PID 0
    // 或完全缺失），而 Get-NetTCPConnection 仍能看到真实监听进程，因此两者合并。
    const script =
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ' +
      `Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | ` +
      'Where-Object { $_.OwningProcess -gt 0 -and $_.RemotePort -eq 0 } | ' +
      'Select-Object -ExpandProperty OwningProcess -Unique';
    const powershell = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    );
    if (!powershell.error && powershell.status === 0) {
      for (const pid of parseLsofPids(powershell.stdout ?? '')) pids.add(pid);
    } else {
      powershellError = powershell.error
        ? powershell.error.message
        : String(powershell.stderr ?? '').trim() || `退出码 ${powershell.status}`;
    }

    const netstat = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
    if (!netstat.error && netstat.status === 0) {
      for (const pid of parseNetstatListeners(netstat.stdout ?? '', port)) pids.add(pid);
    } else {
      netstatError = netstat.error
        ? netstat.error.message
        : String(netstat.stderr ?? '').trim() || `退出码 ${netstat.status}`;
    }

    if (powershellError && netstatError) {
      throw new Error(
        `无法查询端口 ${port} 的占用进程（Get-NetTCPConnection：${powershellError}；netstat：${netstatError}）。`,
      );
    }
    return [...pids].sort((left, right) => left - right);
  }

  const lsof = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  if (!lsof.error && (lsof.status === 0 || lsof.status === 1)) {
    return parseLsofPids(lsof.stdout ?? '');
  }
  const lsofMessage = lsof.error
    ? lsof.error.message
    : String(lsof.stderr ?? '').trim() || `lsof 退出码 ${lsof.status}`;

  const ss = spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8' });
  if (!ss.error && ss.status === 0) {
    return parseSsPids(ss.stdout ?? '');
  }
  const ssMessage = ss.error
    ? ss.error.message
    : String(ss.stderr ?? '').trim() || `ss 退出码 ${ss.status}`;
  throw new Error(
    `无法查询端口 ${port} 的占用进程（lsof：${lsofMessage}；ss：${ssMessage}）。` +
      '请确认系统提供 lsof 或 ss，或手动释放端口后重试。',
  );
}

/** 判断 PID 对应进程是否仍存活。 */
export function isProcessAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/**
 * 读取进程命令行（尽力而为；权限不足或进程消失返回 null）。
 *
 * @param {number} pid 进程号。
 * @param {NodeJS.Platform} [platform] 便于测试的平台参数。
 * @returns {string | null} 命令行文本。
 */
export function queryProcessCommandLine(pid, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const script =
        '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ' +
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}"; ` +
        'if ($p) { $p.CommandLine }';
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      );
      if (result.error || result.status !== 0) return null;
      const text = String(result.stdout ?? '').trim();
      return text === '' ? null : text;
    }

    if (platform === 'linux' && existsSync(`/proc/${pid}/cmdline`)) {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const text = raw.split('\0').join(' ').trim();
      return text === '' ? null : text;
    }

    const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    if (result.error || result.status !== 0) return null;
    const text = String(result.stdout ?? '').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

function normalizeSlashes(value) {
  return value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

/**
 * 判断命令行是否属于本仓库的 `apps/server/dist/index.js`。
 *
 * 支持两类启动方式：
 * - 新脚本：传入绝对入口路径；
 * - 旧脚本/手工：在 apps/server 下以相对 `dist/index.js` 启动。
 */
export function isOurServerCommand(commandLine, serverDir, platform = process.platform) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return false;
  const lower = platform === 'win32';
  let command = normalizeSlashes(commandLine);
  let entry = normalizeSlashes(path.resolve(serverDir, 'dist', 'index.js'));
  if (lower) {
    command = command.toLowerCase();
    entry = entry.toLowerCase();
  }
  if (command.includes(entry)) return true;
  return /(?:^|[\s"'])dist\/index\.js(?=$|[\s"'])/.test(command);
}

export function pidFilePath(dataDir) {
  return path.join(dataDir, PID_FILE_NAME);
}

/** 读取 PID 文件；缺失或内容非法返回 null。 */
export function readPidFile(dataDir) {
  try {
    const raw = readFileSync(pidFilePath(dataDir), 'utf8').trim();
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 写入 PID 文件。 */
export function writePidFile(dataDir, pid) {
  mkdirSync(dataDir, { recursive: true });
  const file = pidFilePath(dataDir);
  writeFileSync(file, `${pid}\n`, 'utf8');
  return file;
}

/** 删除 PID 文件（不存在时忽略）。 */
export function removePidFile(dataDir) {
  rmSync(pidFilePath(dataDir), { force: true });
}

async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(100);
  }
  return !isProcessAlive(pid);
}

/**
 * 终止已确认属于本项目的旧服务进程。
 *
 * Windows 使用 taskkill（终止进程树）；POSIX 先 SIGTERM，超时再 SIGKILL。
 */
export async function terminateProcess(pid, { platform = process.platform, timeoutMs = 5000 } = {}) {
  const numeric = Number(pid);
  if (!isProcessAlive(numeric)) return;

  if (platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(numeric), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const exited = await waitForProcessExit(numeric, 3000);
    if (!exited) {
      const detail = String(result.stderr ?? '').trim() || result.error?.message || `taskkill 退出码 ${result.status}`;
      throw new Error(`无法停止旧服务进程 PID ${numeric}：${detail}`);
    }
    return;
  }

  try {
    process.kill(numeric, 'SIGTERM');
  } catch (error) {
    if (!error || error.code !== 'ESRCH') throw error;
  }
  if (await waitForProcessExit(numeric, timeoutMs)) return;

  try {
    process.kill(numeric, 'SIGKILL');
  } catch (error) {
    if (!error || error.code !== 'ESRCH') throw error;
  }
  if (!(await waitForProcessExit(numeric, 1500))) {
    throw new Error(`无法停止旧服务进程 PID ${numeric}。`);
  }
}

/** 尝试在给定地址上绑定端口，用于确认端口是否空闲（不依赖 OS 专用工具）。 */
export function canBindPort({ port, host = '0.0.0.0' } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        server.close();
      } catch {
        /* 忽略关闭失败 */
      }
      finish(false);
    }, 3000);
    server.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
    server.listen({ port, host, exclusive: true }, () => {
      clearTimeout(timer);
      server.close(() => finish(true));
    });
  });
}
