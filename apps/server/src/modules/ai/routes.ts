/**
 * 外部 AI 接入状态路由。
 *
 * | 方法 | 路径 | 鉴权 | 说明 |
 * | --- | --- | --- | --- |
 * | GET | `/api/plans/:planId/ai-channels` | 登录 itinerary:read | 当前用户可见的接入方式状态（MCP） |
 */
import { Router } from 'express';
import type { PlaceGeocoderPort } from '@tripatlas/core';

import type { Config } from '../../config.js';
import type { Logger } from '../../logger.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import type { DraftRepository } from '../drafts/repository.js';
import type { ItineraryRepository } from '../itinerary/repository.js';
import type { PlanRepository } from '../plans/repository.js';
import type { ShareRepository } from '../share/repository.js';
import { buildMcpEndpoint, getMcpConfig, getMcpAccess } from './mcpConfig.js';

/** 外部 AI 路由依赖（含成员域 / 行程域 / 分享域，全部只读）。 */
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
  /** 可选地理编码器（AI 写草稿/版本前解析坐标）。 */
  placeGeocoder?: PlaceGeocoderPort | null;
  geocodingMinConfidence?: number;
}

/** 对外 AI 接入方式状态（`GET /api/plans/:planId/ai-channels`）。 */
export interface AiChannels {
  mcp: {
    enabled: boolean;
    endpoint: string;
    token_ready: boolean;
  };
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
  };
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
    async (req, res) => {
      const origin = `${req.protocol}://${req.get('host') ?? 'localhost'}`;
      res.status(200).json(await buildAiChannels(deps, req.user!.id, origin));
    },
  );

  return router;
}
