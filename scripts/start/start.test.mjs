import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseStartArgs,
  resolveSqliteFile,
  resolveStartupConfig,
  START_HELP,
  UsageError,
} from './config.mjs';
import { assertSafeClearTargets, clearHistoricalData, isSameOrAncestor } from './data.mjs';
import {
  isOurServerCommand,
  parseLsofPids,
  parseNetstatListeners,
  parseSsPids,
} from './process.mjs';
import { localProbeHost, waitForReady } from './service.mjs';
import {
  assertNodeVersion,
  discoverWorkspacePackages,
  findNpmCli,
  missingWorkspaceLinks,
} from './workspace.mjs';

function makeTempRepo(t) {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'tripatlas-start-test-'));
  const serverDir = path.join(repoRoot, 'apps', 'server');
  mkdirSync(serverDir, { recursive: true });
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  return { repoRoot, serverDir };
}

test('parseStartArgs 解析启动参数与标志', () => {
  const args = parseStartArgs([
    '--port',
    '8090',
    '--host',
    '127.0.0.1',
    '--clear-data',
    '--skip-build',
    '--foreground',
  ]);
  assert.equal(args.port, '8090');
  assert.equal(args.host, '127.0.0.1');
  assert.equal(args.clearData, true);
  assert.equal(args.skipBuild, true);
  assert.equal(args.foreground, true);
  assert.equal(args.clearData, true);
  assert.equal(parseStartArgs(['--port=8091']).port, '8091');
  assert.equal(parseStartArgs(['-h']).help, true);
  assert.throws(() => parseStartArgs(['--unknown']), UsageError);
  assert.throws(() => parseStartArgs(['positional']), UsageError);
  assert.match(START_HELP, /--clear-data/);
  assert.match(START_HELP, /--foreground/);
});

test('resolveStartupConfig 按 CLI > 进程环境 > .env > 默认值解析', (t) => {
  const { repoRoot, serverDir } = makeTempRepo(t);
  writeFileSync(
    path.join(serverDir, '.env'),
    [
      'PORT=8091',
      'HOST=127.0.0.1',
      'DATABASE_URL=file:./data/trip.db',
      'DATA_DIR=./data',
      'BACKUP_DIR=./backups',
      'DEFAULT_ADMIN=admin@example.com',
      'DEFAULT_PASSWORD=password1234',
      'LOG_LEVEL=debug',
      'LOG_FORMAT=pretty',
      '',
    ].join('\n'),
    'utf8',
  );

  const config = resolveStartupConfig(parseStartArgs(['--port', '8093']), {
    repoRoot,
    processEnv: { PORT: '8092' },
  });
  assert.equal(config.port, 8093);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.envFile, path.join(serverDir, '.env'));
  assert.equal(config.envFileExists, true);
  assert.equal(config.dataDir, path.join(serverDir, 'data'));
  assert.equal(config.backupDir, path.join(serverDir, 'backups'));
  assert.equal(config.databaseUrl, 'file:./data/trip.db');
  assert.equal(config.databaseKind, 'sqlite');
  assert.equal(config.sqliteFile, path.join(serverDir, 'data', 'trip.db'));
  assert.equal(config.defaultAdminEmail, 'admin@example.com');
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.logFormat, 'pretty');
  assert.equal(config.cliEnv.PORT, '8093');
  assert.equal(config.env.PROCESS_ONLY, undefined);
});

test('CLI 路径与配置覆盖会传给服务端，且默认值保持一致', (t) => {
  const { repoRoot, serverDir } = makeTempRepo(t);
  const config = resolveStartupConfig(
    parseStartArgs([
      '--data-dir',
      './alt-data',
      '--backup-dir',
      './alt-backups',
      '--database-url',
      'file:./alt-data/custom.db',
      '--admin-email',
      'Boss@Example.com',
    ]),
    { repoRoot, processEnv: { DATA_DIR: './ignored', DEFAULT_PASSWORD: 'password5678' } },
  );
  assert.equal(config.dataDir, path.join(serverDir, 'alt-data'));
  assert.equal(config.backupDir, path.join(serverDir, 'alt-backups'));
  assert.equal(config.sqliteFile, path.join(serverDir, 'alt-data', 'custom.db'));
  assert.equal(config.cliEnv.DATA_DIR, path.join(serverDir, 'alt-data'));
  assert.equal(config.cliEnv.BACKUP_DIR, path.join(serverDir, 'alt-backups'));
  assert.equal(config.cliEnv.DEFAULT_ADMIN, 'Boss@Example.com');
  assert.equal(config.defaultAdminEmail, 'boss@example.com');

  const defaults = resolveStartupConfig(parseStartArgs([]), { repoRoot, processEnv: {} });
  assert.equal(defaults.port, 8080);
  assert.equal(defaults.host, '0.0.0.0');
  assert.equal(defaults.dataDir, path.join(serverDir, 'data'));
  assert.equal(defaults.backupDir, path.join(serverDir, 'data', 'backups'));
  assert.equal(defaults.databaseUrl, `file:${path.join(serverDir, 'data', 'trip.db')}`);
  assert.equal(defaults.sqliteFile, path.join(serverDir, 'data', 'trip.db'));
  assert.equal(defaults.envFileExists, false);
});

test('resolveStartupConfig 提前拒绝非法配置与显式缺失的 env 文件', (t) => {
  const { repoRoot } = makeTempRepo(t);
  assert.throws(
    () => resolveStartupConfig(parseStartArgs(['--env-file', 'apps/server/missing.env']), { repoRoot, processEnv: {} }),
    /环境变量文件不存在/,
  );
  assert.throws(
    () => resolveStartupConfig(parseStartArgs(['--port', '70000']), { repoRoot, processEnv: {} }),
    /PORT 必须是 1-65535/,
  );
  assert.throws(
    () => resolveStartupConfig(parseStartArgs(['--database-url', 'mysql://x']), { repoRoot, processEnv: {} }),
    /不支持的 DATABASE_URL scheme/,
  );
  assert.throws(
    () => resolveStartupConfig(parseStartArgs(['--admin-email', 'admin@example.com']), { repoRoot, processEnv: {} }),
    /DEFAULT_PASSWORD/,
  );
  assert.throws(
    () =>
      resolveStartupConfig(parseStartArgs([]), {
        repoRoot,
        processEnv: { DEFAULT_ADMIN: 'admin@example.com', DEFAULT_PASSWORD: 'short' },
      }),
    /长度不足/,
  );
  assert.throws(
    () =>
      resolveStartupConfig(parseStartArgs([]), {
        repoRoot,
        processEnv: { DEFAULT_ADMIN: 'admin@example.com', DEFAULT_PASSWORD: '12345678901' },
      }),
    /需至少 12 位/,
  );
  assert.throws(
    () => resolveStartupConfig(parseStartArgs(['--log-level', 'verbose']), { repoRoot, processEnv: {} }),
    /LOG_LEVEL 不合法/,
  );
  const legacyAliases = resolveStartupConfig(parseStartArgs([]), {
    repoRoot,
    processEnv: { DEFAULT_ADMIN_EMAIL: 'admin@example.com', DEFAULT_ADMIN_PASSWORD: 'password1234' },
  });
  assert.equal(legacyAliases.defaultAdminEmail, null);
  assert.throws(
    () => resolveStartupConfig(parseStartArgs([]), { repoRoot, processEnv: { DATA_DIR: '' } }),
    /DATA_DIR 不能为空/,
  );
});

test('resolveSqliteFile 仅解析 file: 连接串并以 apps/server 为基准', () => {
  const serverDir = path.resolve('apps', 'server');
  assert.equal(resolveSqliteFile('file:./data/trip.db', serverDir), path.resolve(serverDir, 'data', 'trip.db'));
  assert.equal(resolveSqliteFile('file::memory:', serverDir), null);
  assert.equal(resolveSqliteFile('postgres://user:pass@localhost/db', serverDir), null);
  assert.throws(() => resolveSqliteFile('file:', serverDir), /不能为空/);
});

test('assertSafeClearTargets 拒绝危险目录与数据库位置', (t) => {
  const { repoRoot, serverDir } = makeTempRepo(t);
  const dataDir = path.join(serverDir, 'data');
  const backupDir = path.join(serverDir, 'backups');
  const valid = assertSafeClearTargets({
    repoRoot,
    serverDir,
    dataDir,
    backupDir,
    sqliteFile: path.join(dataDir, 'trip.db'),
  });
  assert.equal(valid.dataDir, dataDir);
  assert.equal(valid.backupDir, backupDir);
  assert.equal(isSameOrAncestor(dataDir, path.join(dataDir, 'secrets')), true);

  for (const bad of [
    { dataDir: repoRoot, backupDir, sqliteFile: null },
    { dataDir: serverDir, backupDir, sqliteFile: null },
    { dataDir: path.dirname(repoRoot), backupDir, sqliteFile: null },
    { dataDir, backupDir: dataDir, sqliteFile: null },
    { dataDir, backupDir: path.join(dataDir, 'secrets'), sqliteFile: null },
    { dataDir, backupDir, sqliteFile: path.join(dataDir, 'secrets', 'jwt') },
    { dataDir, backupDir, sqliteFile: path.join(repoRoot, 'package.json') },
    { dataDir: path.join(repoRoot, 'apps', 'web'), backupDir, sqliteFile: null },
    { dataDir: path.join(serverDir, 'src'), backupDir, sqliteFile: null },
    { dataDir, backupDir: path.join(repoRoot, 'packages', 'core'), sqliteFile: null },
    { dataDir, backupDir, sqliteFile: path.join(serverDir, 'dist', 'index.js') },
  ]) {
    assert.throws(() => assertSafeClearTargets({ repoRoot, serverDir, ...bad }), /拒绝|不能|仅支持/);
  }
});

test('clearHistoricalData 保留 secrets 并清理数据库、上传与备份', (t) => {
  const { repoRoot, serverDir } = makeTempRepo(t);
  const dataDir = path.join(serverDir, 'data');
  const backupDir = path.join(serverDir, 'backups');
  const sqliteFile = path.join(dataDir, 'trip.db');
  mkdirSync(path.join(dataDir, 'secrets'), { recursive: true });
  mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  mkdirSync(path.join(dataDir, 'blobs', 'ab'), { recursive: true });
  mkdirSync(path.join(backupDir, 'old-backup'), { recursive: true });
  writeFileSync(path.join(dataDir, 'secrets', 'jwt_secret'), 'keep-me', 'utf8');
  for (const file of [sqliteFile, `${sqliteFile}-wal`, `${sqliteFile}-shm`]) {
    writeFileSync(file, 'old', 'utf8');
  }
  writeFileSync(path.join(dataDir, 'uploads', 'old.txt'), 'old', 'utf8');
  writeFileSync(path.join(dataDir, 'instance.lock'), 'lock', 'utf8');
  writeFileSync(path.join(dataDir, 'server.pid'), '123\n', 'utf8');
  writeFileSync(path.join(backupDir, 'old-backup', 'data.db'), 'old', 'utf8');

  const plan = assertSafeClearTargets({ repoRoot, serverDir, dataDir, backupDir, sqliteFile });
  const summary = clearHistoricalData(plan);

  assert.equal(summary.keptSecrets, true);
  assert.equal(readFileSync(path.join(dataDir, 'secrets', 'jwt_secret'), 'utf8'), 'keep-me');
  assert.deepEqual(readdirSync(dataDir).sort(), ['secrets', 'uploads']);
  assert.deepEqual(readdirSync(backupDir), []);
  assert.equal(existsSync(sqliteFile), false);
  assert.equal(existsSync(`${sqliteFile}-wal`), false);
  assert.equal(existsSync(`${sqliteFile}-shm`), false);
});

test('clearHistoricalData 支持自定义 SQLite 文件与兄弟文件', (t) => {
  const { repoRoot, serverDir } = makeTempRepo(t);
  const dataDir = path.join(serverDir, 'data');
  const backupDir = path.join(serverDir, 'backups');
  const customDir = path.join(path.dirname(repoRoot), 'custom-db');
  const sqliteFile = path.join(customDir, 'other.db');
  mkdirSync(customDir, { recursive: true });
  for (const file of [sqliteFile, `${sqliteFile}-wal`, `${sqliteFile}-journal`]) {
    writeFileSync(file, 'old', 'utf8');
  }
  writeFileSync(`${sqliteFile}-keep`, 'not-a-sidecar', 'utf8');

  const plan = assertSafeClearTargets({ repoRoot, serverDir, dataDir, backupDir, sqliteFile });
  clearHistoricalData(plan);

  assert.equal(existsSync(sqliteFile), false);
  assert.equal(existsSync(`${sqliteFile}-wal`), false);
  assert.equal(existsSync(`${sqliteFile}-journal`), false);
  assert.equal(existsSync(`${sqliteFile}-keep`), true);
});

test('端口监听解析覆盖 Windows netstat、lsof 与 ss 输出', () => {
  const netstat = [
    '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       1234',
    '  TCP    [::]:8080              [::]:0                 LISTENING       1234',
    '  TCP    127.0.0.1:8080         127.0.0.1:55000        ESTABLISHED     4321',
    '  TCP    0.0.0.0:18080          0.0.0.0:0              LISTENING       9999',
    '  UDP    0.0.0.0:8080           *:*                                    7777',
  ].join('\n');
  assert.deepEqual(parseNetstatListeners(netstat, '8080'), [1234]);
  assert.deepEqual(parseLsofPids('111\n222\nnot-a-pid\n'), [111, 222]);
  const ss = 'LISTEN 0 511 0.0.0.0:8080 0.0.0.0:* users:(("node",pid=333,fd=20),("node",pid=444,fd=21))';
  assert.deepEqual(parseSsPids(ss), [333, 444]);
});

test('isOurServerCommand 只识别本项目的服务端入口', (t) => {
  const { serverDir } = makeTempRepo(t);
  const entry = path.join(serverDir, 'dist', 'index.js');
  assert.equal(isOurServerCommand(`"${process.execPath}" "${entry}"`, serverDir), true);
  assert.equal(isOurServerCommand('node --env-file=.env dist/index.js', serverDir), false);
  assert.equal(isOurServerCommand('node --env-file=.env "dist/index.js"', serverDir), false);
  assert.equal(isOurServerCommand('node /other-project/dist/index.js', serverDir), false);
  assert.equal(isOurServerCommand('node other.js', serverDir), false);
  assert.equal(isOurServerCommand('', serverDir), false);
  assert.equal(isOurServerCommand(null, serverDir), false);
});

test('工作区包发现、链接检查与 Node 版本校验', (t) => {
  const { repoRoot } = makeTempRepo(t);
  writeFileSync(
    path.join(repoRoot, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*', 'apps/*'] }),
    'utf8',
  );
  for (const [dir, name] of [
    ['packages/core', '@tripatlas/core'],
    ['apps/server', '@tripatlas/server'],
  ]) {
    const pkgDir = path.join(repoRoot, dir);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name }), 'utf8');
  }
  const packages = discoverWorkspacePackages(repoRoot).map((pkg) => pkg.name).sort();
  assert.deepEqual(packages, ['@tripatlas/core', '@tripatlas/server']);
  assert.deepEqual(missingWorkspaceLinks(repoRoot).sort(), ['@tripatlas/core', '@tripatlas/server']);
  assert.ok(existsSync(findNpmCli()));
  assert.doesNotThrow(() => assertNodeVersion('24.0.0'));
  assert.throws(() => assertNodeVersion('22.23.4'), /Node\.js 24/);
});

test('waitForReady 轮询就绪状态、提前退出与超时', async () => {
  assert.equal(localProbeHost('0.0.0.0'), '127.0.0.1');
  assert.equal(localProbeHost('::'), '::1');
  assert.equal(localProbeHost('127.0.0.1'), '127.0.0.1');

  let calls = 0;
  const ready = await waitForReady({
    port: 8080,
    pid: process.pid,
    timeoutMs: 500,
    intervalMs: 5,
    probe: async () => {
      calls += 1;
      return { ready: calls >= 2, status: calls >= 2 ? 200 : 503 };
    },
  });
  assert.equal(ready.ready, true);
  assert.equal(calls, 2);

  await assert.rejects(
    waitForReady({
      port: 8080,
      pid: process.pid,
      timeoutMs: 40,
      intervalMs: 5,
      probe: async () => ({ ready: false, status: 503 }),
    }),
    /未在.*秒内就绪/,
  );
});
