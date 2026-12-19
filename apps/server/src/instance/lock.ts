/**
 * 服务端单实例约束。
 *
 * - SQLite：在 `DATA_DIR/instance.lock` 上以排他创建（`wx`）写入锁文件；
 *   已有存活进程持锁时拒绝启动；持锁进程已退出（pid 不存在）时清理陈旧锁后重试。
 * - PostgreSQL：使用独立连接（不能走连接池，会话级咨询锁绑定连接）执行
 *   `pg_try_advisory_lock(namespace, key)`；拿不到锁直接拒绝启动。
 * - 连接异常导致持锁丢失时，`isHeld()` 立即变为 false；HTTP 写入中间件与 `/readyz`
 *   据此拒绝写入 / 报告未就绪。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { postgresSslConfig } from '../db/driver/postgres.js';
import type { DriverName } from '../db/driver/types.js';

/** SQLite 锁文件名。 */
export const SQLITE_INSTANCE_LOCK_FILENAME = 'instance.lock';

/**
 * PostgreSQL 会话级实例锁的 (namespace, key)。
 *
 * 必须与迁移执行器的事务级锁 `(20261217, 3576524)` 不同：
 * 迁移锁按事务自动释放，实例锁在实例整个生命周期内持有。
 */
export const PG_INSTANCE_LOCK_NAMESPACE = 20261217;
export const PG_INSTANCE_LOCK_KEY = 1;

/** 锁错误码。 */
export type InstanceLockErrorCode = 'LOCK_UNAVAILABLE' | 'LOCK_UNSUPPORTED_DRIVER';

/** 实例锁错误：拿不到锁时拒绝启动。 */
export class InstanceLockError extends Error {
  readonly code: InstanceLockErrorCode;

  constructor(code: InstanceLockErrorCode, message: string) {
    super(message);
    this.name = 'InstanceLockError';
    this.code = code;
  }
}

/** 已获取的实例锁句柄。 */
export interface InstanceLockHandle {
  readonly driver: DriverName;
  /** 本次持锁的唯一 token（写入锁文件，防止误删后任实例的锁）。 */
  readonly token: string;
  /** 当前是否仍可靠持锁；PG 连接出错后立即为 false。 */
  isHeld(): boolean;
  /** 释放锁（幂等）。 */
  release(): Promise<void>;
}

/** 获取实例锁的入参。 */
export interface AcquireInstanceLockOptions {
  databaseUrl: string;
  dataDir: string;
  /** Postgres SSL 开关（与 createDatabase 的选项一致）。 */
  ssl?: boolean;
  /** 持锁丢失时的回调（仅调用一次；用于日志告警）。 */
  onLost?: (reason: string) => void;
}

/** SQLite 锁文件内容。 */
interface SqliteLockFile {
  driver: 'sqlite';
  pid: number;
  token: string;
  startedAt: string;
}

/** 根据连接串判断驱动类型（与 db/connection.ts 的 scheme 分支一致）。 */
function driverFromUrl(url: string): DriverName {
  if (url.startsWith('file:')) return 'sqlite';
  if (url.startsWith('postgres:') || url.startsWith('postgresql:')) return 'postgres';
  throw new InstanceLockError('LOCK_UNSUPPORTED_DRIVER', `不支持的 DATABASE_URL scheme：${url.slice(0, 12)}…`);
}

/** 判断 pid 对应的进程是否仍存活。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    // EPERM 说明进程存在但无权发信号；ESRCH 才是进程不存在。
    return code === 'EPERM';
  }
}

/** 读取并解析 SQLite 锁文件；损坏返回 null。 */
function readSqliteLock(path: string): Partial<SqliteLockFile> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record['pid'] !== 'number' || typeof record['token'] !== 'string') return null;
    return {
      driver: 'sqlite',
      pid: record['pid'],
      token: record['token'],
      startedAt: typeof record['startedAt'] === 'string' ? record['startedAt'] : undefined,
    };
  } catch {
    return null;
  }
}

/** 获取 SQLite 单进程文件锁。 */
function acquireSqliteLock(dataDir: string): InstanceLockHandle {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, SQLITE_INSTANCE_LOCK_FILENAME);
  const token = randomUUID();
  const payload: SqliteLockFile = {
    driver: 'sqlite',
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  };

  let acquired = false;
  for (let attempt = 0; attempt < 2 && !acquired; attempt += 1) {
    try {
      writeFileSync(lockPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'EEXIST') {
        throw new InstanceLockError(
          'LOCK_UNAVAILABLE',
          `无法创建实例锁文件 ${lockPath}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const existing = readSqliteLock(lockPath);
      if (!existing || typeof existing.pid !== 'number') {
        throw new InstanceLockError(
          'LOCK_UNAVAILABLE',
          `实例锁文件 ${lockPath} 内容损坏，无法确认是否已有实例运行；请确认服务已停止后手动删除该文件再启动`,
        );
      }
      if (isProcessAlive(existing.pid)) {
        throw new InstanceLockError(
          'LOCK_UNAVAILABLE',
          `已有服务端实例正在运行（pid=${existing.pid}）；首版禁止多实例同时运行`,
        );
      }
      // 陈旧锁：持有进程已不存在，清理后重试一次。
      try {
        unlinkSync(lockPath);
      } catch (unlinkError) {
        throw new InstanceLockError(
          'LOCK_UNAVAILABLE',
          `无法清理陈旧实例锁 ${lockPath}：${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
        );
      }
    }
  }

  if (!acquired) {
    throw new InstanceLockError('LOCK_UNAVAILABLE', `未能获取 SQLite 实例锁 ${lockPath}`);
  }

  let held = true;
  return {
    driver: 'sqlite',
    token,
    isHeld: () => held,
    release: async () => {
      if (!held) return;
      held = false;
      try {
        const existing = readSqliteLock(lockPath);
        if (existing?.token === token && existsSync(lockPath)) {
          unlinkSync(lockPath);
        }
      } catch {
        /* 释放失败不覆盖停机流程 */
      }
    },
  };
}

/** 获取 PostgreSQL 会话级咨询锁（独立连接，生命周期与实例一致）。 */
async function acquirePostgresLock(
  databaseUrl: string,
  ssl: boolean,
  onLost?: (reason: string) => void,
): Promise<InstanceLockHandle> {
  const token = randomUUID();
  const client = new Client({
    connectionString: databaseUrl,
    ssl: postgresSslConfig(ssl),
  });

  try {
    await client.connect();
    const result = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS acquired',
      [PG_INSTANCE_LOCK_NAMESPACE, PG_INSTANCE_LOCK_KEY],
    );
    if (result.rows[0]?.acquired !== true) {
      await client.end().catch(() => undefined);
      throw new InstanceLockError(
        'LOCK_UNAVAILABLE',
        `PostgreSQL 实例锁被其他实例占用（namespace=${PG_INSTANCE_LOCK_NAMESPACE}, key=${PG_INSTANCE_LOCK_KEY}）；首版禁止多实例同时运行`,
      );
    }
  } catch (error) {
    if (error instanceof InstanceLockError) throw error;
    await client.end().catch(() => undefined);
    throw new InstanceLockError(
      'LOCK_UNAVAILABLE',
      `无法获取 PostgreSQL 实例锁：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let held = true;
  let released = false;
  let lostNotified = false;
  const markLost = (reason: string): void => {
    if (!held || released) return;
    held = false;
    if (!lostNotified) {
      lostNotified = true;
      onLost?.(reason);
    }
  };
  client.on('error', (error) => {
    markLost(`PostgreSQL 实例锁连接异常：${error.message}`);
  });
  client.on('end', () => {
    markLost('PostgreSQL 实例锁连接已断开');
  });

  return {
    driver: 'postgres',
    token,
    isHeld: () => held && !released,
    release: async () => {
      if (released) return;
      released = true;
      const wasHeld = held;
      held = false;
      if (wasHeld) {
        try {
          await client.query('SELECT pg_advisory_unlock($1, $2)', [PG_INSTANCE_LOCK_NAMESPACE, PG_INSTANCE_LOCK_KEY]);
        } catch {
          /* 释放失败时连接关闭也会自动释放会话锁 */
        }
      }
      await client.end().catch(() => undefined);
    },
  };
}

/**
 * 获取服务端单实例锁；拿不到锁时抛出 `InstanceLockError`。
 */
export async function acquireInstanceLock(options: AcquireInstanceLockOptions): Promise<InstanceLockHandle> {
  const driver = driverFromUrl(options.databaseUrl);
  if (driver === 'sqlite') {
    return acquireSqliteLock(options.dataDir);
  }
  return acquirePostgresLock(options.databaseUrl, options.ssl === true, options.onLost);
}
