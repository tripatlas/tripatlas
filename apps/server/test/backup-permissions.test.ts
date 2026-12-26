/**
 * 服务端备份权限与 PostgreSQL 口令传递隔离测试。
 *
 * - 备份根目录/备份目录显式为 0700、备份文件为 0600，不依赖进程 umask；
 * - pg_dump 收到的连接串不含口令，口令经 PGPASSWORD 环境变量传递；
 * - SQLite 备份路径不调用 pg_dump/pg_restore。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createServerBackup, verifyServerBackup } from '../src/backup/backup.js';
import { createDatabase } from '../src/db/connection.js';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate.js';

interface SpawnCall {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

const spawnCalls = vi.hoisted(() => [] as SpawnCall[]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { writeFileSync: writeMockOutput } = await import('node:fs');
  return {
    ...actual,
    spawnSync: ((command: string, args: readonly string[] = [], options?: { env?: NodeJS.ProcessEnv }) => {
      const normalizedArgs = [...args];
      spawnCalls.push({ command, args: normalizedArgs, env: { ...(options?.env ?? {}) } });
      const fileFlagIndex = normalizedArgs.indexOf('--file');
      const target = fileFlagIndex >= 0 ? normalizedArgs[fileFlagIndex + 1] : undefined;
      if (target) writeMockOutput(target, 'fake-pg-dump');
      return { error: undefined, status: 0, stdout: '', stderr: '', output: [], pid: 1, signal: null };
    }) as unknown as typeof actual.spawnSync,
  };
});

const IS_WINDOWS = process.platform === 'win32';

beforeEach(() => {
  spawnCalls.length = 0;
});

/** 构造含 SQLite 数据库、附件、密钥与控制元数据的源实例。 */
async function setupSourceData(root: string): Promise<{
  dataDir: string;
  backupDir: string;
  databaseUrl: string;
}> {
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const backupDir = join(root, 'backups');
  const databaseUrl = `file:${join(dataDir, 'trip.db')}`;
  const db = createDatabase(databaseUrl);
  try {
    await runMigrations(db, MIGRATIONS_DIR);
  } finally {
    await db.close();
  }
  mkdirSync(join(dataDir, 'uploads', 'nested'), { recursive: true });
  writeFileSync(join(dataDir, 'uploads', 'receipt.txt'), 'upload-bytes');
  writeFileSync(join(dataDir, 'uploads', 'nested', 'blob.bin'), Buffer.from([1, 2, 3]));
  mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  writeFileSync(join(dataDir, 'secrets', 'jwt_secret'), 'secret-bytes');
  writeFileSync(
    join(dataDir, 'instance-control.json'),
    JSON.stringify({ formatVersion: 1, instanceId: 'instance-test', epoch: 1, updatedAt: '2026-01-01T00:00:00.000Z' }),
  );
  return { dataDir, backupDir, databaseUrl };
}

interface EntryMode {
  path: string;
  kind: 'dir' | 'file';
  mode: number;
}

/** 递归收集目录树中目录与普通文件的权限位。 */
function collectModes(root: string, prefix = ''): EntryMode[] {
  const out: EntryMode[] = [];
  const current = prefix ? join(root, ...prefix.split('/')) : root;
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(current, entry.name);
    const mode = statSync(abs).mode & 0o777;
    if (entry.isDirectory()) {
      out.push({ path: rel, kind: 'dir', mode });
      out.push(...collectModes(root, rel));
    } else if (entry.isFile()) {
      out.push({ path: rel, kind: 'file', mode });
    }
  }
  return out;
}

describe('服务端备份权限', () => {
  it('即使 umask 为 000，备份根目录与备份目录仍为 0700、备份文件为 0600；SQLite 路径不调用 pg 工具', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tripatlas-backup-perm-'));
    const previousUmask = IS_WINDOWS ? undefined : process.umask(0o000);
    try {
      const setup = await setupSourceData(root);
      const created = await createServerBackup({
        databaseUrl: setup.databaseUrl,
        dataDir: setup.dataDir,
        backupDir: setup.backupDir,
        now: new Date('2026-01-02T03:04:05.000Z'),
      });

      expect(created.manifest.driver).toBe('sqlite');
      await expect(verifyServerBackup(created.backupDir)).resolves.toMatchObject({ backupDir: created.backupDir });
      expect(spawnCalls).toHaveLength(0);

      if (IS_WINDOWS) return; // Windows 上 POSIX 权限位无意义

      expect(statSync(setup.backupDir).mode & 0o777).toBe(0o700);
      expect(statSync(created.backupDir).mode & 0o777).toBe(0o700);

      const entries = collectModes(created.backupDir);
      const dirs = entries.filter((entry) => entry.kind === 'dir');
      const files = entries.filter((entry) => entry.kind === 'file');
      expect(dirs.map((entry) => entry.path)).toEqual(
        expect.arrayContaining(['uploads', 'uploads/nested', 'secrets']),
      );
      expect(files.map((entry) => entry.path)).toEqual(
        expect.arrayContaining([
          'database.db',
          'manifest.json',
          'instance-control.json',
          'uploads/receipt.txt',
          'uploads/nested/blob.bin',
          'secrets/jwt_secret',
        ]),
      );
      expect(dirs.filter((entry) => entry.mode !== 0o700).map((entry) => `${entry.path}:${entry.mode.toString(8)}`)).toEqual(
        [],
      );
      expect(
        files.filter((entry) => entry.mode !== 0o600).map((entry) => `${entry.path}:${entry.mode.toString(8)}`),
      ).toEqual([]);
    } finally {
      if (previousUmask !== undefined) process.umask(previousUmask);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('PostgreSQL 备份口令隔离', () => {
  it('连接串 userinfo 口令移入 PGPASSWORD，pg_dump/pg_restore 命令行参数不含口令', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tripatlas-backup-pg-'));
    try {
      const dataDir = join(root, 'data');
      mkdirSync(dataDir, { recursive: true });
      const secret = 's3cr3t-p@ss/word';
      const env: NodeJS.ProcessEnv = { PG_DUMP_PATH: 'pg_dump', PG_RESTORE_PATH: 'pg_restore' };
      const created = await createServerBackup({
        databaseUrl: `postgres://trip:${encodeURIComponent(secret)}@db.internal:5432/trip?sslmode=require`,
        dataDir,
        backupDir: join(root, 'backups'),
        env,
      });
      expect(created.manifest.driver).toBe('postgres');

      const dumpCall = spawnCalls.find((call) => call.args.includes('--format=custom'));
      expect(dumpCall).toBeDefined();
      const dumpArgs = (dumpCall?.args ?? []).join(' ');
      expect(dumpArgs).not.toContain(secret);
      expect(dumpArgs).not.toContain(encodeURIComponent(secret));
      expect(dumpCall?.args).toContain('postgres://trip@db.internal:5432/trip?sslmode=require');
      expect(dumpCall?.env['PGPASSWORD']).toBe(secret);

      const restoreCall = spawnCalls.find((call) => call.args.includes('--list'));
      expect(restoreCall).toBeDefined();
      expect((restoreCall?.args ?? []).join(' ')).not.toContain(secret);

      // 不修改调用方传入的环境对象
      expect(env['PGPASSWORD']).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('查询参数 password 同样移入 PGPASSWORD；连接串无口令时保留环境 PGPASSWORD', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tripatlas-backup-pg-query-'));
    try {
      const dataDir = join(root, 'data');
      mkdirSync(dataDir, { recursive: true });
      const backupDir = join(root, 'backups');

      await createServerBackup({
        databaseUrl: 'postgres://trip@db.internal/trip?sslmode=require&password=query+secret%2F1',
        dataDir,
        backupDir,
        env: { PG_DUMP_PATH: 'pg_dump', PG_RESTORE_PATH: 'pg_restore' },
        now: new Date('2026-01-02T03:04:05.000Z'),
      });
      const queryDump = spawnCalls.find((call) => call.args.includes('--format=custom'));
      expect(queryDump).toBeDefined();
      expect((queryDump?.args ?? []).join(' ')).not.toContain('secret');
      expect((queryDump?.args ?? []).join(' ')).not.toContain('query+');
      expect(queryDump?.args).toContain('postgres://trip@db.internal/trip?sslmode=require');
      expect(queryDump?.env['PGPASSWORD']).toBe('query+secret/1');

      spawnCalls.length = 0;
      await createServerBackup({
        databaseUrl: 'postgres://trip@db.internal/trip',
        dataDir,
        backupDir,
        env: { PG_DUMP_PATH: 'pg_dump', PG_RESTORE_PATH: 'pg_restore', PGPASSWORD: 'env-secret' },
        now: new Date('2026-01-02T03:04:06.000Z'),
      });
      const envDump = spawnCalls.find((call) => call.args.includes('--format=custom'));
      expect(envDump).toBeDefined();
      expect((envDump?.args ?? []).join(' ')).not.toContain('env-secret');
      expect(envDump?.args).toContain('postgres://trip@db.internal/trip');
      expect(envDump?.env['PGPASSWORD']).toBe('env-secret');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
