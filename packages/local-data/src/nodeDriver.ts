import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { SqliteDriver, SqliteExecResult, SqliteExecutor, SqlValue } from './driver.js';
import type { AttachmentFileStore } from '@tripatlas/core';
import type { LegacyBlobWriter } from './blobMigration.js';
import { createSerialQueue } from './mutex.js';

/**
 * Node 侧内容寻址 blob 写入器：`rootDir/<哈希前2位>/<完整哈希>`。
 * 写入流程：临时文件 fsync → 原子 rename；已存在同内容时去重，不修改旧附件文件。
 */
export function createNodeBlobWriter(rootDir: string): LegacyBlobWriter {
  return {
    async write(sha256: string, bytes: Uint8Array) {
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('blob 哈希格式不正确');
      const target = join(rootDir, sha256.slice(0, 2), sha256);
      try {
        const existing = await readFile(target);
        if (existing.byteLength === bytes.byteLength) return;
      } catch {
        // 不存在或不可读时写入。
      }
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, target);
    },
  };
}

// Vite 5 / Vitest 2 的内置模块表早于 node:sqlite，静态 import 会被当成未知模块；运行时走 require 内置模块。
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync: NodeDatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');

function execOn(db: DatabaseSync, sql: string, params?: readonly SqlValue[]): SqliteExecResult {
  if (!params || params.length === 0) {
    db.exec(sql);
    return { changes: 0 };
  }
  const result = db.prepare(sql).run(...params);
  return {
    changes: Number(result.changes),
    lastInsertRowid: Number(result.lastInsertRowid),
  };
}

function queryOn<T extends Record<string, unknown>>(
  db: DatabaseSync,
  sql: string,
  params?: readonly SqlValue[],
): T[] {
  const statement = db.prepare(sql);
  const rows = params && params.length > 0 ? statement.all(...params) : statement.all();
  return rows.map((row) => ({ ...(row as Record<string, unknown>) }) as T);
}

/** 测试与 Node 侧验证用驱动：包装 Node 24 内置 node:sqlite。 */
export function createNodeSqliteDriver(location: string, kind = 'node:sqlite'): SqliteDriver {
  let db: DatabaseSync | null = null;
  const queue = createSerialQueue();

  function requireDb(): DatabaseSync {
    if (!db) throw new Error('SQLite 驱动尚未打开');
    return db;
  }

  const driver: SqliteDriver = {
    kind,
    async open() {
      if (db) return;
      db = new NodeDatabaseSync(location);
      db.exec('PRAGMA foreign_keys = ON');
    },
    async close() {
      if (!db) return;
      db.close();
      db = null;
    },
    execute(sql, params) {
      return queue.run(async () => execOn(requireDb(), sql, params));
    },
    query(sql, params) {
      return queue.run(async () => queryOn(requireDb(), sql, params));
    },
    transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      return queue.run(async () => {
        const current = requireDb();
        current.exec('BEGIN IMMEDIATE');
        const tx: SqliteExecutor = {
          async execute(sql, params) {
            return execOn(current, sql, params);
          },
          async query(sql, params) {
            return queryOn(current, sql, params);
          },
        };
        try {
          const result = await work(tx);
          current.exec('COMMIT');
          return result;
        } catch (error) {
          try {
            current.exec('ROLLBACK');
          } catch {
            // 事务可能已被 SQLite 自动回滚。
          }
          throw error;
        }
      });
    },
    async version() {
      const rows = await queue.run(async () =>
        queryOn<{ v: string }>(requireDb(), 'SELECT sqlite_version() AS v'),
      );
      return String(rows[0]?.v ?? 'unknown');
    },
  };

  return driver;
}

function isAttachmentTempFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.tmp') || lower.endsWith('.partial') || lower.includes('.tmp-');
}

/** 测试/Node 用附件文件存储：文件先写临时文件并 fsync，再原子重命名为附件 ID。 */
export function createNodeAttachmentFileStore(rootDir: string): AttachmentFileStore {
  function pathFor(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('附件 ID 格式不正确');
    return join(rootDir, id);
  }
  async function tempFiles(): Promise<string[]> {
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && isAttachmentTempFile(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }
  return {
    async put(id, bytes) {
      await mkdir(rootDir, { recursive: true });
      const target = pathFor(id);
      const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      await handle.close();
      try {
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    },
    async get(id) {
      try {
        return new Uint8Array(await readFile(pathFor(id)));
      } catch {
        return null;
      }
    },
    async delete(id) {
      await rm(pathFor(id), { force: true });
    },
    async listIds() {
      try {
        const entries = await readdir(rootDir, { withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile() && !isAttachmentTempFile(entry.name))
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    async cleanupTemp() {
      const temps = await tempFiles();
      let removed = 0;
      for (const name of temps) {
        await rm(join(rootDir, name), { force: true });
        removed += 1;
      }
      return removed;
    },
  };
}
