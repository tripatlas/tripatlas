import type { SqliteDriver } from './driver.js';
import { createSerialQueue } from './mutex.js';

/** 维护闸门原因（备份、恢复、清空、绑定、解绑、迁移等）。 */
export type MaintenanceReason = 'backup' | 'restore' | 'clear' | 'bind' | 'unbind' | 'migration' | (string & {});

export interface MaintenanceState {
  active: boolean;
  reason: string | null;
  owner: string | null;
  token: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

export type MaintenanceErrorCode = 'MAINTENANCE_BUSY' | 'MAINTENANCE_ACTIVE';

export class MaintenanceError extends Error {
  readonly code: MaintenanceErrorCode;

  constructor(code: MaintenanceErrorCode, message: string) {
    super(message);
    this.name = 'MaintenanceError';
    this.code = code;
  }
}

export interface InFlightSyncWork {
  readonly name: string;
  readonly signal: AbortSignal;
  /** 完成同步任务（成功或失败都必须调用），让维护闸门可以继续。 */
  complete(): void;
}

interface TrackedWork {
  name: string;
  controller: AbortController;
  done: Promise<void>;
}

export interface MaintenanceCoordinator {
  /** 当前维护状态（读库）。 */
  getState(): Promise<MaintenanceState>;
  /** 维护中？由操作者上下文读取以输出只读状态。 */
  isActive(): Promise<boolean>;
  /**
   * 取得独占维护权：取消并等待在途同步 → 置维护状态 → 执行回调 → 无论成功失败释放。
   * 并发调用按调用顺序串行等待；回调内不要长事务占用驱动队列。
   */
  runExclusive<T>(reason: MaintenanceReason, fn: (state: MaintenanceState) => Promise<T>): Promise<T>;
  /**
   * 登记在途同步任务。维护进行中时立即拒绝；维护开始时会 abort 并等待 complete()。
   */
  beginSyncWork(name: string): Promise<InFlightSyncWork>;
  /** 等待当前所有在途同步任务结束（维护开始前调用）。 */
  cancelAndWaitInFlight(reason: string): Promise<number>;
  /** 写响应落地前校验绑定代次，代次变化立即拒绝。 */
  assertBindingGeneration(expected: number | null | undefined): Promise<void>;
  readBindingGeneration(): Promise<number | null>;
}

interface StateRow {
  active?: unknown;
  reason?: unknown;
  owner?: unknown;
  token?: unknown;
  started_at?: unknown;
  updated_at?: unknown;
  [key: string]: unknown;
}

interface BindingGenerationRow {
  binding_generation?: unknown;
  [key: string]: unknown;
}

function toState(row: StateRow | undefined): MaintenanceState {
  return {
    active: Number(row?.active ?? 0) === 1,
    reason: typeof row?.reason === 'string' ? row.reason : null,
    owner: typeof row?.owner === 'string' ? row.owner : null,
    token: typeof row?.token === 'string' ? row.token : null,
    startedAt: typeof row?.started_at === 'string' ? row.started_at : null,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : null,
  };
}

interface AsyncTokenContext {
  run<T>(token: symbol, fn: () => Promise<T>): Promise<T>;
  current(): symbol | undefined;
}

/**
 * 仅在运行时支持 Node 内置模块时启用异步上下文；移动端/浏览器回退为忙碌即拒绝重入。
 * 使用 process.getBuiltinModule 避免让平台无关包静态依赖 node:async_hooks。
 */
function createAsyncTokenContext(): AsyncTokenContext | null {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const hooks = proc?.getBuiltinModule?.('node:async_hooks') as
      | {
          AsyncLocalStorage?: new <T>() => {
            run<R>(store: T, callback: () => R): R;
            getStore(): T | undefined;
          };
        }
      | undefined;
    const Storage = hooks?.AsyncLocalStorage;
    if (!Storage) return null;
    const storage = new Storage<symbol>();
    return {
      run: (token, fn) => storage.run(token, fn),
      current: () => storage.getStore(),
    };
  } catch {
    return null;
  }
}

/**
 * 创建本地 SQLite 维护协调器。
 *
 * - `sync_maintenance` 行是持久维护标记：备份排除该表、恢复/清空会清掉同步表；
 * - 内存中的互斥队列保证同进程内独占，数据库事务内复核持久标记保证多协调器/多连接互斥；
 * - 在途同步任务在取得闸门前先 abort 并等待完成，避免维护期间还有同步写入落地；
 * - 独占回调内重入会立即失败，避免等待自身队列而死锁；
 * - 进程崩溃留下的 active 标记由 `resetStaleMaintenance` 在启动时清理。
 */
export function createSqliteMaintenanceCoordinator(
  driver: SqliteDriver,
  options: { now?: () => string; owner?: string } = {},
): MaintenanceCoordinator {
  const now = options.now ?? (() => new Date().toISOString());
  const owner = options.owner ?? 'local';
  let tokenSeq = 0;
  let exclusiveTail: Promise<void> = Promise.resolve();
  const gate = createSerialQueue();
  const tokenContext = createAsyncTokenContext();
  const exclusiveToken = Symbol('maintenance-exclusive');
  const inFlight = new Set<TrackedWork>();
  let maintenanceActive = false;

  async function readState(): Promise<MaintenanceState> {
    const rows = await driver.query<StateRow>(
      'SELECT active, reason, owner, token, started_at, updated_at FROM sync_maintenance WHERE id = 1',
    );
    return toState(rows[0]);
  }

  async function writeState(
    active: boolean,
    reason: string | null,
    token: string | null,
    startedAt: string | null,
  ): Promise<MaintenanceState> {
    const at = now();
    await driver.execute(
      `INSERT INTO sync_maintenance (id, active, reason, owner, token, started_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         active = excluded.active, reason = excluded.reason, owner = excluded.owner,
         token = excluded.token, started_at = excluded.started_at, updated_at = excluded.updated_at`,
      [active ? 1 : 0, reason, owner, token, startedAt, at],
    );
    return { active, reason, owner, token, startedAt, updatedAt: at };
  }

  async function claimState(
    reason: string,
    token: string,
    startedAt: string,
  ): Promise<MaintenanceState> {
    return driver.transaction(async (tx) => {
      const rows = await tx.query<StateRow>('SELECT active FROM sync_maintenance WHERE id = 1');
      if (Number(rows[0]?.active ?? 0) === 1) {
        throw new MaintenanceError('MAINTENANCE_BUSY', '维护操作正在进行，请稍后重试');
      }
      await tx.execute(
        `INSERT INTO sync_maintenance (id, active, reason, owner, token, started_at, updated_at)
         VALUES (1, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           active = 1, reason = excluded.reason, owner = excluded.owner,
           token = excluded.token, started_at = excluded.started_at, updated_at = excluded.updated_at`,
        [reason, owner, token, startedAt, startedAt],
      );
      return { active: true, reason, owner, token, startedAt, updatedAt: startedAt };
    });
  }

  async function cancelAndWaitInFlight(reason: string): Promise<number> {
    if (inFlight.size === 0) return 0;
    const pending = [...inFlight];
    for (const work of pending) {
      if (!work.controller.signal.aborted) work.controller.abort(reason);
    }
    await Promise.allSettled(pending.map((work) => work.done));
    return pending.length;
  }

  async function runExclusive<T>(
    reason: MaintenanceReason,
    fn: (state: MaintenanceState) => Promise<T>,
  ): Promise<T> {
    if (tokenContext) {
      if (tokenContext.current() === exclusiveToken) {
        throw new MaintenanceError('MAINTENANCE_BUSY', '当前维护独占回调内不能再次进入维护操作');
      }
    } else if (maintenanceActive) {
      throw new MaintenanceError('MAINTENANCE_BUSY', '维护操作正在进行，请稍后重试');
    }
    let release!: () => void;
    const previous = exclusiveTail;
    exclusiveTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const state = await gate.run(async () => {
        if (maintenanceActive) {
          throw new MaintenanceError('MAINTENANCE_BUSY', '维护操作正在进行，请稍后重试');
        }
        const token = `mnt-${Date.now()}-${(tokenSeq += 1)}`;
        const claimed = await claimState(reason, token, now());
        maintenanceActive = true;
        return claimed;
      });
      try {
        await cancelAndWaitInFlight(reason);
        if (tokenContext) {
          return await tokenContext.run(exclusiveToken, () => fn(state));
        }
        return await fn(state);
      } finally {
        await writeState(false, null, null, null).catch(() => undefined);
        maintenanceActive = false;
      }
    } finally {
      maintenanceActive = false;
      release();
    }
  }

  async function beginSyncWork(name: string): Promise<InFlightSyncWork> {
    return gate.run(async () => {
      if (maintenanceActive || (await readState()).active) {
        throw new MaintenanceError('MAINTENANCE_ACTIVE', '维护期间暂停同步，请稍后重试');
      }
      const controller = new AbortController();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const tracked: TrackedWork = { name, controller, done };
      inFlight.add(tracked);
      let finished = false;
      return {
        name,
        signal: controller.signal,
        complete() {
          if (finished) return;
          finished = true;
          inFlight.delete(tracked);
          resolveDone();
        },
      };
    });
  }

  async function readBindingGeneration(): Promise<number | null> {
    const rows = await driver.query<BindingGenerationRow>(
      'SELECT binding_generation FROM sync_binding WHERE id = 1',
    );
    const value = rows[0]?.binding_generation;
    return value === null || value === undefined ? null : Number(value);
  }

  async function assertBindingGeneration(expected: number | null | undefined): Promise<void> {
    if (expected === null || expected === undefined) return;
    const current = await readBindingGeneration();
    if (current !== expected) {
      throw new MaintenanceError(
        'MAINTENANCE_BUSY',
        `绑定代次已变化（期望 ${expected}，当前 ${String(current)}），写入已拒绝`,
      );
    }
  }

  return {
    getState: readState,
    async isActive() {
      if (maintenanceActive) return true;
      return (await readState()).active;
    },
    runExclusive,
    beginSyncWork,
    cancelAndWaitInFlight,
    assertBindingGeneration,
    readBindingGeneration,
  };
}

/**
 * 启动时清理崩溃遗留的维护标记；返回被清理的旧状态（不存在或未激活时返回 null）。
 */
export async function resetStaleMaintenance(
  driver: SqliteDriver,
  now: () => string = () => new Date().toISOString(),
): Promise<MaintenanceState | null> {
  const rows = await driver.query<StateRow>(
    'SELECT active, reason, owner, token, started_at, updated_at FROM sync_maintenance WHERE id = 1',
  );
  const previous = toState(rows[0]);
  if (!previous.active) return null;
  await driver.execute(
    `UPDATE sync_maintenance
        SET active = 0, reason = NULL, owner = NULL, token = NULL, started_at = NULL, updated_at = ?
      WHERE id = 1`,
    [now()],
  );
  return previous;
}

/**
 * 清理工作目录内遗留的临时文件（如上传/附件 staging 的 `*.tmp`、`*.partial`）。
 * 启动时或维护取得独占权后调用；只删除明确的临时文件，不碰业务数据。
 */
export function cleanupOrphanTempFiles(
  listFiles: () => Promise<string[]>,
  removeFile: (path: string) => Promise<void>,
): Promise<number> {
  return listFiles().then(async (paths) => {
    let removed = 0;
    for (const path of paths) {
      const lower = path.toLowerCase();
      if (!lower.endsWith('.tmp') && !lower.endsWith('.partial') && !lower.includes('.tmp-')) continue;
      try {
        await removeFile(path);
        removed += 1;
      } catch {
        // 清理失败不阻塞启动
      }
    }
    return removed;
  });
}
