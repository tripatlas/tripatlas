import { createRequire } from 'node:module';

import type { SQLiteDBConnection } from '@capacitor-community/sqlite';
import {
  getUserVersion,
  LOCAL_MIGRATIONS,
  migrate,
  runDriverContract,
  type SqlValue,
} from '@tripatlas/local-data';
import { describe, expect, it, vi } from 'vitest';

import type { NativeSqlitePlugin } from '../src/adapters/nativeBridge.js';

vi.mock('@capacitor-community/sqlite', () => ({
  SQLiteConnection: class {},
  CapacitorSQLite: {},
}));

const { createNativeSqliteDriver } = await import('../src/adapters/nativeDriver.js');
const { createCommunitySqliteDriver } = await import('../src/adapters/communityDriver.js');

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function runStatement(
  db: InstanceType<typeof DatabaseSync>,
  sql: string,
  params: readonly SqlValue[] = [],
): { changes: number; lastInsertRowid?: number } {
  const result = db.prepare(sql).run(...(params as Array<string | number | null | Uint8Array>));
  return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
}

function selectRows(
  db: InstanceType<typeof DatabaseSync>,
  sql: string,
  params: readonly SqlValue[] = [],
): Record<string, unknown>[] {
  return db
    .prepare(sql)
    .all(...(params as Array<string | number | null | Uint8Array>))
    .map((row) => ({ ...(row as Record<string, unknown>) }));
}

type NativeTestBridge = Pick<NativeSqlitePlugin, 'open' | 'close' | 'execute' | 'query'>;

function createNativeBridge(): NativeTestBridge {
  const databases = new Map<string, InstanceType<typeof DatabaseSync>>();
  function requireDb(name: string): InstanceType<typeof DatabaseSync> {
    const db = databases.get(name);
    if (!db) throw new Error(`数据库未打开：${name}`);
    return db;
  }
  return {
    async open({ name }) {
      if (databases.has(name)) return;
      databases.set(name, new DatabaseSync(':memory:'));
    },
    async close({ name }) {
      const db = databases.get(name);
      if (!db) return;
      db.close();
      databases.delete(name);
    },
    async execute({ name, sql, params }) {
      return runStatement(requireDb(name), sql, params);
    },
    async query({ name, sql, params }) {
      return { rows: selectRows(requireDb(name), sql, params) };
    },
  };
}

function createCommunityConnection() {
  const databases = new Map<string, InstanceType<typeof DatabaseSync>>();
  const connection = {
    async checkConnectionsConsistency() {
      return { result: true };
    },
    async closeAllConnections() {},
    async createConnection(database: string): Promise<SQLiteDBConnection> {
      const state = { db: new DatabaseSync(':memory:') as InstanceType<typeof DatabaseSync> | null };
      databases.set(database, state.db);
      const requireDb = () => {
        if (!state.db) throw new Error('社区 SQLite 连接已关闭');
        return state.db;
      };
      const db = {
        async open() {},
        async close() {
          state.db?.close();
          state.db = null;
        },
        async beginTransaction() {
          requireDb().exec('BEGIN IMMEDIATE');
        },
        async commitTransaction() {
          requireDb().exec('COMMIT');
        },
        async rollbackTransaction() {
          requireDb().exec('ROLLBACK');
        },
        async run(sql: string, params?: SqlValue[]) {
          const result = runStatement(requireDb(), sql, params);
          return { changes: { changes: result.changes, lastId: result.lastInsertRowid } };
        },
        async execute(sql: string) {
          const result = runStatement(requireDb(), sql);
          return { changes: { changes: result.changes, lastId: result.lastInsertRowid } };
        },
        async query(sql: string, params?: SqlValue[]) {
          return { values: selectRows(requireDb(), sql, params) };
        },
      };
      return db as unknown as SQLiteDBConnection;
    },
    async closeConnection(database: string) {
      databases.delete(database);
    },
  };
  return connection;
}

describe('Android SQLite 驱动契约（Node SQLite 模拟桥）', () => {
  it('原生桥接驱动通过完整驱动契约', async () => {
    const report = await runDriverContract({
      driverName: 'native-sqlite',
      driver: createNativeSqliteDriver('contract-native', createNativeBridge()),
    });
    expect(report.checks.filter((item) => !item.passed)).toEqual([]);
    expect(report.checks.filter((item) => item.skipped).map((item) => item.name)).toEqual([
      'snapshot_vacuum_into',
    ]);
  });

  it('社区 SQLite 驱动通过完整驱动契约', async () => {
    const report = await runDriverContract({
      driverName: 'community-sqlite',
      driver: createCommunitySqliteDriver('contract-community', createCommunityConnection()),
    });
    expect(report.checks.filter((item) => !item.passed)).toEqual([]);
    expect(report.checks.filter((item) => item.skipped).map((item) => item.name)).toEqual([
      'snapshot_vacuum_into',
    ]);
  });

  it('两种驱动都能迁移本地全量表，并发事务串行执行并在失败时回滚', async () => {
    const drivers = [
      createNativeSqliteDriver('lifecycle-native', createNativeBridge()),
      createCommunitySqliteDriver('lifecycle-community', createCommunityConnection()),
    ];
    for (const driver of drivers) {
      await driver.open();
      try {
        await migrate(driver, LOCAL_MIGRATIONS);
        expect(await getUserVersion(driver)).toBe(Math.max(...LOCAL_MIGRATIONS.map((item) => item.version)));
        await driver.execute('CREATE TABLE concurrency_probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
        await Promise.all([
          driver.transaction(async (tx) => {
            await tx.execute('INSERT INTO concurrency_probe (id, label) VALUES (1, ?)', ['first']);
            await Promise.resolve();
            await tx.execute('INSERT INTO concurrency_probe (id, label) VALUES (2, ?)', ['first']);
          }),
          driver.transaction(async (tx) => {
            await tx.execute('INSERT INTO concurrency_probe (id, label) VALUES (3, ?)', ['second']);
            await tx.execute('INSERT INTO concurrency_probe (id, label) VALUES (4, ?)', ['second']);
          }),
        ]);
        const rows = await driver.query<{ id: number }>('SELECT id FROM concurrency_probe ORDER BY id');
        expect(rows.map((row) => row.id)).toEqual([1, 2, 3, 4]);

        await expect(
          driver.transaction(async (tx) => {
            await tx.execute('INSERT INTO concurrency_probe (id, label) VALUES (5, ?)', ['rollback']);
            throw new Error('boom');
          }),
        ).rejects.toThrow('boom');
        const after = await driver.query<{ total: number }>('SELECT COUNT(*) AS total FROM concurrency_probe');
        expect(Number(after[0]?.total)).toBe(4);
      } finally {
        await driver.close();
      }
    }
  });
});
