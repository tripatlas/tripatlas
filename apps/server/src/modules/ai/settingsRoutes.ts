/**
 * AI 配置路由。
 *
 * 个人配置：`GET/POST /api/me/ai-configs`、`PUT/DELETE /api/me/ai-configs/:id`、
 * `POST /api/me/ai-configs/:id/enable|disable`。
 * 平台配置与全局配额：`GET/POST /api/admin/ai-configs`、`GET/PUT/DELETE /api/admin/ai-configs/:id`、
 * `POST /api/admin/ai-configs/:id/enable|disable`、`GET/PUT /api/admin/ai-settings`。
 *
 * 连通测试与模型列表：`POST /api/me/ai-config/test`、`POST /api/admin/ai-config/test`、
 * `POST /api/me/ai-models`、`POST /api/admin/ai-models`。
 * 模型目录：`GET /api/ai-catalog`（已登录可读）、`POST /api/ai-catalog/refresh`、
 * `PUT /api/admin/ai-catalog/auto-refresh`（刷新与自动更新维护仅超级管理员可用）。
 * MCP：`GET/POST/DELETE /api/me/mcp-access`、`/api/me/mcp-token`、`GET/PUT /api/admin/mcp-config`。
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import {
  AI_CATALOG_REFRESH_MAX_HOURS,
  AI_CATALOG_REFRESH_MIN_HOURS,
  AI_PROTOCOLS,
  isAiReasoningEffort,
} from '@tripatlas/core/ai';

import { requireAuth } from '../../middleware/auth.js';
import { requireSuperAdmin } from '../../middleware/superAdmin.js';
import { validateBody } from '../../middleware/validate.js';
import type { RbacDeps } from '../../middleware/rbac.js';
import {
  getMcpAccess,
  getMcpConfig,
  revokeMcpToken,
  rotateMcpToken,
  saveMcpConfig,
} from './mcpConfig.js';
import {
  createPlatformConfig,
  createUserConfig,
  deletePlatformConfigById,
  deleteUserConfigById,
  disablePlatformConfig,
  disableUserConfig,
  enablePlatformConfig,
  enableUserConfig,
  getPlatformConfigByIdView,
  getPlatformSettingsView,
  listPlatformConfigs,
  listPlatformModels,
  listUserConfigs,
  listUserModels,
  savePlatformSettings,
  testPlatformConfig,
  testUserConfig,
  updatePlatformConfig,
  updateUserConfig,
  type AiConfigActor,
  type AiSettingsDeps,
} from './settingsService.js';

/** 个人 / 平台公共配置 schema（`api_key` 省略或空串 = 保留已保存 Key）。 */
const aiConfigSchema = z
  .object({
    protocol: z.enum(AI_PROTOCOLS),
    base_url: z.string().trim().min(1, 'Base URL 必填').max(500),
    model: z.string().trim().min(1, '模型名称必填').max(200),
    reasoning_effort: z
      .string()
      .trim()
      .toLowerCase()
      .refine(isAiReasoningEffort, '思考强度选项无效')
      .optional(),
    max_tokens_mode: z.enum(['auto', 'unlimited', 'custom']).optional(),
    max_tokens: z
      .number()
      .int('最大输出需为整数')
      .min(1024, '最大输出至少 1024')
      .max(65536, '最大输出最多 65536')
      .nullable()
      .optional(),
    timeout_mode: z.enum(['auto', 'unlimited', 'custom']).optional(),
    timeout_seconds: z
      .number()
      .int('超时需为整数秒')
      .min(15, '超时至少 15 秒')
      .max(600, '超时最多 600 秒')
      .nullable()
      .optional(),
    api_key: z.string().trim().max(4096).optional(),
    config_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

/** 配置项写入 schema（多组配置）。 */
const aiConfigProfileSchema = aiConfigSchema
  .omit({ config_id: true })
  .extend({ name: z.string().trim().max(60).optional() });

/** 模型列表查询 schema（不需要已选模型）。 */
const aiModelsSchema = z
  .object({
    protocol: z.enum(AI_PROTOCOLS),
    base_url: z.string().trim().min(1, 'Base URL 必填').max(500),
    api_key: z.string().trim().max(4096).optional(),
    config_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

/** 平台全局配额 schema。 */
const platformAiSettingsSchema = z
  .object({
    daily_limit: z.number().int().min(1, '每日次数至少 1').max(100, '每日次数最多 100'),
    max_concurrency: z.number().int().min(1, '并发至少 1').max(5, '并发最多 5'),
    geocode_during_generation: z.boolean(),
  })
  .strict();

/** 模型目录自动更新配置 schema。 */
const aiCatalogAutoRefreshSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: z
      .number()
      .int('自动更新间隔需为整数小时')
      .min(AI_CATALOG_REFRESH_MIN_HOURS, `自动更新间隔至少 ${AI_CATALOG_REFRESH_MIN_HOURS} 小时`)
      .max(AI_CATALOG_REFRESH_MAX_HOURS, `自动更新间隔最多 ${AI_CATALOG_REFRESH_MAX_HOURS} 小时`),
  })
  .strict();

/** MCP 平台配置 schema。 */
const mcpConfigSchema = z
  .object({
    enabled: z.boolean(),
    public_base_url: z.string().trim().max(500).nullable(),
    rate_limit_per_minute: z.number().int().min(1, '每分钟至少 1 次').max(600, '每分钟最多 600 次'),
    /** 是否开放正式写回工具；省略时按关闭处理。 */
    allow_direct_write: z.boolean().optional(),
  })
  .strict();

/** 请求来源的对外基地址（管理员未填公开地址时作为端点回退）。 */
function requestOrigin(req: Request): string {
  return `${req.protocol}://${req.get('host') ?? 'localhost'}`;
}

/** 路由依赖。 */
export interface AiSettingsRouteDeps extends AiSettingsDeps, RbacDeps {}

/** 操作者上下文。 */
function actorOf(req: Request): AiConfigActor {
  return {
    userId: req.user!.id,
    platformRole: req.user!.platform_role,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId,
  };
}

/**
 * 创建 AI 配置路由。
 *
 * @param deps 依赖。
 */
export function createAiSettingsRouter(deps: AiSettingsRouteDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, users: deps.users, sessions: deps.sessions });
  const guard = requireSuperAdmin({ db: deps.db });

  /* ── 个人配置 ─────────────────────────────────────────── */

  router.post('/me/ai-config/test', auth, validateBody(aiConfigSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof aiConfigSchema>;
    res.status(200).json(await testUserConfig(deps, req.user!.id, body));
  });

  router.post('/me/ai-models', auth, validateBody(aiModelsSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof aiModelsSchema>;
    res.status(200).json(await listUserModels(deps, req.user!.id, body));
  });

  router.get('/me/ai-configs', auth, async (req: Request, res: Response) => {
    res.status(200).json(await listUserConfigs(deps, req.user!.id));
  });

  router.post('/me/ai-configs', auth, validateBody(aiConfigProfileSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof aiConfigProfileSchema>;
    res.status(201).json(await createUserConfig(deps, req.user!.id, body));
  });

  router.put('/me/ai-configs/:id', auth, validateBody(aiConfigProfileSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof aiConfigProfileSchema>;
    res.status(200).json(await updateUserConfig(deps, req.user!.id, req.params.id!, body));
  });

  router.delete('/me/ai-configs/:id', auth, async (req: Request, res: Response) => {
    await deleteUserConfigById(deps, req.user!.id, req.params.id!);
    res.status(204).end();
  });

  router.post('/me/ai-configs/:id/enable', auth, async (req: Request, res: Response) => {
    res.status(200).json(await enableUserConfig(deps, req.user!.id, req.params.id!));
  });

  router.post('/me/ai-configs/:id/disable', auth, async (req: Request, res: Response) => {
    res.status(200).json(await disableUserConfig(deps, req.user!.id, req.params.id!));
  });

  /* ── 平台全局配置 ─────────────────────────────────────── */

  router.post(
    '/admin/ai-config/test',
    auth,
    guard,
    validateBody(aiConfigSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof aiConfigSchema>;
      res.status(200).json(await testPlatformConfig(deps, actorOf(req), body));
    },
  );

  router.post(
    '/admin/ai-models',
    auth,
    guard,
    validateBody(aiModelsSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof aiModelsSchema>;
      res.status(200).json(await listPlatformModels(deps, body));
    },
  );

  router.get('/admin/ai-configs', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await listPlatformConfigs(deps));
  });

  router.post(
    '/admin/ai-configs',
    auth,
    guard,
    validateBody(aiConfigProfileSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof aiConfigProfileSchema>;
      res.status(201).json(await createPlatformConfig(deps, actorOf(req), body));
    },
  );

  router.get('/admin/ai-configs/:id', auth, guard, async (req: Request, res: Response) => {
    res.status(200).json(await getPlatformConfigByIdView(deps, req.params.id!));
  });

  router.put(
    '/admin/ai-configs/:id',
    auth,
    guard,
    validateBody(aiConfigProfileSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof aiConfigProfileSchema>;
      res.status(200).json(await updatePlatformConfig(deps, actorOf(req), req.params.id!, body));
    },
  );

  router.delete('/admin/ai-configs/:id', auth, guard, async (req: Request, res: Response) => {
    await deletePlatformConfigById(deps, actorOf(req), req.params.id!);
    res.status(204).end();
  });

  router.post('/admin/ai-configs/:id/enable', auth, guard, async (req: Request, res: Response) => {
    res.status(200).json(await enablePlatformConfig(deps, actorOf(req), req.params.id!));
  });

  router.post('/admin/ai-configs/:id/disable', auth, guard, async (req: Request, res: Response) => {
    res.status(200).json(await disablePlatformConfig(deps, actorOf(req), req.params.id!));
  });

  router.get('/admin/ai-settings', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await getPlatformSettingsView(deps));
  });

  router.put(
    '/admin/ai-settings',
    auth,
    guard,
    validateBody(platformAiSettingsSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof platformAiSettingsSchema>;
      res.status(200).json(await savePlatformSettings(deps, actorOf(req), body));
    },
  );

  /* ── 模型目录维护 ─────────────────────────────────────── */

  router.get('/ai-catalog', auth, async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json(deps.catalog.getView());
  });

  router.post('/ai-catalog/refresh', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await deps.catalog.refresh());
  });

  router.put(
    '/admin/ai-catalog/auto-refresh',
    auth,
    guard,
    validateBody(aiCatalogAutoRefreshSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof aiCatalogAutoRefreshSchema>;
      res.status(200).json(await deps.catalog.updateAutoRefresh(body));
    },
  );

  /* ── MCP 接入配置与个人连接令牌 ───────────────────────── */

  router.get('/me/mcp-access', auth, async (req: Request, res: Response) => {
    res.status(200).json(
      await getMcpAccess(deps.db, deps.secretKey, req.user!.id, requestOrigin(req)),
    );
  });

  router.post('/me/mcp-token', auth, async (req: Request, res: Response) => {
    res.status(201).json(
      await rotateMcpToken(deps.db, deps.secretKey, req.user!.id, requestOrigin(req)),
    );
  });

  router.delete('/me/mcp-token', auth, async (req: Request, res: Response) => {
    res.status(200).json(
      await revokeMcpToken(deps.db, deps.secretKey, req.user!.id, requestOrigin(req)),
    );
  });

  router.get('/admin/mcp-config', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await getMcpConfig(deps.db));
  });

  router.put(
    '/admin/mcp-config',
    auth,
    guard,
    validateBody(mcpConfigSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof mcpConfigSchema>;
      res.status(200).json(await saveMcpConfig(deps.db, actorOf(req), body));
    },
  );

  return router;
}
