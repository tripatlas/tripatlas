/**
 * 已绑定计划的统一写守卫（白名单模型）。
 *
 * 只要计划在 `plan_library_bindings` 中存在绑定记录，旧路由对该计划的写入一律拒绝：
 * `403 PLAN_BOUND_COMMAND_ONLY`。仅以下写操作在白名单内：
 * - 新建计划（`POST /api/plans`，尚无 planId）；
 * - 已绑定计划上的临时草稿创建 / 临时 AI 生成（只写草稿，不落版本）；
 * - 草稿放弃 / 打回（只改草稿状态，不写计划）；
 * - 新的同步协议与命令层端点（`/api/sync/v1/*`、计划命令层）。
 *
 * 新路由默认不在白名单内：只要路径带计划 id 且计划已绑定，就会被拒绝，
 * 避免「逐路由黑名单」漏掉新写入入口。
 */
import type { RequestHandler } from 'express';

import type { Database, Tx } from '../db/driver/types.js';
import { sha256 } from '../lib/crypto.js';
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
      if (SAFE_METHODS.has(req.method)) {
        next();
        return;
      }
      const path = req.path;

      // ── 计划级路径：/api/plans/:planId/... ─────────────────────────────
      const planMatch = /^\/api\/plans\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (planMatch) {
        const planId = decodeSegment(planMatch[1] ?? '');
        const restSegments = (planMatch[2] ?? '').split('/').filter((item) => item.length > 0);
        const commandLayer = restSegments[0] === 'sync-commands' || restSegments[0] === 'commands';
        const temporaryDraftCreate =
          req.method === 'POST' && restSegments.length === 1 && restSegments[0] === 'drafts';
        const temporaryAiGeneration =
          req.method === 'POST' && restSegments.length === 1 && restSegments[0] === 'ai-generations';
        if (
          !commandLayer &&
          !temporaryDraftCreate &&
          !temporaryAiGeneration &&
          (await isPlanBound(deps.db, planId))
        ) {
          rejectBoundPlan(req.method, path, planId);
        }
        next();
        return;
      }

      // ── 草稿采纳：/api/drafts/:draftId/adopt ───────────────────────────
      const draftAdopt = /^\/api\/drafts\/([^/]+)\/adopt$/.exec(path);
      if (draftAdopt && req.method === 'POST') {
        const draftId = decodeSegment(draftAdopt[1] ?? '');
        const draft = await deps.db.query<{ plan_id: string }>(
          'SELECT plan_id FROM drafts WHERE id = ?',
          [draftId],
        );
        const planId = draft.rows[0]?.plan_id;
        if (planId && (await isPlanBound(deps.db, planId))) {
          rejectBoundPlan(req.method, path, planId);
        }
        next();
        return;
      }

      // ── 邀请接受：/api/invitations/:token/accept ───────────────────────
      const inviteAccept = /^\/api\/invitations\/([^/]+)\/accept$/.exec(path);
      if (inviteAccept && req.method === 'POST') {
        const token = decodeSegment(inviteAccept[1] ?? '');
        const invitation = await deps.db.query<{ plan_id: string }>(
          'SELECT plan_id FROM invitations WHERE token_hash = ?',
          [sha256(token)],
        );
        const planId = invitation.rows[0]?.plan_id;
        if (planId && (await isPlanBound(deps.db, planId))) {
          rejectBoundPlan(req.method, path, planId);
        }
        next();
        return;
      }

      // ── 旧同步推送：/api/sync/push（目标计划已绑定时整批拒绝写入）────────
      if (req.method === 'POST' && path === '/api/sync/push') {
        const mutations = (req.body as { mutations?: unknown } | undefined)?.mutations;
        if (Array.isArray(mutations)) {
          const checked = new Set<string>();
          for (const raw of mutations) {
            if (!raw || typeof raw !== 'object') continue;
            const mutation = raw as { plan_id?: unknown; payload?: Record<string, unknown> };
            const payload = mutation.payload ?? {};
            const planId =
              typeof mutation.plan_id === 'string' && mutation.plan_id.length > 0
                ? mutation.plan_id
                : typeof payload['plan_id'] === 'string' && payload['plan_id'].length > 0
                  ? payload['plan_id']
                  : typeof payload['id'] === 'string'
                    ? payload['id']
                    : '';
            if (!planId || checked.has(planId)) continue;
            checked.add(planId);
            if (await isPlanBound(deps.db, planId)) {
              rejectBoundPlan(req.method, path, planId);
            }
          }
        }
        next();
        return;
      }

      // 其它路径（认证、个人配置、管理、同步协议、AI 临时任务等）放行。
      next();
    } catch (error) {
      next(error);
    }
  };
}
