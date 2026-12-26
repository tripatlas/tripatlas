import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  AppError,
  createWorkspaceApp,
  type AiTransport,
  type SecretStore,
} from '@tripatlas/core';

import {
  MaintenanceError,
  cleanupOrphanTempFiles,
  collectAttachmentGarbage,
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSqliteOperatorBindingProvider,
  createSqliteWorkspaceStore,
  createSyncCoordinator,
  LOCAL_MIGRATIONS,
  migrate,
  resetStaleMaintenance,
  type SqliteDriver,
  type SqliteExecutor,
  type SqlValue,
} from '../src/index.js';
import { createNodeAttachmentFileStore, createNodeSqliteDriver } from '../src/nodeDriver.js';
import { authorOp, createMergeState, SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION } from '@tripatlas/sync';
import { FakeSyncServerTransport } from './support/syncDoubles.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-maint-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `mt-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() { return { status: 200, bodyText: '{}' }; },
  };
  const coordinator = createSqliteMaintenanceCoordinator(driver, { owner: 'test' });
  const reasons: string[] = [];
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
    operatorBinding: createSqliteOperatorBindingProvider(driver),
    maintenance: {
      runExclusive: (reason, fn) => {
        reasons.push(reason);
        return coordinator.runExclusive(reason, fn);
      },
    },
  });
  const plan = await app.plans.create({
    title: '维护测试', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
  });
  return { dir, driver, store, app, coordinator, plan, reasons, files };
}

async function expectAppError(run: () => Promise<unknown>): Promise<AppError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AppError);
  return caught as AppError;
}

describe('本地维护闸门', () => {
  it('维护期间操作者上下文只读并拒绝写入，结束后恢复', async () => {
    const { app, coordinator, plan } = await setup();
    const before = await app.plans.getSummary(plan.id);
    expect(before.access?.readOnly).toBe(false);

    const result = await coordinator.runExclusive('backup', async (state) => {
      expect(state.active).toBe(true);
      expect(state.reason).toBe('backup');
      expect((await coordinator.getState()).active).toBe(true);
      expect(await coordinator.isActive()).toBe(true);

      const summary = await app.plans.getSummary(plan.id);
      expect(summary.access?.readOnly).toBe(true);
      expect(summary.access?.actions).toEqual([
        'plan:read', 'itinerary:read', 'member:read', 'expense:read', 'attachment:read',
      ]);

      const error = await expectAppError(() => app.plans.update(plan.id, { title: '维护中不能改' }));
      expect(error.code).toBe('FORBIDDEN');
      expect(error.details['action']).toBe('plan:update');

      // 只读仍可读取。
      expect((await app.plans.getSummary(plan.id)).title).toBe('维护测试');
      return 'maintained';
    });
    expect(result).toBe('maintained');

    const after = await coordinator.getState();
    expect(after.active).toBe(false);
    expect(after.reason).toBeNull();
    expect(after.token).toBeNull();
    const updated = await app.plans.update(plan.id, { title: '维护结束可写' });
    expect(updated.title).toBe('维护结束可写');
  });

  it('取得独占权前取消并等待在途同步，维护期间拒绝登记新同步', async () => {
    const { coordinator } = await setup();
    const events: string[] = [];
    const work = await coordinator.beginSyncWork('pull');
    work.signal.addEventListener('abort', () => {
      events.push(`sync:aborted:${String(work.signal.reason)}`);
      // 模拟同步任务响应取消并完成清理。
      setTimeout(() => {
        events.push('sync:done');
        work.complete();
      }, 20);
    });

    const result = await coordinator.runExclusive('restore', async () => {
      events.push('maintenance:start');
      await expect(coordinator.beginSyncWork('push')).rejects.toMatchObject({
        code: 'MAINTENANCE_ACTIVE',
      });
      return 'done';
    });
    expect(result).toBe('done');
    expect(events).toEqual(['sync:aborted:restore', 'sync:done', 'maintenance:start']);

    const next = await coordinator.beginSyncWork('push');
    expect(next.signal.aborted).toBe(false);
    next.complete();
  });

  it('并发维护请求按顺序串行执行', async () => {
    const { coordinator } = await setup();
    const events: string[] = [];
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const first = coordinator.runExclusive('backup', async () => {
      events.push('first:start');
      await sleep(30);
      events.push('first:end');
    });
    const second = coordinator.runExclusive('clear', async () => {
      events.push('second:start');
    });
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('写入前校验绑定代次', async () => {
    const { driver, coordinator } = await setup();
    await driver.execute(
      `INSERT INTO sync_binding (id, state, account_id, binding_generation, updated_at)
       VALUES (1, 'unbound', NULL, 3, '2026-01-01T00:00:00.000Z')`,
    );
    expect(await coordinator.readBindingGeneration()).toBe(3);
    await expect(coordinator.assertBindingGeneration(3)).resolves.toBeUndefined();
    await expect(coordinator.assertBindingGeneration(2)).rejects.toMatchObject({
      code: 'MAINTENANCE_BUSY',
    });
    await expect(coordinator.assertBindingGeneration(null)).resolves.toBeUndefined();
  });

  it('启动时清理崩溃遗留的维护标记，恢复可写状态', async () => {
    const { driver, app, coordinator, plan } = await setup();
    await driver.execute(
      `INSERT INTO sync_maintenance (id, active, reason, owner, token, started_at, updated_at)
       VALUES (1, 1, 'restore', 'old', 'stale-token', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
       ON CONFLICT(id) DO UPDATE SET active = 1, reason = 'restore', token = 'stale-token'`,
    );
    const summaryDuring = await app.plans.getSummary(plan.id);
    expect(summaryDuring.access?.readOnly).toBe(true);
    expect(await coordinator.isActive()).toBe(true);
    await expect(coordinator.beginSyncWork('pull')).rejects.toBeInstanceOf(MaintenanceError);

    const stale = await resetStaleMaintenance(driver);
    expect(stale).toMatchObject({ active: true, reason: 'restore', owner: 'old', token: 'stale-token' });
    expect(await resetStaleMaintenance(driver)).toBeNull();
    expect(await coordinator.isActive()).toBe(false);
    const summaryAfter = await app.plans.getSummary(plan.id);
    expect(summaryAfter.access?.readOnly).toBe(false);
    expect((await app.plans.update(plan.id, { title: '清理后可写' })).title).toBe('清理后可写');
  });

  it('备份、恢复、清空通过维护闸门独占执行，结束后不留维护标记', async () => {
    const { app, coordinator, reasons } = await setup();
    const exported = await app.data.exportBackup();
    expect(reasons).toEqual(['backup']);
    expect((await coordinator.getState()).active).toBe(false);

    const restored = await app.data.restoreBackup(exported.json);
    expect(restored.restored).toBe(true);
    expect(reasons).toEqual(['backup', 'restore']);
    expect((await coordinator.getState()).active).toBe(false);

    await app.data.clearAllData();
    expect(reasons).toEqual(['backup', 'restore', 'clear']);
    expect((await coordinator.getState()).active).toBe(false);

    // workspace 级清空同样经过维护闸门。
    await app.workspace.deleteAllData();
    expect(reasons).toEqual(['backup', 'restore', 'clear', 'clear']);
    expect((await coordinator.getState()).active).toBe(false);
  });

  it('只清理临时 staging 文件，不触碰其他文件', async () => {
    const files = ['a.tmp', 'b.PARTIAL', 'dir/c.tmp-123.db', 'keep.db', 'keep.json', 'note.tmpx'];
    const removed: string[] = [];
    const count = await cleanupOrphanTempFiles(
      async () => files,
      async (path) => { removed.push(path); },
    );
    expect(count).toBe(3);
    expect(removed).toEqual(['a.tmp', 'b.PARTIAL', 'dir/c.tmp-123.db']);
  });
});

describe('维护闸门并发一致性', () => {
  it('独占回调重入立即拒绝而不死锁，外层结束后正常释放', async () => {
    const { coordinator } = await setup();
    const activeInside = await coordinator.runExclusive('backup', async () => {
      await Promise.resolve();
      await expect(coordinator.runExclusive('clear', async () => 'inner')).rejects.toMatchObject({
        code: 'MAINTENANCE_BUSY',
      });
      return coordinator.isActive();
    });
    expect(activeInside).toBe(true);
    expect((await coordinator.getState()).active).toBe(false);
    const next = await coordinator.beginSyncWork('after');
    expect(next.signal.aborted).toBe(false);
    next.complete();
  });

  it('多个协调器共享数据库时维护操作互斥', async () => {
    const { driver } = await setup();
    const firstCoordinator = createSqliteMaintenanceCoordinator(driver, { owner: 'first' });
    const secondCoordinator = createSqliteMaintenanceCoordinator(driver, { owner: 'second' });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const first = firstCoordinator.runExclusive('backup', async () => {
      markStarted();
      await firstGate;
      return 'first';
    });
    await started;
    await expect(secondCoordinator.runExclusive('restore', async () => 'second')).rejects.toMatchObject({
      code: 'MAINTENANCE_BUSY',
    });
    expect((await secondCoordinator.getState()).owner).toBe('first');
    await expect(secondCoordinator.beginSyncWork('pull')).rejects.toMatchObject({
      code: 'MAINTENANCE_ACTIVE',
    });
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(secondCoordinator.runExclusive('restore', async () => 'second')).resolves.toBe('second');
    expect((await firstCoordinator.getState()).active).toBe(false);
  });

  it('同步登记与维护切换串行：维护开始前已进入检查的同步仍会被取消并等待', async () => {
    const { driver } = await setup();
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let markCaptured!: () => void;
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve;
    });
    let delayMaintenanceRead = true;
    const wrappedDriver: SqliteDriver = {
      kind: driver.kind,
      open: () => driver.open(),
      close: () => driver.close(),
      version: () => driver.version(),
      execute: (sql, params) => driver.execute(sql, params),
      transaction: (work) => driver.transaction(work),
      async query<T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly SqlValue[],
      ): Promise<T[]> {
        if (delayMaintenanceRead && sql.includes('FROM sync_maintenance')) {
          delayMaintenanceRead = false;
          const rows = await driver.query<T>(sql, params);
          markCaptured();
          await readGate;
          return rows;
        }
        return driver.query<T>(sql, params);
      },
    };
    const coordinator = createSqliteMaintenanceCoordinator(wrappedDriver, { owner: 'race' });
    const events: string[] = [];
    const beginPromise = coordinator.beginSyncWork('pull');
    await captured;
    const exclusivePromise = coordinator.runExclusive('backup', async () => {
      events.push('maintenance:start');
      return 'done';
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);
    releaseRead();
    const work = await beginPromise;
    const aborted = work.signal.aborted
      ? Promise.resolve()
      : new Promise<void>((resolve) => work.signal.addEventListener('abort', () => resolve(), { once: true }));
    await aborted;
    expect(events).toEqual([]);
    work.complete();
    await expect(exclusivePromise).resolves.toBe('done');
    expect(events).toEqual(['maintenance:start']);
  });
});

describe('维护闸门 × 在途同步竞态', () => {
  it('备份 runExclusive 能 abort 在途同步并等待完成：outcome=cancelled 且发件箱不变', async () => {
    const { driver, coordinator, plan } = await setup();
    const nowIso = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', 'lib-maint', 'acct-1', 'inst-1', 1, 3, 'replica-local', ?, ?, 0)`,
      [nowIso, nowIso],
    );
    const boundCommands = createSqliteBoundCommandRunner(driver, { now: () => nowIso });
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-maint',
      planId: plan.id,
      replicaId: 'rep-1',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '在途推送' }],
      knowledge: createMergeState({ libraryId: 'lib-maint' }).knowledge,
      maxLamport: 0,
    });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, 'lib-maint', ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      [op.opId, plan.id, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), nowIso],
    );

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/protocol', () => ({
      status: 200,
      json: { instance_id: 'i', protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION, minClientVersion: '0.2.0' },
    }));
    transport.onPost('/api/sync/v1/push', (req) => new Promise((_resolve, reject) => {
      const signal = req.signal;
      const fail = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    }));
    const syncCoordinator = createSyncCoordinator({
      driver, maintenance: coordinator, transport, boundCommands,
      clock: { nowIso: () => nowIso }, random: () => 0.5, clientVersion: '0.2.0',
    });

    const passPromise = syncCoordinator.runSyncPass();
    for (let i = 0; i < 50 && transport.requests.every((r) => r.path !== '/api/sync/v1/push'); i += 1) {
      await Promise.resolve();
    }
    await coordinator.runExclusive('backup', async () => {
      // 维护取得独占权时，在途同步已被 abort 并完成（发件箱未被修改）。
      const rows = await driver.query<{ state: string }>("SELECT state FROM sync_outbox WHERE op_id = ?", [op.opId]);
      expect(rows[0]?.state).toBe('pending');
    });
    const result = await passPromise;
    expect(result.outcome).toBe('cancelled');
    const rows = await driver.query<{ total: number }>("SELECT COUNT(*) AS total FROM sync_outbox WHERE state = 'pending'");
    expect(Number(rows[0]?.total)).toBe(1);
  });
});

describe('附件 GC 与启动对账', () => {
  const sha = (n: number): string => n.toString(16).padStart(64, '0');

  it('引用计数覆盖活跃附件、冲突候选、待发发件箱与账单回执；墓碑文件可回收，解除引用后回收', async () => {
    const { driver, files, plan } = await setup();
    const now = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO expenses (id, plan_id, occurred_on, category, payment_method, payer_id, amount, amount_cny,
         unit_basis, split_mode, participants_json, shares_json, receipts_json, created_at, updated_at)
       VALUES ('exp-1', ?, '2026-01-01', '餐饮', '微信', 'mem-1', 100, 100, 'per_group', 'equal', '[]', '{}', ?, ?, ?)`,
      [plan.id, JSON.stringify(['att-receipt']), now, now],
    );
    const insertAttachment = async (id: string, sha256: string, deletedAt: string | null): Promise<void> => {
      await driver.execute(
        `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
         VALUES (?, ?, NULL, 'x.txt', 'text/plain', 3, ?, ?, ?)`,
        [id, plan.id, sha256, now, deletedAt],
      );
    };
    await insertAttachment('att-live', sha(1), null);
    await insertAttachment('att-missing', sha(7), null);
    await insertAttachment('att-tomb', sha(1), now);
    await insertAttachment('att-receipt', sha(2), null);
    await driver.execute(
      `INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, created_at, updated_at)
       VALUES ('cf-1', ?, 'attachment/att-conflict/meta', ?, 'open', ?, ?)`,
      [
        plan.id,
        JSON.stringify([
          { value: { attachmentIds: ['att-conflict-inner'], sha256: sha(3) } },
          { value: { sha256: `sha256:${sha(4)}` } },
        ]),
        now,
        now,
      ],
    );
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, created_at)
       VALUES ('op-gc', ?, ?, 'rep-1', 1, 0, ?, 'pending', ?)`,
      [
        'lib-gc',
        plan.id,
        JSON.stringify({
          writes: [
            { register: 'attachment/att-outbox-reg/meta', value: { sha256: sha(5) } },
            { register: 'expense/exp-1/revision', value: { attachmentIds: ['att-outbox'], sha256: sha(6) } },
          ],
        }),
        now,
      ],
    );
    const cacheStates: Array<[string, string]> = [
      [sha(1), 'ready'], [sha(2), 'ready'], [sha(3), 'ready'], [sha(4), 'ready'],
      [sha(5), 'ready'], [sha(6), 'ready'], [sha(7), 'ready'], [sha(8), 'ready'],
      [sha(9), 'downloading'],
    ];
    for (const [value, state] of cacheStates) {
      await driver.execute(
        'INSERT INTO sync_blob_cache (sha256, byte_size, state, updated_at) VALUES (?, 3, ?, ?)',
        [value, state, now],
      );
    }
    const fileIds = ['att-live', 'att-tomb', 'att-receipt', 'att-conflict', 'att-conflict-inner', 'att-outbox', 'att-outbox-reg', 'att-orphan'];
    for (const id of fileIds) await files.put(id, new Uint8Array([1, 2, 3]));

    const first = await collectAttachmentGarbage({ driver, files });
    expect(first.deletedAttachmentIds).toEqual(['att-orphan', 'att-tomb']);
    expect(first.missingAttachmentIds).toEqual(['att-missing']);
    expect(first.removedBlobCacheShas).toEqual([sha(8)]);
    expect(first.retainedAttachmentIds).toEqual([
      'att-conflict', 'att-conflict-inner', 'att-live', 'att-outbox', 'att-outbox-reg', 'att-receipt',
    ]);
    expect(await files.listIds()).not.toContain('att-orphan');
    expect(await files.listIds()).not.toContain('att-tomb');
    // 同 sha 仍有活跃附件引用，blob 缓存保留。
    expect(await driver.query('SELECT state FROM sync_blob_cache WHERE sha256 = ?', [sha(1)])).toEqual([{ state: 'ready' }]);

    // 冲突清除、发件箱隔离、回执清空后，相关文件与 blob 缓存被回收。
    await driver.execute("DELETE FROM sync_conflicts WHERE conflict_id = 'cf-1'");
    await driver.execute("UPDATE sync_outbox SET state = 'quarantined' WHERE op_id = 'op-gc'");
    await driver.execute("DELETE FROM attachments WHERE id IN ('att-tomb', 'att-receipt')");
    await driver.execute("UPDATE expenses SET receipts_json = '[]' WHERE id = 'exp-1'");
    const second = await collectAttachmentGarbage({ driver, files });
    expect(second.deletedAttachmentIds).toEqual([
      'att-conflict', 'att-conflict-inner', 'att-outbox', 'att-outbox-reg', 'att-receipt',
    ]);
    expect(second.missingAttachmentIds).toEqual(['att-missing']);
    expect(second.removedBlobCacheShas).toEqual([sha(2), sha(3), sha(4), sha(5), sha(6)]);
    expect(await files.listIds()).toEqual(['att-live']);
    const remainingCache = await driver.query<{ sha256: string }>('SELECT sha256 FROM sync_blob_cache ORDER BY sha256');
    expect(remainingCache.map((row) => row.sha256)).toEqual([sha(1), sha(7), sha(9)]);
  });

  it('仅在数据库事务提交后删除文件，事务回滚不删除孤儿文件', async () => {
    const { driver, files } = await setup();
    const events: string[] = [];
    const wrapped: SqliteDriver = {
      kind: driver.kind,
      open: () => driver.open(),
      close: () => driver.close(),
      version: () => driver.version(),
      execute: (sql, params) => driver.execute(sql, params),
      transaction: async <T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> => {
        events.push('tx:begin');
        const result = await driver.transaction(async (tx) => {
          try {
            return await work(tx);
          } finally {
            events.push('tx:callback-finish');
          }
        });
        events.push('tx:committed');
        return result;
      },
      async query<T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly SqlValue[],
      ): Promise<T[]> {
        return driver.query<T>(sql, params);
      },
    };
    const originalDelete = files.delete.bind(files);
    files.delete = async (id) => {
      events.push(`delete:${id}`);
      await originalDelete(id);
    };

    await files.put('att-orphan', new Uint8Array([1, 2, 3]));
    const report = await collectAttachmentGarbage({ driver: wrapped, files });
    expect(report.deletedAttachmentIds).toEqual(['att-orphan']);
    expect(events).toEqual(['tx:begin', 'tx:callback-finish', 'tx:committed', 'delete:att-orphan']);
    expect(await files.get('att-orphan')).toBeNull();

    const rollbackDriver: SqliteDriver = {
      ...wrapped,
      transaction: async <T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> =>
        driver.transaction(async (tx) => {
          await work(tx);
          throw new Error('rollback for test');
        }),
    };
    await files.put('att-rollback', new Uint8Array([1, 2, 3]));
    await expect(collectAttachmentGarbage({ driver: rollbackDriver, files })).rejects.toThrow('rollback for test');
    expect(await files.get('att-rollback')).not.toBeNull();
  });

  it('附件新增落盘到元数据落库期间与 GC 互斥，不会被误删', async () => {
    const { driver, files, app, plan } = await setup();
    const originalPut = files.put.bind(files);
    let addedId = '';
    let releasePut!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let markPut!: () => void;
    const putDone = new Promise<void>((resolve) => {
      markPut = resolve;
    });
    files.put = async (id, bytes) => {
      addedId = id;
      await originalPut(id, bytes);
      markPut();
      await gate;
    };

    const addPromise = app.attachments.add({
      planId: plan.id,
      fileName: 'race.txt',
      mimeType: 'text/plain',
      bytes: new Uint8Array([1, 2, 3]),
    });
    await putDone;
    expect(addedId).not.toBe('');
    expect(await files.get(addedId)).not.toBeNull();

    let gcSettled = false;
    const gcPromise = collectAttachmentGarbage({ driver, files }).then((report) => {
      gcSettled = true;
      return report;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(gcSettled).toBe(false);
      expect(await files.get(addedId)).not.toBeNull();
    } finally {
      releasePut();
    }

    const meta = await addPromise;
    const report = await gcPromise;
    expect(meta.id).toBe(addedId);
    expect(report.retainedAttachmentIds).toContain(meta.id);
    expect(report.deletedAttachmentIds).not.toContain(meta.id);
    expect(await files.get(meta.id)).not.toBeNull();
    const content = await app.attachments.read(meta.id);
    expect(content.attachment.id).toBe(meta.id);
    expect(new Uint8Array(content.bytes)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('Node 附件存储使用临时文件原子写入并可清理遗留临时文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-att-store-'));
    tempDirs.push(dir);
    const store = createNodeAttachmentFileStore(join(dir, 'attachments'));
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    await store.put('a-1', bytes);
    const root = join(dir, 'attachments');
    expect(readdirSync(root).sort()).toEqual(['a-1']);
    writeFileSync(join(root, 'a-1.123.tmp'), bytes);
    writeFileSync(join(root, 'x.partial'), bytes);
    writeFileSync(join(root, 'y.TMP-9'), bytes);
    writeFileSync(join(root, 'keep.db'), bytes);
    mkdirSync(join(root, 'dir.tmp'));
    if (!store.cleanupTemp) throw new Error('附件存储未实现 cleanupTemp');
    expect(await store.cleanupTemp()).toBe(3);
    expect(readdirSync(root).sort()).toEqual(['a-1', 'dir.tmp', 'keep.db']);
    expect(await store.listIds()).toEqual(['a-1', 'keep.db']);
    expect(new Uint8Array((await store.get('a-1'))!)).toEqual(bytes);
  });

  it('同步协调器在 PLAN_PURGED 提交后回收计划附件文件与 blob 缓存', async () => {
    const { driver, coordinator, plan, files } = await setup();
    const nowIso = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', 'lib-maint', 'acct-1', 'inst-1', 1, 3, 'replica-local', ?, ?, 0)`,
      [nowIso, nowIso],
    );
    const blobSha = sha(1);
    await files.put('att-purge', new Uint8Array([1, 2, 3]));
    await driver.execute(
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
       VALUES ('att-purge', ?, NULL, 'x.txt', 'text/plain', 3, ?, ?, NULL)`,
      [plan.id, blobSha, nowIso],
    );
    await driver.execute(
      "INSERT INTO sync_blob_cache (sha256, byte_size, state, updated_at) VALUES (?, 3, 'ready', ?)",
      [blobSha, nowIso],
    );
    const boundCommands = createSqliteBoundCommandRunner(driver, { now: () => nowIso });
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-maint',
      planId: plan.id,
      replicaId: 'rep-1',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '将被清除' }],
      knowledge: createMergeState({ libraryId: 'lib-maint' }).knowledge,
      maxLamport: 0,
    });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, 'lib-maint', ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      [op.opId, plan.id, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), nowIso],
    );
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/protocol', () => ({
      status: 200,
      json: {
        instance_id: 'i',
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        minClientVersion: '0.2.0',
      },
    }));
    transport.onPost('/api/sync/v1/push', () => ({
      status: 200,
      json: {
        library_seq: 2,
        epoch: 1,
        results: [{
          op_id: op.opId,
          plan_id: plan.id,
          status: 'rejected_permanent',
          code: 'PLAN_PURGED',
          library_seq: 1,
        }],
      },
    }));
    transport.onGet('/api/sync/v1/pull', () => ({
      status: 200,
      json: { epoch: 1, library_seq: 2, ops: [], next_cursor: 0, has_more: false },
    }));
    const syncCoordinator = createSyncCoordinator({
      driver,
      maintenance: coordinator,
      transport,
      boundCommands,
      clock: { nowIso: () => nowIso },
      random: () => 0.5,
      clientVersion: '0.2.0',
      attachmentFiles: files,
    });

    const result = await syncCoordinator.runSyncPass();
    expect(result.outcome).toBe('pushed');
    expect(await files.listIds()).not.toContain('att-purge');
    const attachmentCount = await driver.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM attachments WHERE plan_id = ?",
      [plan.id],
    );
    expect(Number(attachmentCount[0]?.total)).toBe(0);
    const cacheCount = await driver.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM sync_blob_cache WHERE sha256 = ?',
      [blobSha],
    );
    expect(Number(cacheCount[0]?.total)).toBe(0);
    const planCount = await driver.query<{ total: number }>('SELECT COUNT(*) AS total FROM plans WHERE id = ?', [plan.id]);
    expect(Number(planCount[0]?.total)).toBe(0);
  });
});
