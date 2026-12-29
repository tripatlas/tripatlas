/**
 * 已绑定计划的统一写守卫（白名单模型）。
 *
 * 只要计划在 `plan_library_bindings` 中存在绑定记录，未接入命令层的业务写路由对该计划的写入一律拒绝：
 * `403 PLAN_BOUND_COMMAND_ONLY`。仅以下写操作在白名单内：
 * - 新建计划（`POST /api/plans`、`POST /api/plans/from-route`，尚无 planId）；
 * - 已绑定计划上的临时草稿创建 / 临时 AI 生成（只写草稿，不落版本）；
 * - 草稿放弃 / 打回（只改草稿状态，不写计划）；草稿采纳与「应用到当前行程」统一走 `draft.adopt` 命令，
 *   存档创建 / 恢复 / 保留 / 删除统一走 `archive.*` 命令，避免直写 SQL 生效指针与同步寄存器分叉；
 * - 同步协议与命令层端点（`/api/sync/v1/*`、计划命令层）；
 * - 成员账号协作路由（邀请创建与接受、角色变更、移除、解绑账号、退出计划），服务层对已绑定计划走命令层；
 * - 分享链接管理写路由（服务端独占数据，不写同步寄存器）；
 * - 所有权转移（服务层在单事务内迁移计划库、成员角色与 owner）；
 * - 彻底删除计划（服务端计划库清除或在线计划清除）。
 *
 * 新路由默认不在白名单内：只要路径带计划 id 且计划已绑定，就会被拒绝，
 * 避免「逐路由黑名单」漏掉新写入入口。
 *
 * 路径匹配前先归一化：与 Express 默认的非严格、大小写不敏感路由语义一致，
 * 静态段大小写不敏感比较，计划 / 草稿 id 保留原始大小写与解码结果，
 * 避免大小写、尾斜杠、重复斜杠或百分号编码变体绕过守卫。
 */
import type { RequestHandler } from 'express';

import type { Database, Tx } from '../db/driver/types.js';
import { AppError } from '../lib/errors.js';

/** 守卫依赖。 */
export interface BoundPlanGuardDeps {
  db: Database;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

interface NormalizedPath {
  /** 小写静态段（已解码、去空段与点段），用于大小写不敏感匹配路由/白名单。 */
  readonly segments: readonly string[];
  /** 与 segments 一一对应、保留原始大小写的段值，用于提取计划 / 草稿 id。 */
  readonly values: readonly string[];
}

function normalizePathname(pathname: string): NormalizedPath {
  const values: string[] = [];
  for (const rawSegment of pathname.split('/')) {
    if (rawSegment.length === 0) continue;
    const value = decodeSegment(rawSegment);
    if (value === '' || value === '.') continue;
    if (value === '..') {
      values.pop();
      continue;
    }
    values.push(value);
  }
  return { segments: values.map((value) => value.toLowerCase()), values };
}

/** 查询计划是否已绑定同步空间。 */
export async function isPlanBound(db: Database | Tx, planId: string): Promise<boolean> {
  const result = await db.query<{ bound: number }>(
    'SELECT 1 AS bound FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  return result.rows.length > 0;
}

function rejectBoundPlan(method: string, path: string, planId: string): never {
  throw new AppError(
    403,
    'PLAN_BOUND_COMMAND_ONLY',
    { plan_id: planId, method, path },
    '该计划已绑定同步空间，只允许通过同步命令层写入',
  );
}

/** 构造统一守卫中间件。 */
export function createBoundPlanGuard(deps: BoundPlanGuardDeps): RequestHandler {
  return async (req, _res, next) => {
    try {
      const method = req.method.toUpperCase();
      if (SAFE_METHODS.has(method)) {
        next();
        return;
      }
      const path = req.path;
      const { segments, values } = normalizePathname(path);

      if (method === 'POST' && segments.length === 3 && segments[0] === 'api' && segments[1] === 'plans' && segments[2] === 'from-route') {
        next();
        return;
      }

      // ── 计划级路径：/api/plans/:planId/... ─────────────────────────────
      if (segments.length >= 3 && segments[0] === 'api' && segments[1] === 'plans') {
        const planId = values[2] ?? '';
        const restSegments = segments.slice(3);
        const commandLayer = restSegments[0] === 'sync-commands';
        const temporaryDraftCreate =
          method === 'POST' && restSegments.length === 1 && restSegments[0] === 'drafts';
        const temporaryAiGeneration =
          method === 'POST' && restSegments.length === 1 && restSegments[0] === 'ai-generations';
        const memberInvitationCreate =
          method === 'POST' &&
          restSegments.length === 2 &&
          restSegments[0] === 'members' &&
          restSegments[1] === 'invitations';
        const memberMutation =
          (method === 'PATCH' || method === 'DELETE') &&
          restSegments.length === 2 &&
          restSegments[0] === 'members' &&
          restSegments[1] !== 'invitations';
        const memberAccountUnlink =
          method === 'POST' &&
          restSegments.length === 3 &&
          restSegments[0] === 'members' &&
          restSegments[2] === 'unlink';
        const memberLeave =
          method === 'POST' && restSegments.length === 1 && restSegments[0] === 'leave';
        const serverOwnedRoute = restSegments[0] === 'share-links';
        const ownershipTransfer =
          method === 'POST' && restSegments.length === 1 && restSegments[0] === 'transfer-ownership';
        const planPurge =
          method === 'POST' && restSegments.length === 1 && restSegments[0] === 'purge';
        if (
          !commandLayer &&
          !temporaryDraftCreate &&
          !temporaryAiGeneration &&
          !memberInvitationCreate &&
          !memberMutation &&
          !memberAccountUnlink &&
          !memberLeave &&
          !serverOwnedRoute &&
          !ownershipTransfer &&
          !planPurge &&
          (await isPlanBound(deps.db, planId))
        ) {
          rejectBoundPlan(method, path, planId);
        }
        next();
        return;
      }

      // ── 草稿采纳 / 应用：/api/drafts/:draftId/adopt 与 /apply（apply-preview 为只读，不在此列） ──
      if (
        method === 'POST' &&
        segments.length === 4 &&
        segments[0] === 'api' &&
        segments[1] === 'drafts' &&
        (segments[3] === 'adopt' || segments[3] === 'apply')
      ) {
        const draftId = values[2] ?? '';
        const draft = await deps.db.query<{ plan_id: string }>(
          'SELECT plan_id FROM drafts WHERE id = ?',
          [draftId],
        );
        const planId = draft.rows[0]?.plan_id;
        if (planId && (await isPlanBound(deps.db, planId))) {
          rejectBoundPlan(method, path, planId);
        }
        next();
        return;
      }

      // ── 邀请接受：/api/invitations/:token/accept ───────────────────────
      // 已绑定计划的邀请由成员服务在事务内走命令层接受，这里直接放行到业务路由。

      // 其它路径（认证、个人配置、管理、同步协议、AI 临时任务等）放行。
      next();
    } catch (error) {
      next(error);
    }
  };
}
