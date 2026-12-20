/**
 * 取材出口与通道分级路由。
 *
 * | 方法 | 路径 | 鉴权 | 说明 |
 * | --- | --- | --- | --- |
 * | GET | `/plan/:planId/ai.txt` | 登录 itinerary:read **或** `?share=<token>` | 机器可读纯文本（不在 `/api` 前缀下） |
 * | GET | `/api/plans/:planId/ai-channels` | 登录 itinerary:read | 当前用户可见的接入方式状态（MCP / HTML / 只读文本） |
 *
 * 【`ai.txt` 的鉴权顺序】Bearer 优先（已登录成员），其次 `?share=`（只读分享令牌），
 * 都没有 → `401`。分享令牌失效 / 不属于该计划 / 带密码时统一 `404` ——
 * 不区分具体原因，避免被用来探测链接是否存在。
 *
 * 【永不输出记账域】`ai.txt` 只渲染 `TripData` 的行程字段；成员姓名、账单、
 * 结算即便存在也不会出现在响应里（见 `./txt.ts`）。
 */
import { Router, type Request, type Response } from 'express';

import type { Config } from '../../config.js';
import type { Phase, TripData } from '@tripatlas/core';

import { sha256 } from '../../lib/crypto.js';
import { hasCapability } from '../../lib/capabilities.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../logger.js';
import { extractBearer, requireAuth } from '../../middleware/auth.js';
import { loadMembership, requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { restoreExpiredBanIfNeeded } from '../auth/service.js';
import type { DraftRepository } from '../drafts/repository.js';
import type { ItineraryRepository } from '../itinerary/repository.js';
import { getItinerary } from '../itinerary/service.js';
import type { PlanRepository } from '../plans/repository.js';
import type { ShareRepository } from '../share/repository.js';
import { findShareLinkByToken, findSharedItinerary, recordShareView } from '../share/service.js';
import { renderAiTxt } from './txt.js';
import { buildMcpEndpoint, getMcpConfig, getMcpAccess } from './mcpConfig.js';

/** 取材路由依赖（含成员域 / 行程域 / 分享域，全部只读）。 */
export interface AiDeps extends RbacDeps {
  /** 服务配置（MCP / 平台 AI 正式写回复用命令层实体上限与配额）。 */
  config: Config;
  /** 应用密钥（解密用户 MCP 令牌状态）。 */
  secretKey: string;
  /** 分享令牌哈希盐（必需；分享令牌只按加盐 HMAC 查询）。 */
  shareTokenSalt: string;
  /** 日志器。 */
  logger: Logger;
  /** 计划仓储。 */
  plans: PlanRepository;
  /** 分享仓储（只读令牌解析与生效版本读取）。 */
  share: ShareRepository;
  /** 行程仓储。 */
  itinerary: ItineraryRepository;
  /** 草稿仓储（最小取材端点写 / 读草稿用）。 */
  drafts: DraftRepository;
}

/** 对外 AI 接入方式状态（`GET /api/plans/:planId/ai-channels`）。 */
export interface AiChannels {
  mcp: {
    enabled: boolean;
    endpoint: string;
    token_ready: boolean;
  };
  html: boolean;
  readonly_text: boolean;
}

/** 读取当前用户可见的接入方式状态。 */
export async function buildAiChannels(
  deps: AiDeps,
  userId: string,
  origin: string,
): Promise<AiChannels> {
  const config = await getMcpConfig(deps.db);
  const access = await getMcpAccess(deps.db, deps.secretKey, userId, origin);
  return {
    mcp: {
      enabled: config.enabled,
      endpoint: buildMcpEndpoint(config.public_base_url, origin),
      token_ready: access.has_token,
    },
    html: true,
    readonly_text: true,
  };
}

/** 解析 Bearer 令牌为已登录用户 id（无效即 401，不降级）。 */
async function resolveBearerUserId(deps: AiDeps, token: string): Promise<string> {
  const session = await deps.sessions.findByTokenHash(sha256(token));
  if (!session) throw AppError.unauthorized('登录态无效');
  if (Date.parse(session.expires_at) <= Date.now()) {
    await deps.sessions.delete(session.token_hash);
    throw AppError.unauthorized('登录态已过期');
  }
  const found = await deps.users.findById(session.user_id);
  if (!found) throw AppError.unauthorized('用户不存在');
  const user = await restoreExpiredBanIfNeeded(deps, found);
  if (user.status === 'banned') {
    throw new AppError(403, 'FORBIDDEN', { reason: 'account_banned' }, '账号已被封禁');
  }
  return user.id;
}

/** 安全解析 JSON 对象。 */
function parseObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 安全解析 JSON 数组。 */
function parseArray(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 读取 query 里的字符串值（数组 / 对象一律视为缺省）。 */
function readQueryString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** `ai.txt` 读取结果（渲染所需的最小输入）。 */
interface AiTxtSource {
  data: Record<string, unknown>;
  phases: Phase[];
}

/** 已登录成员路径：itinerary:read 直读生效版本。 */
async function loadForMember(deps: AiDeps, planId: string, userId: string): Promise<AiTxtSource> {
  const loaded = await loadMembership(deps, planId, userId);
  if (!loaded) {
    throw AppError.forbidden({ capability: 'itinerary:read', plan_id: planId }, '你不是该旅行的成员，或该旅行已被删除');
  }
  if (loaded.plan.deleted_at) {
    throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');
  }
  if (!hasCapability(loaded.member.role, 'itinerary:read')) {
    throw AppError.forbidden(
      { capability: 'itinerary:read', actual_role: loaded.member.role, plan_id: planId },
      '当前角色不具备「查看行程」能力',
    );
  }

  const view = await getItinerary(deps, planId);
  if (!view.active || !view.data) throw AppError.notFound('该行程还没有可读取的版本');
  return { data: view.data as Record<string, unknown>, phases: view.phases };
}

/**
 * 分享令牌路径：只读、只给行程（不带成员姓名 / 账目）。
 *
 * 与公开分享读取共用同一套语义：遵守 frozen 快照（复用 `findSharedItinerary`），
 * 成功读取时原子消耗一次 max_views 访问额度并记录访问日志。
 */
async function loadForShareToken(
  deps: AiDeps,
  planId: string,
  token: string,
  ip: string,
  userAgent: string | null,
): Promise<AiTxtSource> {
  const row = await findShareLinkByToken(deps, token);
  const unusable =
    !row ||
    row.plan_id !== planId ||
    row.revoked === 1 ||
    Boolean(row.password_hash) ||
    (row.expires_at !== null && Date.parse(row.expires_at) <= Date.now());
  if (unusable || !row) throw AppError.notFound('分享链接不存在或已失效');
  if (row.max_views !== null && row.view_count >= row.max_views) {
    throw AppError.notFound('分享链接不存在或已失效');
  }

  const itineraryRow = await findSharedItinerary(deps, row);
  if (!itineraryRow) throw AppError.notFound('该行程还没有可读取的版本');

  const consumed = await recordShareView(deps, row.id, ip, userAgent);
  if (!consumed) throw AppError.notFound('分享链接不存在或已失效');
  return {
    data: parseObject(itineraryRow.data_json),
    phases: parseArray(itineraryRow.phases_json) as unknown as Phase[],
  };
}

/** 解析 `ai.txt` 的凭据（Bearer 优先，其次分享令牌，都没有 → 401）。 */
async function loadAiTxtSource(deps: AiDeps, req: Request, planId: string): Promise<AiTxtSource> {
  const bearer = extractBearer(req);
  if (bearer) {
    const userId = await resolveBearerUserId(deps, bearer);
    return loadForMember(deps, planId, userId);
  }

  const shareToken = readQueryString(req.query['share']);
  if (shareToken) {
    return loadForShareToken(
      deps,
      planId,
      shareToken,
      req.ip ?? 'unknown',
      req.header('user-agent') ?? null,
    );
  }

  throw AppError.unauthorized('缺少登录取材凭证或分享令牌');
}

/**
 * 创建取材路由（`/plan/:planId/ai.txt`）。
 *
 * 【挂载位置】`app.use(router)` —— 路径**不带 `/api`**，因为这是给 AI 的
 * 只读入口，而非前端 API。挂载点必须在 `serveWeb` 与 `notFound` 之前。
 *
 * @param deps 取材依赖。
 * @returns Express Router。
 */
export function createAiTxtRouter(deps: AiDeps): Router {
  const router = Router();

  router.get('/plan/:planId/ai.txt', async (req: Request, res: Response) => {
    const planId = String(req.params['planId'] ?? '');
    const source = await loadAiTxtSource(deps, req, planId);
    const text = renderAiTxt(source.data as unknown as TripData, source.phases);
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.status(200).send(text);
  });

  return router;
}

/**
 * 创建通道分级路由（`/api/plans/:planId/ai-channels`，itinerary:read）。
 *
 * @param deps 取材依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createAiChannelsRouter(deps: AiDeps, rbac: RbacDeps): Router {
  const router = Router();

  router.get(
    '/:planId/ai-channels',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const origin = `${req.protocol}://${req.get('host') ?? 'localhost'}`;
      res.status(200).json(await buildAiChannels(deps, req.user!.id, origin));
    },
  );

  return router;
}
