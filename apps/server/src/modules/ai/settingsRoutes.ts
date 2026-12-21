/**
 * AI 配置路由。
 *
 * | 方法 | 路径 | 权限 | 说明 |
 * |---|---|---|---|
 * | GET | `/api/me/ai-config` | 登录 | 个人配置（Key 只返回末四位提示） |
 * | PUT | `/api/me/ai-config` | 登录 | 保存个人配置（Key 缺省 = 保留旧 Key） |
 * | DELETE | `/api/me/ai-config` | 登录 | 删除个人配置 |
 * | POST | `/api/me/ai-config/test` | 登录 | 测试连通（可测未保存表单） |
 * | GET | `/api/admin/ai-config` | 超管 | 平台全局配置 |
 * | PUT | `/api/admin/ai-config` | 超管 | 保存平台配置（写审计） |
 * | DELETE | `/api/admin/ai-config` | 超管 | 清除平台配置（写审计） |
 * | POST | `/api/admin/ai-config/test` | 超管 | 测试平台配置（写审计） |
 * | GET/POST/DELETE | `/api/me/mcp-access`、`/api/me/mcp-token` | 登录 | 个人 MCP 状态与连接令牌管理 |
 * | GET/PUT | `/api/admin/mcp-config` | 超管 | MCP 接入总开关、公开地址与限流配置 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { AI_PROTOCOLS } from '@tripatlas/core/ai';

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
  deletePlatformConfig,
  deletePlatformConfigById,
  deleteUserConfig,
  deleteUserConfigById,
  disablePlatformConfig,
  disableUserConfig,
  enablePlatformConfig,
  enableUserConfig,
  getPlatformConfigByIdView,
  getPlatformConfigView,
  getPlatformSettingsView,
  getUserConfigView,
  listPlatformConfigs,
  listPlatformModels,
  listUserConfigs,
  listUserModels,
  savePlatformConfig,
  savePlatformSettings,
  saveUserConfig,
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
    reasoning_effort: z.enum(['provider_default', 'none', 'low', 'medium', 'high']).optional(),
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
  })
  .strict();

/** 平台配置 schema。 */
const platformAiConfigSchema = aiConfigSchema.extend({
  enabled: z.boolean(),
  daily_limit: z.number().int().min(1, '每日次数至少 1').max(100, '每日次数最多 100'),
  max_concurrency: z.number().int().min(1, '并发至少 1').max(5, '并发最多 5'),
});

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

  router.get('/me/ai-config', auth, async (req: Request, res: Response) => {
    res.status(200).json(await getUserConfigView(deps, req.user!.id));
  });

  router.put('/me/ai-config', auth, validateBody(aiConfigSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof aiConfigSchema>;
    res.status(200).json(await saveUserConfig(deps, req.user!.id, body));
  });

  router.delete('/me/ai-config', auth, async (req: Request, res: Response) => {
    await deleteUserConfig(deps, req.user!.id);
    res.status(204).end();
  });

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

  router.get('/admin/ai-config', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await getPlatformConfigView(deps));
  });

  router.put(
    '/admin/ai-config',
    auth,
    guard,
    validateBody(platformAiConfigSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof platformAiConfigSchema>;
      res.status(200).json(await savePlatformConfig(deps, actorOf(req), body));
    },
  );

  router.delete('/admin/ai-config', auth, guard, async (req: Request, res: Response) => {
    await deletePlatformConfig(deps, actorOf(req));
    res.status(204).end();
  });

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
