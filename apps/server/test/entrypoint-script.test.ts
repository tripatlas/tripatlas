/**
 * 容器入口脚本与 Compose 停机宽限回归：
 * - 等待数据库与迁移阶段收到 SIGTERM 时转发给子进程、中止启动且不再进入后续阶段；
 * - 正常启动后通过 exec 把 PID 交给服务进程，直接接收停机信号；
 * - docker-compose 两个服务端的 stop_grace_period 默认值严格大于 SHUTDOWN_GRACE_MS 默认值。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const entrypointPath = resolve(here, '../../../docker/entrypoint.sh');
const composePath = resolve(here, '../../../docker-compose.yml');
const envExamplePath = resolve(here, '../../../.env.example');

const shProbe = spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' });
const CAN_RUN_POSIX_SIGNAL_TEST = process.platform !== 'win32' && !shProbe.error && shProbe.status === 0;

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function buildFakeNodeModule(): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    'const log = process.env.ENTRYPOINT_TEST_LOG;',
    'const mode = process.env.ENTRYPOINT_TEST_MODE;',
    'const script = process.argv[2] ?? "";',
    "const record = (line) => appendFileSync(log, line + '\\n');",
    // 裸 pending Promise 与信号监听不保活事件循环（Node 会以未决 TLA code 13 直接退出）；
    // 真实服务/等待进程有 socket/timer 句柄，这里用 ref 的 interval 模拟存活直至收到信号。
    'const waitForever = () => new Promise(() => { setInterval(() => {}, 60000); });',
    'const handleSignal = (name) => {',
    "  process.on('SIGTERM', () => { record(name + '-TERM'); process.exit(0); });",
    "  process.on('SIGINT', () => { record(name + '-INT'); process.exit(0); });",
    '};',
    // 必须先注册信号监听再写就绪标记：父进程轮询到标记就会立刻发信号，
    // 若先写标记后注册，高负载下调度间隙会让信号命中默认处理（直接被杀退出）。
    "if (script === 'apps/server/dist/db/wait-for-db.js') {",
    "  if (mode === 'hold-wait') {",
    "    handleSignal('wait');",
    "    record('wait-ready');",
    '    await waitForever();',
    '  }',
    "  record('wait-done');",
    '  process.exit(0);',
    '}',
    "if (script === 'apps/server/dist/db/migrate-cli.js') {",
    "  if (mode === 'hold-migrate') {",
    "    handleSignal('migrate');",
    "    record('migrate-ready');",
    '    await waitForever();',
    '  }',
    "  record('migrate-done');",
    '  process.exit(0);',
    '}',
    "if (script === 'apps/server/dist/index.js') {",
    "  handleSignal('server');",
    "  record('server-started');",
    '  await waitForever();',
    '}',
    "record('unexpected:' + script);",
    'process.exit(2);',
  ].join('\n');
}

interface Harness {
  root: string;
  logPath: string;
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>;
}

function startEntrypoint(mode: 'hold-wait' | 'hold-migrate' | 'normal'): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tripatlas-entrypoint-'));
  tempRoots.push(root);
  const binDir = join(root, 'bin');
  const logPath = join(root, 'events.log');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logPath, '');
  chmodSync(logPath, 0o666);
  chmodSync(root, 0o755);
  chmodSync(binDir, 0o755);

  const fakeNodeModule = join(root, 'fake-node.mjs');
  writeFileSync(fakeNodeModule, buildFakeNodeModule());
  const fakeNode = join(binDir, 'node');
  writeFileSync(
    fakeNode,
    `#!/bin/sh\nexec "$ENTRYPOINT_REAL_NODE" "$ENTRYPOINT_FAKE_NODE_SCRIPT" "$@"\n`,
  );
  chmodSync(fakeNode, 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    DATA_DIR: join(root, 'data'),
    BACKUP_DIR: join(root, 'backups'),
    PUID: '1000',
    PGID: '1000',
    ENTRYPOINT_REAL_NODE: process.execPath,
    ENTRYPOINT_FAKE_NODE_SCRIPT: fakeNodeModule,
    ENTRYPOINT_TEST_LOG: logPath,
    ENTRYPOINT_TEST_MODE: mode,
  };

  const child = spawn('sh', [entrypointPath], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>(
    (resolveExit, rejectExit) => {
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.on('error', rejectExit);
      child.on('close', (code, signal) => resolveExit({ code, signal, output }));
    },
  );

  return { root, logPath, child, exited };
}

async function waitForLog(logPath: string, expected: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(logPath) && readFileSync(logPath, 'utf8').includes(expected)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`等待入口脚本日志超时：${expected}`);
}

async function stopChild(child: ChildProcess, exited: Harness['exited']): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited.catch(() => undefined);
  }
}

describe('docker/entrypoint.sh 信号转发', () => {
  it.skipIf(!CAN_RUN_POSIX_SIGNAL_TEST)('等待数据库阶段收到 SIGTERM：转发终止子进程且不进入迁移/服务启动', async () => {
    const harness = startEntrypoint('hold-wait');
    try {
      await waitForLog(harness.logPath, 'wait-ready');
      harness.child.kill('SIGTERM');
      const result = await harness.exited;
      expect(result.code, result.output).toBe(143);
      const log = readFileSync(harness.logPath, 'utf8');
      expect(log).toContain('wait-TERM');
      expect(log).not.toContain('migrate-ready');
      expect(log).not.toContain('server-started');
      expect(result.output).toContain('forwarding to pid');
    } finally {
      await stopChild(harness.child, harness.exited);
    }
  });

  it.skipIf(!CAN_RUN_POSIX_SIGNAL_TEST)('迁移阶段收到 SIGTERM：转发终止迁移进程且不启动服务', async () => {
    const harness = startEntrypoint('hold-migrate');
    try {
      await waitForLog(harness.logPath, 'migrate-ready');
      harness.child.kill('SIGTERM');
      const result = await harness.exited;
      expect(result.code, result.output).toBe(143);
      const log = readFileSync(harness.logPath, 'utf8');
      expect(log).toContain('wait-done');
      expect(log).toContain('migrate-TERM');
      expect(log).not.toContain('server-started');
    } finally {
      await stopChild(harness.child, harness.exited);
    }
  });

  it.skipIf(!CAN_RUN_POSIX_SIGNAL_TEST)('等待与迁移成功后 exec 服务进程，SIGTERM 直接由服务进程处理', async () => {
    const harness = startEntrypoint('normal');
    try {
      await waitForLog(harness.logPath, 'server-started');
      harness.child.kill('SIGTERM');
      const result = await harness.exited;
      expect(result.code, result.output).toBe(0);
      const lines = readFileSync(harness.logPath, 'utf8').trim().split('\n');
      expect(lines).toEqual(['wait-done', 'migrate-done', 'server-started', 'server-TERM']);
    } finally {
      await stopChild(harness.child, harness.exited);
    }
  });
});

describe('容器镜像与 Compose 权限收敛', () => {
  it('Dockerfile 与 Compose 的基础镜像固定 digest，三个服务启用 no-new-privileges 与能力收敛', () => {
    const dockerfile = readFileSync(resolve(here, '../../../Dockerfile'), 'utf8');
    const compose = readFileSync(composePath, 'utf8');
    const nodeImage = /^FROM\s+(node:24-bookworm-slim@sha256:[0-9a-f]{64})\s+AS\s+(builder|runtime)\s*$/gm;
    const nodeMatches = [...dockerfile.matchAll(nodeImage)];
    expect(nodeMatches).toHaveLength(2);
    expect(nodeMatches.map((match) => match[2]).sort()).toEqual(['builder', 'runtime']);
    expect(nodeMatches[0]?.[1]).toBe(nodeMatches[1]?.[1]);
    expect(compose).toMatch(/^\s*image:\s*postgres:16-alpine@sha256:[0-9a-f]{64}$/m);

    expect(compose.match(/^\s*- no-new-privileges:true$/gm)).toHaveLength(3);
    expect(compose.match(/^\s*cap_drop:\s*\n\s*- ALL$/gm)).toHaveLength(3);
    for (const capability of ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']) {
      expect(compose.match(new RegExp(`^\\s*- ${capability}$`, 'gm'))).toHaveLength(3);
    }
  });
});

describe('docker-compose 停机宽限', () => {
  it('两个服务端的 stop_grace_period 默认值严格大于 SHUTDOWN_GRACE_MS 默认值与 .env.example', () => {
    const compose = readFileSync(composePath, 'utf8');
    const shutdownDefault = compose.match(/SHUTDOWN_GRACE_MS:\s*\$\{SHUTDOWN_GRACE_MS:-(\d+)\}/)?.[1] ?? '';
    expect(shutdownDefault).not.toBe('');
    const shutdownMs = Number(shutdownDefault);

    const stopValues = [...compose.matchAll(/^\s*stop_grace_period:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    expect(stopValues).toHaveLength(2);
    for (const raw of stopValues) {
      const seconds = /^\$\{STOP_GRACE_PERIOD:-(\d+)s\}$/.exec(raw ?? '')?.[1];
      expect(seconds, `无法识别的 stop_grace_period：${raw}`).toBeTruthy();
      expect(Number(seconds) * 1000).toBeGreaterThan(shutdownMs);
    }

    const envExample = readFileSync(envExamplePath, 'utf8');
    const exampleShutdownMs = Number(envExample.match(/^SHUTDOWN_GRACE_MS=(\d+)$/m)?.[1] ?? '');
    const exampleStopSeconds = Number(envExample.match(/^STOP_GRACE_PERIOD=(\d+)s$/m)?.[1] ?? '');
    expect(exampleShutdownMs).toBeGreaterThan(0);
    expect(exampleStopSeconds * 1000).toBeGreaterThan(exampleShutdownMs);
  });
});
