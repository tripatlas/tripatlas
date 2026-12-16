/**
 * 同步域服务：推送离线变更、按复合游标增量拉取。
 *
 * 每条推送 mutation 的业务写入、幂等键占用与结果记录在同一事务内完成；
 * 失败会整体回滚，客户端可以用同一个 client_mutation_id 安全重试。
 */
import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../logger.js';
import { createExpense, deleteExpense, updateExpense } from '../expenses/service.js';
import { ExpenseRepository } from '../expenses/repository.js';
import { ItineraryRepository } from '../itinerary/repository.js';
import { MemberRepository } from '../members/repository.js';
import { updatePlan } from '../plans/service.js';
import { PlanRepository } from '../plans/repository.js';
import { UserRepository } from '../auth/repository.js';
import { decodeSyncCursor, encodeSyncCursor } from '@tripatlas/shared/sync';
import { SYNC_PULL_LIMIT, SyncRepository, type SyncChange } from './repository.js';

/** 同步服务依赖。 */
export interface SyncServiceDeps {
  db: Database;
  sync: SyncRepository;
  members: MemberRepository;
  plans: PlanRepository;
  itinerary: ItineraryRepository;
  users: UserRepository;
  expenses: ExpenseRepository;
  logger: Logger;
}

/** 单条 mutation。 */
export interface SyncMutation {
  client_mutation_id: string;
  entity: 'plan' | 'expense';
  op: 'create' | 'update' | 'delete';
  payload: Record<string, unknown>;
  base_rev?: number;
  plan_id?: string;
}

/** 单条 mutation 的结果。 */
export interface SyncMutationResult {
  client_mutation_id: string;
  status: 'applied' | 'already_applied' | 'conflict' | 'failed' | 'unsupported';
  rev?: number;
  message?: string;
  server_value?: unknown;
}

/** 在指定数据库句柄（通常是事务）上重建全部仓储，保证写入与幂等记录同事务。 */
function withDatabase(deps: SyncServiceDeps, db: Database): SyncServiceDeps {
  return {
    db,
    sync: new SyncRepository(db),
    members: new MemberRepository(db),
    plans: new PlanRepository(db),
    itinerary: new ItineraryRepository(db),
    users: new UserRepository(db),
    expenses: new ExpenseRepository(db),
    logger: deps.logger,
  };
}

/** 用于让事务回滚并携带业务结果的内部信号。 */
class RejectedMutation extends Error {
  constructor(readonly outcome: SyncMutationResult) {
    super(outcome.message ?? outcome.status);
  }
}

const RACE_MARKER = Symbol('sync-claim-race');

/** 推送本地离线变更。 */
export async function push(
  deps: SyncServiceDeps,
  userId: string,
  mutations: readonly SyncMutation[],
): Promise<{ results: SyncMutationResult[] }> {
  const results: SyncMutationResult[] = [];

  for (const mutation of mutations) {
    const planId = mutation.plan_id ?? String(mutation.payload['plan_id'] ?? mutation.payload['id'] ?? '');
    try {
      const result = await deps.db.transaction(async (tx) => {
        const txDeps = withDatabase(deps, tx as unknown as Database);
        const owner = await txDeps.sync.findMutationOwner(mutation.client_mutation_id);
        if (owner !== null) {
          return owner === userId
            ? { client_mutation_id: mutation.client_mutation_id, status: 'already_applied' as const }
            : {
                client_mutation_id: mutation.client_mutation_id,
                status: 'failed' as const,
                message: '幂等键已被其他账号占用，请换新键后重试',
              };
        }
        const claimed = await txDeps.sync.claimMutation(
          mutation.client_mutation_id,
          userId,
          planId || null,
        );
        if (!claimed) return RACE_MARKER;

        let outcome: SyncMutationResult;
        try {
          outcome = await applyOne(txDeps, userId, mutation);
        } catch (error) {
          if (error instanceof AppError) {
            throw new RejectedMutation({
              client_mutation_id: mutation.client_mutation_id,
              status: error.code === 'CONFLICT' ? 'conflict' : 'failed',
              message: error.message,
              ...(error.code === 'CONFLICT' ? { server_value: error.details } : {}),
            });
          }
          throw error;
        }
        if (outcome.status !== 'applied') throw new RejectedMutation(outcome);
        await txDeps.sync.setMutationResult(
          mutation.client_mutation_id,
          outcome.rev !== undefined ? String(outcome.rev) : 'ok',
        );
        return outcome;
      });

      if (result === RACE_MARKER) {
        const owner = await deps.sync.findMutationOwner(mutation.client_mutation_id);
        results.push(
          owner === userId
            ? { client_mutation_id: mutation.client_mutation_id, status: 'already_applied' }
            : {
                client_mutation_id: mutation.client_mutation_id,
                status: 'failed',
                message: '幂等键正被其他请求占用，请重试',
              },
        );
      } else {
        results.push(result);
      }
    } catch (error) {
      if (error instanceof RejectedMutation) {
        results.push(error.outcome);
        continue;
      }
      deps.logger.error('同步变更应用失败', {
        client_mutation_id: mutation.client_mutation_id,
        error: error instanceof Error ? error.message : String(error),
      });
      results.push({
        client_mutation_id: mutation.client_mutation_id,
        status: 'failed',
        message: '同步失败，请稍后重试',
      });
    }
  }

  return { results };
}

/**
 * 拉取服务端变更（仅自己可见范围）。
 *
 * 游标指向本批最后一条变更的 `(updated_at, id, entity)`；无法识别的游标按空游标处理，
 * 从最早记录重新拉取。单批上限按合并后的结果计数，不会因某一类数据被截断而跳过另一类。
 */
export async function pull(
  deps: SyncServiceDeps,
  userId: string,
  since: string,
  planId?: string,
): Promise<{ changes: SyncChange[]; server_cursor: string }> {
  const cursor = decodeSyncCursor(since);
  const fetchLimit = SYNC_PULL_LIMIT + 1;
  const [plans, expenses] = await Promise.all([
    deps.sync.pullPlansSince(userId, cursor, fetchLimit, planId),
    deps.sync.pullExpensesSince(userId, cursor, fetchLimit, planId),
  ]);

  const changes = [...plans, ...expenses].sort(compareChanges);
  const page = changes.slice(0, SYNC_PULL_LIMIT);
  const last = page[page.length - 1];
  const nextCursor = last
    ? encodeSyncCursor({ updated_at: last.updated_at, id: last.id, entity: last.entity })
    : cursor
      ? encodeSyncCursor(cursor)
      : '';
  return { changes: page, server_cursor: nextCursor };
}

function compareChanges(a: SyncChange, b: SyncChange): number {
  if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  if (a.entity === b.entity) return 0;
  return a.entity === 'plan' ? -1 : 1;
}

/** 应用单条 mutation。 */
async function applyOne(
  deps: SyncServiceDeps,
  userId: string,
  mutation: SyncMutation,
): Promise<SyncMutationResult> {
  if (mutation.entity === 'expense') {
    const planId = mutation.plan_id ?? String(mutation.payload['plan_id'] ?? '');
    if (!planId) {
      return { client_mutation_id: mutation.client_mutation_id, status: 'failed', message: '缺少 plan_id' };
    }
    const member = await deps.members.findByPlanAndUser(planId, userId);
    if (!member) {
      return { client_mutation_id: mutation.client_mutation_id, status: 'failed', message: '你不是该旅行的成员' };
    }
    const expenseDeps = {
      db: deps.db,
      expenses: deps.expenses,
      members: deps.members,
      logger: deps.logger,
    };

    if (mutation.op === 'create') {
      const p = mutation.payload;
      const created = await createExpense(expenseDeps, planId, member.member_id, {
        occurred_on: String(p['occurred_on'] ?? ''),
        category: String(p['category'] ?? '其他'),
        payment_method: String(p['payment_method'] ?? '现金'),
        payer_id: String(p['payer_id'] ?? member.member_id),
        amount: Number(p['amount'] ?? 0),
        ...(typeof p['currency'] === 'string' ? { currency: p['currency'] } : {}),
        ...(typeof p['fx_rate'] === 'number' || p['fx_rate'] === null
          ? { fx_rate: p['fx_rate'] as number | null }
          : {}),
        unit_basis: String(p['unit_basis'] ?? 'per_person'),
        ...(typeof p['unit_price'] === 'number' || p['unit_price'] === null
          ? { unit_price: p['unit_price'] as number | null }
          : {}),
        ...(typeof p['quantity'] === 'number' || p['quantity'] === null
          ? { quantity: p['quantity'] as number | null }
          : {}),
        split_mode: String(p['split_mode'] ?? 'equal'),
        participants: Array.isArray(p['participants']) ? (p['participants'] as string[]) : [member.member_id],
        ...(p['shares'] && typeof p['shares'] === 'object'
          ? { shares: p['shares'] as Record<string, number> }
          : {}),
        ...(p['ratios'] && typeof p['ratios'] === 'object'
          ? { ratios: p['ratios'] as Record<string, number> }
          : {}),
        ...(typeof p['note'] === 'string' || p['note'] === null ? { note: p['note'] as string | null } : {}),
        ...(typeof p['phase_id'] === 'string' || p['phase_id'] === null
          ? { phase_id: p['phase_id'] as string | null }
          : {}),
        ...(typeof p['phase_auto'] === 'boolean' ? { phase_auto: p['phase_auto'] } : {}),
        ...(typeof p['related_expense_id'] === 'string' || p['related_expense_id'] === null
          ? { related_expense_id: p['related_expense_id'] as string | null }
          : {}),
        ...(typeof p['budget_item_id'] === 'string' || p['budget_item_id'] === null
          ? { budget_item_id: p['budget_item_id'] as string | null }
          : {}),
        ...(typeof p['node_key'] === 'string' || p['node_key'] === null
          ? { node_key: p['node_key'] as string | null }
          : {}),
      });
      return { client_mutation_id: mutation.client_mutation_id, status: 'applied', rev: created.revision };
    }
    if (mutation.op === 'update') {
      const updated = await updateExpense(
        expenseDeps,
        planId,
        member.role,
        member.member_id,
        String(mutation.payload['id'] ?? ''),
        mutation.payload,
        mutation.base_rev ?? null,
      );
      return { client_mutation_id: mutation.client_mutation_id, status: 'applied', rev: updated.revision };
    }
    await deleteExpense(
      expenseDeps,
      planId,
      member.role,
      member.member_id,
      String(mutation.payload['id'] ?? ''),
    );
    return { client_mutation_id: mutation.client_mutation_id, status: 'applied', rev: 0 };
  }

  if (mutation.entity === 'plan') {
    if (mutation.op !== 'update') {
      return {
        client_mutation_id: mutation.client_mutation_id,
        status: 'unsupported',
        message: '计划仅支持在同步中更新，创建与删除请使用计划接口',
      };
    }
    const planId = mutation.plan_id ?? String(mutation.payload['id'] ?? '');
    const member = await deps.members.findByPlanAndUser(planId, userId);
    if (!member) {
      return { client_mutation_id: mutation.client_mutation_id, status: 'failed', message: '你不是该旅行的成员' };
    }
    const updated = await updatePlan(
      {
        db: deps.db,
        plans: deps.plans,
        members: deps.members,
        users: deps.users,
        itinerary: deps.itinerary,
        expenses: deps.expenses,
        logger: deps.logger,
      },
      planId,
      member.role,
      mutation.payload,
      mutation.base_rev ?? null,
    );
    return { client_mutation_id: mutation.client_mutation_id, status: 'applied', rev: updated.revision };
  }

  return { client_mutation_id: mutation.client_mutation_id, status: 'unsupported', message: '不支持的实体类型' };
}
