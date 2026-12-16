import type { CheckResult, ContractReport } from '@tripatlas/core';

import type { SqliteDriver } from './driver.js';
import { getUserVersion, migrate } from './migrations.js';
import { PROBE_MIGRATIONS } from './probeSchema.js';
import { createSqliteProbeStore } from './probeStore.js';

export interface DriverContractTarget {
  readonly driverName: string;
  /** 主库驱动（由契约运行器打开、清理并关闭）。 */
  readonly driver: SqliteDriver;
  /** 提供时验证 `VACUUM INTO` 一致性备份与重开；文件必须尚不存在。 */
  readonly backup?: {
    readonly path: string;
    readonly openBackup: () => Promise<SqliteDriver>;
  };
}

const BATCH_ROWS = 10_000;
const BATCH_CHUNK = 200;

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

async function resetProbeState(driver: SqliteDriver): Promise<void> {
  await driver.execute('DROP TABLE IF EXISTS probe_records');
  await driver.execute('DROP INDEX IF EXISTS idx_probe_records_created_at');
  await driver.execute('PRAGMA user_version = 0');
}

async function countProbe(driver: SqliteDriver): Promise<number> {
  const rows = await driver.query<{ n: number }>('SELECT COUNT(*) AS n FROM probe_records');
  return Number(rows[0]?.n ?? 0);
}

/**
 * 驱动契约套件：同一份场景在 Node（node:sqlite 单测）与 Android 真机（两种驱动探针）上运行，
 * 产出同一格式的结果，便于横向对比选型。
 */
export async function runDriverContract(target: DriverContractTarget): Promise<ContractReport> {
  const startedAt = Date.now();
  const checks: CheckResult[] = [];
  const { driver } = target;

  async function check(
    name: string,
    fn: () => Promise<string | { detail: string; skipped: true }>,
  ): Promise<void> {
    const t0 = Date.now();
    try {
      const outcome = await fn();
      const skipped = typeof outcome !== 'string';
      checks.push({
        name,
        passed: true,
        skipped,
        durationMs: Date.now() - t0,
        detail: skipped ? outcome.detail : outcome,
      });
    } catch (error) {
      checks.push({
        name,
        passed: false,
        durationMs: Date.now() - t0,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
  }

  try {
    await driver.open();
  } catch (error) {
    checks.push({
      name: 'open',
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: error instanceof Error ? error.message : String(error),
    });
    return { driver: target.driverName, checks, totalMs: Date.now() - startedAt };
  }

  try {
    await check('open_and_version', async () => {
      const version = await driver.version();
      assert(version.length > 0 && version !== 'unknown', '无法读取 SQLite 版本');
      return `SQLite ${version}`;
    });

    await check('reset_state', async () => {
      await resetProbeState(driver);
      assert((await getUserVersion(driver)) === 0, 'user_version 未归零');
      return 'user_version=0';
    });

    await check('migrate_to_latest', async () => {
      const applied = await migrate(driver, PROBE_MIGRATIONS);
      assert(applied === 1, `期望版本 1，实际 ${applied}`);
      assert((await getUserVersion(driver)) === 1, 'user_version 不是 1');
      const tables = await driver.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'probe_records'",
      );
      assert(tables.length === 1, 'probe_records 表不存在');
      return 'user_version=1';
    });

    await check('migrate_idempotent', async () => {
      const applied = await migrate(driver, PROBE_MIGRATIONS);
      assert(applied === 1, `重复迁移后版本变为 ${applied}`);
      return '重复执行无副作用';
    });

    await check('parameterized_crud', async () => {
      const store = createSqliteProbeStore(driver);
      const tricky = "quote ' & 中文 & ?";
      await store.insert({ id: 'crud-1', text: tricky, createdAt: '2026-01-01T00:00:00.000Z' });
      await store.insert({ id: 'crud-2', text: 'second', createdAt: '2026-01-01T00:00:01.000Z' });
      const rows = await store.list();
      assert(rows.length === 2, `期望 2 行，实际 ${rows.length}`);
      assert(rows[0]?.text === tricky, '参数绑定后的文本不一致');
      assert((await store.count()) === 2, 'count 不是 2');
      await driver.execute('DELETE FROM probe_records');
      assert((await countProbe(driver)) === 0, '清空失败');
      return '参数绑定、引号与中文读写正常';
    });

    await check('transaction_commit', async () => {
      const store = createSqliteProbeStore(driver);
      await driver.transaction(async (tx) => {
        await createSqliteProbeStore(tx).insert({
          id: 'commit-1',
          text: 'a',
          createdAt: '2026-01-01T00:00:02.000Z',
        });
        await createSqliteProbeStore(tx).insert({
          id: 'commit-2',
          text: 'b',
          createdAt: '2026-01-01T00:00:03.000Z',
        });
      });
      assert((await store.count()) === 2, '提交后应可见 2 行');
      await driver.execute('DELETE FROM probe_records');
      return '事务提交可见';
    });

    await check('transaction_rollback', async () => {
      await driver.execute('DELETE FROM probe_records');
      let failed = false;
      try {
        await driver.transaction(async (tx) => {
          await createSqliteProbeStore(tx).insert({
            id: 'rollback-1',
            text: 'should vanish',
            createdAt: '2026-01-01T00:00:04.000Z',
          });
          throw new Error('rollback-probe');
        });
      } catch (error) {
        failed = error instanceof Error && error.message === 'rollback-probe';
      }
      assert(failed, '事务回调的错误未被抛出');
      assert((await countProbe(driver)) === 0, '回滚后仍读到未提交数据');
      return '抛错后完全回滚';
    });

    await check('migration_failure_keeps_data', async () => {
      const store = createSqliteProbeStore(driver);
      await store.insert({ id: 'keep-1', text: 'keep', createdAt: '2026-01-01T00:00:05.000Z' });
      let failed = false;
      try {
        await migrate(driver, [
          ...PROBE_MIGRATIONS,
          { version: 2, name: 'broken', statements: ['CREATE TABLE broken_table (id TEXT)', 'NOT VALID SQL'] },
        ]);
      } catch {
        failed = true;
      }
      assert(failed, '坏迁移没有抛错');
      assert((await getUserVersion(driver)) === 1, '失败迁移改动了 user_version');
      assert((await store.count()) === 1, '失败迁移影响了已有数据');
      const broken = await driver.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'broken_table'",
      );
      assert(broken.length === 0, '失败迁移留下了半成品表');
      await driver.execute('DROP TABLE IF EXISTS broken_table');
      return '失败回滚，user_version 与数据保持不变';
    });

    await check('batch_insert_10000', async () => {
      await driver.execute('DELETE FROM probe_records');
      const rowPlaceholder = '(?, ?, ?)';
      const placeholderChunk = new Array<string>(BATCH_CHUNK).fill(rowPlaceholder).join(', ');
      await driver.transaction(async (tx) => {
        for (let start = 0; start < BATCH_ROWS; start += BATCH_CHUNK) {
          const params: (string | number | null)[] = [];
          for (let i = start; i < start + BATCH_CHUNK; i += 1) {
            params.push(`batch-${i}`, `row-${i}`, `2026-01-02T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
          }
          await tx.execute(
            `INSERT INTO probe_records (id, text, created_at) VALUES ${placeholderChunk}`,
            params,
          );
        }
      });
      const count = await countProbe(driver);
      assert(count === BATCH_ROWS, `期望 ${BATCH_ROWS} 行，实际 ${count}`);
      const rows = await driver.query<{ text: string }>(
        'SELECT text FROM probe_records WHERE id = ?',
        ['batch-9999'],
      );
      assert(rows[0]?.text === 'row-9999', '抽样行内容不一致');
      return `${BATCH_ROWS} 行，${BATCH_CHUNK} 行/批，单事务`;
    });

    await check('snapshot_vacuum_into', async () => {
      if (!target.backup) {
        return { detail: '当前目标未提供备份路径，跳过', skipped: true };
      }
      const backup = target.backup;
      await driver.execute(`VACUUM INTO '${escapeSqlString(backup.path)}'`);
      const reopened = await backup.openBackup();
      try {
        await reopened.open();
        const rows = await reopened.query<{ n: number }>('SELECT COUNT(*) AS n FROM probe_records');
        assert(Number(rows[0]?.n ?? 0) === BATCH_ROWS, `备份库行数不符：${String(rows[0]?.n)}`);
      } finally {
        await reopened.close();
      }
      return `VACUUM INTO 备份可独立打开，行数=${BATCH_ROWS}`;
    });
  } finally {
    try {
      await resetProbeState(driver);
    } catch {
      // 清理失败不覆盖真正的失败检查。
    }
    try {
      await driver.close();
    } catch {
      // 同上。
    }
  }

  return { driver: target.driverName, checks, totalMs: Date.now() - startedAt };
}
