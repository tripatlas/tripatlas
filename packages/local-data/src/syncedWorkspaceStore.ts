/**
 * 绑定空间业务写入桥：本地服务层通过普通 `WorkspaceStore` 写入时，
 * 自动把寄存器变化编著为同步操作并写入发件箱（与业务写入同一 SQLite 事务）。
 *
 * - 未绑定空间：纯委托本地仓储，不产生同步操作。
 * - 已绑定空间：每次写入前后对比该计划的规范寄存器（`exportLocalRegisters`），
 *   有变化才生成一个操作；维护/只读/未映射账号会回滚整个事务；
 *   物化投影、刷新冲突与推进副本序号与显式命令层一致。
 * - 草稿、模板、AI、工作空间元数据与 `clearAll` 属于本地状态，不生成同步操作；
 *   其中草稿写入会在已绑定空间提交后通过 `onLocalChange` 通知宿主触发私有草稿同步。
 */
import type {
  DraftRecord,
  ItineraryVersionDetail,
  MemberView,
  OperatorBindingProvider,
  Plan,
  WorkspaceStore,
} from '@tripatlas/core';

import { BoundSyncError, openBoundTxRuntime, type BoundOpWrite, type BoundTxRuntime } from './boundCommands.js';
import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { exportLocalRegisters, type ExportedRegister } from './localRegisterExport.js';
import { openSharedTxRuntime, readSharedCopy } from './sharedSync.js';
import { createSqliteWorkspaceStore, createSqliteWorkspaceStoreForExecutor } from './workspaceStore.js';

export interface SyncedWorkspaceStoreOptions {
  now?: () => string;
  /** 兼容接口；账号到成员映射以绑定同步表 `sync_member_links` 为准。 */
  operatorBinding?: OperatorBindingProvider;
  /**
   * 本地事务提交且实际产生可同步变化后调用（寄存器写入或草稿变更）。
   * 用于宿主去抖触发自动同步；未绑定空间不调用，回调异常不影响已提交写入。
   */
  onLocalChange?: () => void;
}

interface TxHooks {
  beforeMutation(planId: string): Promise<void>;
  markDraftChange(): void;
  finalize(): Promise<boolean>;
}

function createTxHooks(rawTx: SqliteExecutor, runtime: BoundTxRuntime | null, now: string): TxHooks {
  const touched = new Map<string, Map<string, ExportedRegister>>();
  let draftChanged = false;

  async function snapshot(planId: string): Promise<void> {
    if (touched.has(planId)) return;
    if (!runtime && !(await readSharedCopy(rawTx, planId))) return;
    const exported = await exportLocalRegisters(rawTx);
    const map = new Map<string, ExportedRegister>();
    for (const register of exported.registersByPlan[planId] ?? []) {
      map.set(register.path, register);
    }
    touched.set(planId, map);
  }

  return {
    async beforeMutation(planId: string): Promise<void> {
      await snapshot(planId);
    },

    markDraftChange(): void {
      if (runtime) draftChanged = true;
    },

    async finalize(): Promise<boolean> {
      if (touched.size === 0) return draftChanged;
      const after = await exportLocalRegisters(rawTx);
      const touchedPlanIds = [...touched.keys()].sort();
      const ownAuthoredPlanIds: string[] = [];
      const sharedWrites: Array<{ planId: string; writes: BoundOpWrite[] }> = [];
      const ownTouchedPlanIds: string[] = [];
      let changed = false;
      for (const planId of touchedPlanIds) {
        const before = touched.get(planId) ?? new Map<string, ExportedRegister>();
        const registersAfter = after.registersByPlan[planId] ?? [];
        const writes: BoundOpWrite[] = [];
        for (const register of registersAfter) {
          const previous = before.get(register.path);
          if (!previous || previous.valueHash !== register.valueHash) {
            writes.push({ register: register.path, value: register.value });
          }
        }
        if (writes.length === 0) continue;
        changed = true;
        const sharedCopy = await readSharedCopy(rawTx, planId);
        if (sharedCopy) {
          sharedWrites.push({ planId, writes });
          continue;
        }
        if (!runtime) continue;
        ownTouchedPlanIds.push(planId);
        const accountId = runtime.accountId ?? '';
        const links = await rawTx.query<{ member_id?: unknown }>(
          'SELECT member_id FROM sync_member_links WHERE plan_id = ? AND account_id = ?',
          [planId, accountId],
        );
        let memberId = links[0]?.member_id;
        if (
          (typeof memberId !== 'string' || memberId.length === 0) &&
          before.size === 0 &&
          accountId.length > 0
        ) {
          // 绑定空间内新建计划：新计划的 owner 成员尚未进入映射表，同一事务内补建当前账号映射。
          const owners = await rawTx.query<{ member_id?: unknown }>(
            `SELECT member_id FROM plan_members
              WHERE plan_id = ? AND role = 'owner' AND status = 'active'
              ORDER BY seq ASC LIMIT 1`,
            [planId],
          );
          const ownerMemberId = owners[0]?.member_id;
          if (typeof ownerMemberId === 'string' && ownerMemberId.length > 0) {
            await rawTx.execute(
              `INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)
               ON CONFLICT(plan_id, account_id) DO UPDATE SET member_id = excluded.member_id`,
              [planId, ownerMemberId, accountId],
            );
            memberId = ownerMemberId;
          }
        }
        if (accountId.length === 0 || typeof memberId !== 'string' || memberId.length === 0) {
          throw new BoundSyncError(
            'ACTOR_NOT_MAPPED',
            '当前账号尚未映射到该计划成员，无法记录同步修改',
            { planId },
          );
        }
        await runtime.author(planId, memberId, writes);
        if (before.size === 0) {
          // 新建计划后立即进入资料页/工作区会按账号链接解析当前成员角色；物化时按绑定账号写入 owner 链接，
          // 不等服务端 ack 回来才补上。
          await runtime.materialize(planId);
        }
        ownAuthoredPlanIds.push(planId);
      }
      for (const item of sharedWrites) {
        const sharedRuntime = await openSharedTxRuntime(rawTx, item.planId, now);
        if (!sharedRuntime) {
          throw new BoundSyncError('NOT_BOUND', '共享计划本地副本不存在，无法记录同步修改', { planId: item.planId });
        }
        await sharedRuntime.author(item.writes);
        await sharedRuntime.materialize();
        await sharedRuntime.finalize();
      }
      if (runtime) {
        for (const planId of touchedPlanIds) {
          if (ownTouchedPlanIds.includes(planId)) continue;
          if (sharedWrites.some((item) => item.planId === planId)) continue;
          if (await readSharedCopy(rawTx, planId)) continue;
          await runtime.materialize(planId);
        }
        await runtime.finalize(ownAuthoredPlanIds);
      }
      return changed || draftChanged;
    },
  };
}

function createTxStore(base: WorkspaceStore, hooks: TxHooks): WorkspaceStore {
  const store: WorkspaceStore = {
    ...(base.operatorBinding ? { operatorBinding: base.operatorBinding } : {}),
    meta: base.meta,

    plans: {
      list: (includeDeleted) => base.plans.list(includeDeleted),
      findById: (id) => base.plans.findById(id),
      async insert(plan: Plan): Promise<void> {
        await hooks.beforeMutation(plan.id);
        await base.plans.insert(plan);
      },
      async update(plan: Plan): Promise<void> {
        await hooks.beforeMutation(plan.id);
        await base.plans.update(plan);
      },
    },

    members: {
      listByPlan: (planId) => base.members.listByPlan(planId),
      findById: (planId, memberId) => base.members.findById(planId, memberId),
      async insert(member: MemberView): Promise<void> {
        await hooks.beforeMutation(member.planId);
        await base.members.insert(member);
      },
      async update(member: MemberView): Promise<void> {
        await hooks.beforeMutation(member.planId);
        await base.members.update(member);
      },
    },

    itinerary: {
      listByPlan: (planId) => base.itinerary.listByPlan(planId),
      listSnapshots: (planId) => base.itinerary.listSnapshots(planId),
      listArchives: (planId) => base.itinerary.listArchives(planId),
      findById: (planId, versionId) => base.itinerary.findById(planId, versionId),
      findActive: (planId) => base.itinerary.findActive(planId),
      maxVersionNo: (planId) => base.itinerary.maxVersionNo(planId),
      async insert(version: ItineraryVersionDetail): Promise<void> {
        await hooks.beforeMutation(version.planId);
        await base.itinerary.insert(version);
      },
      async update(version: ItineraryVersionDetail): Promise<void> {
        await hooks.beforeMutation(version.planId);
        await base.itinerary.update(version);
      },
      async setActiveVersion(planId: string, versionId: string | null): Promise<void> {
        await hooks.beforeMutation(planId);
        await base.itinerary.setActiveVersion(planId, versionId);
      },
      async deleteById(planId: string, versionId: string): Promise<void> {
        await hooks.beforeMutation(planId);
        await base.itinerary.deleteById(planId, versionId);
      },
    },

    expenses: {
      listByPlan: (planId, includeDeleted) => base.expenses.listByPlan(planId, includeDeleted),
      listSettlementByPlan: (planId) => base.expenses.listSettlementByPlan(planId),
      findById: (planId, expenseId) => base.expenses.findById(planId, expenseId),
      async insert(expense): Promise<void> {
        await hooks.beforeMutation(expense.planId);
        await base.expenses.insert(expense);
      },
      async update(expense): Promise<void> {
        await hooks.beforeMutation(expense.planId);
        await base.expenses.update(expense);
      },
    },

    drafts: {
      listByPlan: (planId) => base.drafts.listByPlan(planId),
      findById: (id) => base.drafts.findById(id),
      async insert(draft: DraftRecord): Promise<void> {
        await base.drafts.insert(draft);
        hooks.markDraftChange();
      },
      async update(draft: DraftRecord): Promise<void> {
        await base.drafts.update(draft);
        hooks.markDraftChange();
      },
    },
    templates: base.templates,
    ai: base.ai,

    attachments: {
      listAll: () => base.attachments.listAll(),
      listByPlan: (planId) => base.attachments.listByPlan(planId),
      listByExpense: (planId, expenseId) => base.attachments.listByExpense(planId, expenseId),
      findById: (id) => base.attachments.findById(id),
      async insert(attachment): Promise<void> {
        await hooks.beforeMutation(attachment.planId);
        await base.attachments.insert(attachment);
      },
      async deleteById(id: string): Promise<void> {
        const rows = await base.attachments.findById(id);
        if (rows) await hooks.beforeMutation(rows.planId);
        await base.attachments.deleteById(id);
      },
    },

    transaction<T>(work: (tx: WorkspaceStore) => Promise<T>): Promise<T> {
      return work(store);
    },

    clearAll(): Promise<void> {
      return base.clearAll();
    },
  };
  return store;
}

/**
 * 在打开的 SQLite 驱动上创建带同步写入桥的业务仓储。
 * 调用方负责先执行迁移。
 */
export function createSqliteSyncedWorkspaceStore(
  driver: SqliteDriver,
  options: SyncedWorkspaceStoreOptions = {},
): WorkspaceStore {
  const clock = options.now ?? (() => new Date().toISOString());
  const rootBase = createSqliteWorkspaceStore(driver);

  async function runInBoundTx<T>(
    work: (store: WorkspaceStore, rawTx: SqliteExecutor) => Promise<T>,
  ): Promise<T> {
    const outcome = await driver.transaction(async (rawTx) => {
      const now = clock();
      const runtime = await openBoundTxRuntime(rawTx, now);
      const hooks = createTxHooks(rawTx, runtime, now);
      const txStore = createTxStore(createSqliteWorkspaceStoreForExecutor(rawTx), hooks);
      const result = await work(txStore, rawTx);
      const changed = await hooks.finalize();
      return { result, changed };
    });
    if (outcome.changed) {
      try {
        options.onLocalChange?.();
      } catch {
        // 自动同步触发是写入后的附带动作，失败不能影响已提交的业务数据。
      }
    }
    return outcome.result;
  }

  const store: WorkspaceStore = {
    ...(rootBase.operatorBinding ? { operatorBinding: rootBase.operatorBinding } : {}),
    meta: rootBase.meta,

    plans: {
      list: (includeDeleted) => rootBase.plans.list(includeDeleted),
      findById: (id) => rootBase.plans.findById(id),
      insert: (plan) => runInBoundTx((tx) => tx.plans.insert(plan)),
      update: (plan) => runInBoundTx((tx) => tx.plans.update(plan)),
    },

    members: {
      listByPlan: (planId) => rootBase.members.listByPlan(planId),
      findById: (planId, memberId) => rootBase.members.findById(planId, memberId),
      insert: (member) => runInBoundTx((tx) => tx.members.insert(member)),
      update: (member) => runInBoundTx((tx) => tx.members.update(member)),
    },

    itinerary: {
      listByPlan: (planId) => rootBase.itinerary.listByPlan(planId),
      listSnapshots: (planId) => rootBase.itinerary.listSnapshots(planId),
      listArchives: (planId) => rootBase.itinerary.listArchives(planId),
      findById: (planId, versionId) => rootBase.itinerary.findById(planId, versionId),
      findActive: (planId) => rootBase.itinerary.findActive(planId),
      maxVersionNo: (planId) => rootBase.itinerary.maxVersionNo(planId),
      insert: (version) => runInBoundTx((tx) => tx.itinerary.insert(version)),
      update: (version) => runInBoundTx((tx) => tx.itinerary.update(version)),
      setActiveVersion: (planId, versionId) =>
        runInBoundTx((tx) => tx.itinerary.setActiveVersion(planId, versionId)),
      deleteById: (planId, versionId) =>
        runInBoundTx((tx) => tx.itinerary.deleteById(planId, versionId)),
    },

    expenses: {
      listByPlan: (planId, includeDeleted) => rootBase.expenses.listByPlan(planId, includeDeleted),
      listSettlementByPlan: (planId) => rootBase.expenses.listSettlementByPlan(planId),
      findById: (planId, expenseId) => rootBase.expenses.findById(planId, expenseId),
      insert: (expense) => runInBoundTx((tx) => tx.expenses.insert(expense)),
      update: (expense) => runInBoundTx((tx) => tx.expenses.update(expense)),
    },

    drafts: {
      listByPlan: (planId) => rootBase.drafts.listByPlan(planId),
      findById: (id) => rootBase.drafts.findById(id),
      insert: (draft) => runInBoundTx((tx) => tx.drafts.insert(draft)),
      update: (draft) => runInBoundTx((tx) => tx.drafts.update(draft)),
    },
    templates: rootBase.templates,
    ai: rootBase.ai,

    attachments: {
      listAll: () => rootBase.attachments.listAll(),
      listByPlan: (planId) => rootBase.attachments.listByPlan(planId),
      listByExpense: (planId, expenseId) => rootBase.attachments.listByExpense(planId, expenseId),
      findById: (id) => rootBase.attachments.findById(id),
      insert: (attachment) => runInBoundTx((tx) => tx.attachments.insert(attachment)),
      deleteById: (id) => runInBoundTx((tx) => tx.attachments.deleteById(id)),
    },

    transaction<T>(work: (tx: WorkspaceStore) => Promise<T>): Promise<T> {
      return runInBoundTx((tx) => work(tx));
    },

    clearAll(): Promise<void> {
      return rootBase.clearAll();
    },
  };

  return store;
}
