/**
 * 草稿域路由（草稿与提案）。
 *
 * | 方法 | 路径 | 权限 | 说明 |
 * |---|---|---|---|
 * | POST | `/api/plans/:planId/drafts` | itinerary:write | 创建草稿（幂等键 `client_mutation_id`） |
 * | GET | `/api/plans/:planId/drafts` | itinerary:write | 列出草稿（默认 `pending`，`?status=` 可指定） |
 * | GET | `/api/drafts/:draftId` | itinerary:write | 草稿详情（含 `payload` / `diff` / `conflict` / `conflict_diff`） |
 * | PATCH | `/api/drafts/:draftId` | itinerary:write | 保存草稿工作台修改（仅 pending 且未过期） |
 * | POST | `/api/drafts/:draftId/apply-preview` | itinerary:read | 预览三方合并结果与冲突，不写数据 |
 * | POST | `/api/drafts/:draftId/apply` | itinerary:write | 应用草稿（合并 / 自动存档 / 新当前快照） |
 * | POST | `/api/drafts/:draftId/adopt` | itinerary:write | 整份采纳 → 落一个新版本 |
 * | POST | `/api/drafts/:draftId/reject` | itinerary:write | 打回（草稿保留，可再采纳） |
 * | POST | `/api/drafts/:draftId/geocode` | itinerary:write | 补全 / 清除单个地点坐标，或重新解析缺失坐标 |
 *
 * 【为什么挂在 `/api` 而不拆成两个 router】`/api/drafts/:id` 系列没有 `:planId`，
 * 而 `requireCapability` 的判定输入是 `req.params.planId` —— 因此这里先按草稿反查
 * `plan_id`，再用**同一套** `loadMembership` + 能力矩阵判定（见 `requireDraftCapability`）。
 * 判定口径与 `requireCapability` 逐字对齐，避免「同一能力两套判法」。
 *
 * 【仅作者本人可见】草稿归属「计划 × 作者账号」：列表只返回当前账号自己的草稿，
 * 详情与写操作对非作者的草稿一律按不存在（404）处理，不向其他协作者泄露草稿是否存在。
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import { hasCapability, CAPABILITY_LABELS, type Capability } from '../../lib/capabilities.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { loadMembership, requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import type { DraftActor, DraftServiceDeps } from './service.js';
import {
  DRAFT_SOURCE_CHANNELS,
  DRAFT_STATUSES,
  adoptDraft,
  applyDraft,
  createDraft,
  discardDraft,
  getDraft,
  listDrafts,
  previewDraftApply,
  rejectDraft,
  updateDraftGeometry,
  updateDraftTrip,
} from './service.js';

/** 草稿提示项 schema。 */
const issueSchema = z
  .object({
    severity: z.enum(['blocking', 'warn']),
    code: z.string().trim().min(1).max(64),
    path: z.string().trim().min(1).max(200),
    message: z.string().trim().min(1).max(500),
  })
  .strict();

/** 创建草稿 schema（`POST /api/plans/:planId/drafts`）。 */
const createDraftSchema = z
  .object({
    /** 行程作者态（与 `itinerary_versions.data_json` 同构）。 */
    trip: z.record(z.string(), z.unknown()),
    source_channel: z.enum(DRAFT_SOURCE_CHANNELS),
    /** 基准版本 ID；省略或 null 时默认当前生效版本（无版本时为首版草稿）。 */
    base_version_id: z.string().trim().min(1).max(128).nullable().optional(),
    /** 导入 / 接入侧的提示项。 */
    issues: z.array(issueSchema).max(100).optional(),
    /** AI 修改说明（评审页展示）。 */
    ai_reply: z.string().trim().max(2000).optional(),
    /** 幂等键（重复提交返回首次结果）。 */
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
    /** 是否把模型坐标作为可用坐标保留并标记 source:'ai'。 */
    model_coords: z.boolean().optional(),
    /** 是否暂不调用地理编码服务（保留模型坐标并等待按需解析）。 */
    defer_geocoding: z.boolean().optional(),
  })
  .strict();

/** 保存草稿行程修改 schema（`PATCH /api/drafts/:draftId`）。 */
const updateDraftSchema = z
  .object({
    /** 行程作者态（唯一真源）。 */
    trip: z.record(z.string(), z.unknown()),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

/** 应用预览 / 应用选项 schema（`POST /api/drafts/:draftId/apply[-preview]`）。 */
const applyDraftSchema = z
  .object({
    overwrite: z.boolean().optional(),
    resolutions: z.record(z.string(), z.enum(['draft', 'current'])).optional(),
  })
  .strict();

/** 打回 schema（`POST /api/drafts/:draftId/reject`）。 */
const rejectDraftSchema = z
  .object({
    /** 给 AI 的一句回话（可空）。 */
    reply: z.string().trim().max(500).optional(),
  })
  .strict();

/** 草稿坐标补全 / 重新解析 schema（`POST /api/drafts/:draftId/geocode`）。 */
const draftGeometrySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('resolve') }).strict(),
  z.object({ action: z.literal('resolve_approximate') }).strict(),
  z
    .object({
      action: z.literal('resolve_place'),
      place_key: z.string().trim().min(1).max(64),
    })
    .strict(),
  z
    .object({
      action: z.literal('set_coords'),
      place_key: z.string().trim().min(1).max(64),
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .strict(),
  z
    .object({
      action: z.literal('clear_coords'),
      place_key: z.string().trim().min(1).max(64),
    })
    .strict(),
]);

/** 列表可用的状态过滤值。 */
const LIST_STATUS_FILTERS = [...DRAFT_STATUSES, 'expired', 'all'] as const;

/** 列表状态过滤字面量联合。 */
type ListStatusFilter = (typeof LIST_STATUS_FILTERS)[number];

/** 从请求里取出审计所需的操作者信息（与 `members` 域同形）。 */
function actorOf(req: Request): DraftActor {
  return {
    userId: req.user!.id,
    platformRole: req.user!.platform_role,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId,
  };
}

/**
 * 要求请求者对**草稿所属计划**具备指定能力。
 *
 * 【与 `requireCapability` 的关系】判定逻辑逐字对齐，唯一差别是 `planId` 的来源：
 * 这里从草稿行反查（`/api/drafts/:draftId` 的路径里没有计划）。
 *
 * @param deps 草稿服务依赖（含草稿仓储）。
 * @param rbac RBAC 依赖。
 * @param capability 能力码。
 */
function requireDraftCapability(deps: DraftServiceDeps, rbac: RbacDeps, capability: Capability): RequestHandler {
  return async (req, _res, next) => {
    try {
      const userId = req.user?.id;
      if (!userId) throw AppError.unauthorized();

      const draft = await deps.drafts.findById(String(req.params['draftId'] ?? ''));
      if (!draft) throw AppError.notFound('草稿不存在');
      if (draft.created_by !== userId) throw AppError.notFound('草稿不存在');

      const loaded = await loadMembership(rbac, draft.plan_id, userId);
      if (!loaded) {
        throw AppError.forbidden(
          { capability, required_role: 'plan_member', plan_id: draft.plan_id },
          '你不是该旅行的成员，或该旅行已被删除',
        );
      }
      if (loaded.plan.deleted_at) {
        throw new AppError(410, 'PLAN_DELETED', { plan_id: draft.plan_id }, '该旅行在回收站中');
      }
      const role = loaded.member.role;
      if (!hasCapability(role, capability)) {
        throw AppError.forbidden(
          {
            capability,
            capability_label: CAPABILITY_LABELS[capability],
            required_role: 'owner|admin|participant',
            actual_role: role,
            plan_id: draft.plan_id,
          },
          `当前角色（${role}）不具备「${CAPABILITY_LABELS[capability]}」能力`,
        );
      }
      req.planRole = role;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * 解析列表的状态过滤查询参数。
 *
 * @param raw 原查询值。
 * @returns 过滤值（缺省 `pending`）。
 */
function parseStatusFilter(raw: unknown): ListStatusFilter {
  if (raw === undefined || raw === null || raw === '') return 'pending';
  const value = String(raw);
  if (!(LIST_STATUS_FILTERS as readonly string[]).includes(value)) {
    throw AppError.validation({ status: `可选值：${LIST_STATUS_FILTERS.join(' / ')}` }, '状态过滤值不合法');
  }
  return value as ListStatusFilter;
}

/**
 * 创建草稿域路由。
 *
 * @param deps 草稿服务依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createDraftsRouter(deps: DraftServiceDeps, rbac: RbacDeps): Router {
  const router = Router();

  // POST 创建草稿（itinerary:write）—— **不落版本**，只写 `drafts`
  router.post(
    '/plans/:planId/drafts',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    validateBody(createDraftSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof createDraftSchema>;
      const created = await createDraft(deps, String(req.params['planId']), actorOf(req), body);
      res.status(201).json(created);
    },
  );

  // GET 列出草稿（itinerary:write）
  router.get(
    '/plans/:planId/drafts',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    async (req: Request, res: Response) => {
      const filter = parseStatusFilter(req.query['status']);
      const items = await listDrafts(deps, String(req.params['planId']), actorOf(req).userId, filter);
      res.status(200).json(items);
    },
  );

  // GET 草稿详情（itinerary:write）—— 过期草稿照常 200，`expired: true`
  router.get(
    '/drafts/:draftId',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    async (req: Request, res: Response) => {
      const draft = await getDraft(deps, String(req.params['draftId']), actorOf(req).userId);
      res.status(200).json(draft);
    },
  );

  // PATCH 保存草稿修改（itinerary:write，仅 pending 且未过期；不落版本）
  router.patch(
    '/drafts/:draftId',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    validateBody(updateDraftSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof updateDraftSchema>;
      const draft = await updateDraftTrip(deps, String(req.params['draftId']), actorOf(req), body);
      res.status(200).json(draft);
    },
  );

  // POST 应用预览（itinerary:read，只读：三方合并结果与冲突）
  router.post(
    '/drafts/:draftId/apply-preview',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:read'),
    validateBody(applyDraftSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof applyDraftSchema>;
      const preview = await previewDraftApply(deps, String(req.params['draftId']), actorOf(req).userId, body);
      res.status(200).json(preview);
    },
  );

  // POST 应用草稿（itinerary:write，自动存档当前内容 + 新当前快照 + 草稿标记已采纳）
  router.post(
    '/drafts/:draftId/apply',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    validateBody(applyDraftSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof applyDraftSchema>;
      const applied = await applyDraft(deps, String(req.params['draftId']), actorOf(req), body);
      res.status(200).json(applied);
    },
  );

  // POST 采纳（itinerary:write，整份采纳 → 落新版本）
  router.post(
    '/drafts/:draftId/adopt',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    async (req: Request, res: Response) => {
      const adopted = await adoptDraft(deps, String(req.params['draftId']), actorOf(req));
      res.status(201).json(adopted);
    },
  );

  // DELETE 放弃（itinerary:write，仅 pending 草稿；不落版本，不再出现在列表）
  router.delete(
    '/drafts/:draftId',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    async (req: Request, res: Response) => {
      const draft = await discardDraft(deps, String(req.params['draftId']), actorOf(req));
      res.status(200).json(draft);
    },
  );

  // POST 重新解析坐标（itinerary:write，仅 pending 草稿，不落版本）
  router.post(
    '/drafts/:draftId/geocode',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    validateBody(draftGeometrySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof draftGeometrySchema>;
      const draft = await updateDraftGeometry(deps, String(req.params['draftId']), actorOf(req), body);
      res.status(200).json(draft);
    },
  );

  // POST 打回（itinerary:write，草稿保留）
  router.post(
    '/drafts/:draftId/reject',
    requireAuth(rbac),
    requireDraftCapability(deps, rbac, 'itinerary:write'),
    validateBody(rejectDraftSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof rejectDraftSchema>;
      const draft = await rejectDraft(deps, String(req.params['draftId']), actorOf(req), body.reply ?? null);
      res.status(200).json(draft);
    },
  );

  return router;
}
