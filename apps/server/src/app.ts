/**
 * 应用装配。
 *
 * 中间件链：`requestId → requestLogger → httpsGuard(生产) → cors → json body limit(2MB) → 路由 → notFound → errorHandler`。
 *
 * 路由分区：
 * | 前缀 | 鉴权 | 说明 |
 * |---|---|---|
 * | `/api/auth/*`、`/api/me` | 部分公开 | 认证域 |
 * | `/api/plans/*` | 登录 + 计划成员 | 计划 / 行程 / 记账 / 成员 / 分享链接 |
 * | `/api/public/*` | **匿名** | 分享公开读取（独立 router、独立限流、只注册 GET） |
 * | `/api/sync/v1/*`、`/api/sync/v1/shared/*` | 设备凭证 / 登录 | 账号计划库同步协议与共享计划离线同步 |
 * | `/api/receipts/*` | 登录 | 票据 |
 * | `/api/admin/*` | 登录 + 超级管理员 | 平台治理 |
 * | `/api/auth/registration-policy`、`/api/auth/register/email-code`、`/api/auth/invite-links/:token`、`/api/auth/password-reset/*` | 公开（发码限流） | 注册策略 / 邮箱验证码 / 邀请链接校验 / 忘记密码 |
 * | `/api/admin/registration-policy`、`/api/admin/mail-config*`、`/api/admin/invite-links*` | 超管 | 注册策略、SMTP 配置与注册邀请链接管理 |
 * | `/api/plans/:planId/ai-channels` | 登录 + 计划成员 | 外部 AI 接入状态（MCP） |
 * | `/api/me/ai-configs*`、`/api/admin/ai-configs*`、`/api/admin/ai-settings`、`/api/me/ai-config/test`、`/api/admin/ai-config/test` | 登录 / 超管 | 个人与平台 AI 多组配置、全局配额与连通测试 |
 * | `/api/plans/:planId/ai-options`、`/api/plans/:planId/ai-generations`、`/api/ai-generations/:id*` | 登录 + 计划能力 / 发起人 | 平台内 AI 生成任务 |
 * | `/api/mcp` | Bearer 令牌 | 最小取材端点（第一档，JSON-RPC） |
 * | `/healthz`、`/readyz`、`/api/health` | 公开 | 健康检查 |
 */
import express, { type Express } from 'express';
import type { PlaceGeocoderPort } from '@tripatlas/core';

import { createServerPlaceGeocoder } from './modules/geo/geocoder.js';
import { createDbGeocodeCacheStore } from './modules/geo/geocodeCacheStore.js';
import type { Config } from './config.js';
import type { Database } from './db/driver/types.js';
import { getMigrationStatus, MIGRATIONS_DIR } from './db/migrate.js';
import { createCors } from './middleware/cors.js';
import { createBoundPlanGuard } from './middleware/boundPlanGuard.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { createHttpsGuard } from './middleware/httpsGuard.js';
import { requestId } from './middleware/requestId.js';
import { requestLogger } from './middleware/requestLogger.js';
import { createSecurityHeaders } from './middleware/securityHeaders.js';
import { createAppLinksRouter } from './modules/appLinks/routes.js';
import { serveWeb } from './middleware/serveWeb.js';
import { installAsyncHandlerSupport } from './lib/asyncRouter.js';
import { TtlCache } from './lib/cache.js';
import { AppError } from './lib/errors.js';
import { loadOrCreateShareTokenSalt } from './lib/shareTokens.js';
import type { Logger } from './logger.js';
import { createAdminRouter } from './modules/admin/routes.js';
import { createAccessRouter } from './modules/access/routes.js';
import type { MailTransport } from './modules/access/mailer.js';
import { AdminRepository } from './modules/admin/repository.js';
import { createAiCatalogService, type AiCatalogService } from './modules/ai/catalogService.js';
import { createAiChannelsRouter } from './modules/ai/routes.js';
import { createMcpRouter } from './modules/ai/mcp.js';
import { createAiGenerationRouter } from './modules/ai/generationRoutes.js';
import { AiGenerationRunner, type AiGenerationDeps } from './modules/ai/generationService.js';
import { createAiProviderClient, type AiProviderClient } from './modules/ai/providers.js';
import { AiRepository } from './modules/ai/repository.js';
import { createAiSettingsRouter } from './modules/ai/settingsRoutes.js';
import { createAuthRouter } from './modules/auth/routes.js';
import { createHandoffRouter } from './modules/auth/handoff.js';
import { SessionRepository, UserRepository } from './modules/auth/repository.js';
import { createCapabilitiesRouter } from './modules/capabilities/routes.js';
import { DeviceCredentialRepository } from './modules/deviceCredentials/repository.js';
import { createDeviceCredentialsRouter } from './modules/deviceCredentials/routes.js';
import { createDraftsRouter } from './modules/drafts/routes.js';
import { DraftRepository } from './modules/drafts/repository.js';
import { createExpensesRouter } from './modules/expenses/routes.js';
import { ExpenseRepository } from './modules/expenses/repository.js';
import { createItineraryRouter } from './modules/itinerary/routes.js';
import { ItineraryRepository } from './modules/itinerary/repository.js';
import { createInvitationsRouter, createMembersRouter } from './modules/members/routes.js';
import { InvitationRepository, MemberRepository } from './modules/members/repository.js';
import { createPlansRouter } from './modules/plans/routes.js';
import { PlanRepository } from './modules/plans/repository.js';
import { createShareLinksRouter } from './modules/plans/shareLinks.js';
import { createReceiptsRouter } from './modules/receipts/routes.js';
import { ReceiptRepository } from './modules/receipts/repository.js';
import { createPublicShareRouter } from './modules/share/routes.js';
import { createSharePageRouter } from './modules/share/prerender.js';
import { ShareRepository } from './modules/share/repository.js';
import { createSyncCommandRouter } from './modules/syncLibrary/commandRoutes.js';
import { createSharedSyncRouter } from './modules/syncLibrary/sharedSync.js';
import { SERVER_VERSION } from './version.js';
import { createSyncV1Router } from './modules/syncLibrary/syncApi.js';

/**
 * 服务端版本号（写进 `/api/health` 与 MCP 自报信息）。
 * 由构建期从根 `package.json` 注入，不再单独维护常量。
 */
export { SERVER_VERSION };

/** 应用上下文 —— 全部依赖的聚合。 */
export interface AppContext {
  /** 数据库句柄。 */
  db: Database;
  /** 配置。 */
  config: Config;
  /** 日志器。 */
  logger: Logger;
  /** 用户仓储。 */
  users: UserRepository;
  /** 会话仓储。 */
  sessions: SessionRepository;
  /** 计划仓储。 */
  plans: PlanRepository;
  /** 成员仓储。 */
  members: MemberRepository;
  /** 邀请仓储。 */
  invitations: InvitationRepository;
  /** 行程仓储。 */
  itinerary: ItineraryRepository;
  /** 草稿仓储。 */
  drafts: DraftRepository;
  /** 账单仓储。 */
  expenses: ExpenseRepository;
  /** 分享仓储。 */
  share: ShareRepository;
  /** 票据仓储。 */
  receipts: ReceiptRepository;
  /** 平台治理仓储。 */
  admin: AdminRepository;
  /** AI 配置与生成任务仓储。 */
  ai: AiRepository;
  /** 供应商客户端（缺省为真实 HTTPS 适配器；测试可注入确定性替身）。 */
  aiProviders?: AiProviderClient;
  /** 地理编码器（缺省按服务端配置装配；测试可注入替身或 null 离线降级）。 */
  placeGeocoder?: PlaceGeocoderPort | null;
  /** 单实例锁句柄（由入口进程注入；锁丢失后拒绝写入并报告未就绪）。 */
  instanceLock?: { isHeld(): boolean };
  /** AI 模型目录服务（缺省按配置创建；测试可注入替身）。 */
  aiCatalog?: AiCatalogService;
  /** 邮件传输（测试可注入替身；缺省使用真实 SMTP 客户端）。 */
  mailTransport?: MailTransport;
}

/**
 * 按上下文创建 Express 应用。
 *
 * @param context 应用上下文。
 * @returns Express 应用实例。
 */
export function createApp(context: AppContext): Express {
  const { db, config, logger } = context;
  const placeGeocoder =
    context.placeGeocoder === undefined
      ? createServerPlaceGeocoder(config, { cacheStore: createDbGeocodeCacheStore(db) })
      : context.placeGeocoder;
  const geometryDeps = {
    placeGeocoder,
    geocodingMinConfidence: config.geocodingMinConfidence,
  };

  // 【必须最先执行】Express 4 不捕获 async handler 的 rejection —— 打补丁后
  // 路由里的任何异常都会进入统一错误处理，而不是把请求挂到超时。
  installAsyncHandlerSupport();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ? config.trustedProxyCount : false);

  app.use(requestId());
  // 安全响应头放在最前（含 HTTPS 守卫拒绝与 404/错误响应都会带上）；HSTS 仅在 req.secure 为真时下发。
  app.use(createSecurityHeaders());
  app.use(requestLogger(logger));
  // 【顺序是契约】HTTPS 守卫必须早于 CORS：生产环境明文请求（含 OPTIONS 预检）
  // 在进入 CORS 应答前就被拒绝，不能借预检绕过 HTTPS 要求。
  app.use(createHttpsGuard(config));
  app.use(createCors(config.corsOrigins));

  // 单实例锁丢失后立即拒绝所有写入请求（读写分离降级：GET 仍可用于排障与读取）。
  app.use((req, _res, next) => {
    const lock = context.instanceLock;
    if (lock && !lock.isHeld() && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      next(new AppError(503, 'INSTANCE_LOCK_LOST', {}, '实例锁已丢失，服务已暂停写入，请重启服务端'));
      return;
    }
    next();
  });

  // 共享计划离线同步：按计划路径读写所有者账号库，必须在 v1 前缀之前挂载。
  const syncApiDeps = {
    db,
    config,
    logger,
    users: context.users,
    sessions: context.sessions,
    credentials: new DeviceCredentialRepository(db),
  };
  app.use('/api/sync/v1/shared', createSharedSyncRouter(syncApiDeps));

  // 同步域：账号计划库同步协议 v1（设备凭证鉴权，独立 JSON 限制与限流）。
  // 必须挂在通用 JSON 解析之前，避免全局 2MB 限制约束同步批次。
  app.use('/api/sync/v1', createSyncV1Router(syncApiDeps));

  app.use(express.json({ limit: config.jsonBodyLimit }));
  app.use(express.urlencoded({ extended: true, limit: config.jsonBodyLimit }));

  // 已绑定计划的统一写守卫（白名单）：未接入命令层的写路由对已绑定计划返回 PLAN_BOUND_COMMAND_ONLY。
  app.use(createBoundPlanGuard({ db }));

  // ── 健康检查（健康检查端点约定）────────────────────────────────────────
  // /healthz：存活，**不查依赖**，不含敏感信息。
  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // /readyz：DB 连通 **且** 迁移已完成；否则 503 + 原因（同样不含敏感信息）。
  app.get('/readyz', async (_req, res) => {
    try {
      if (context.instanceLock && !context.instanceLock.isHeld()) {
        res.status(503).json({ status: 'not_ready', reason: 'instance_lock_lost' });
        return;
      }
      const alive = await db.ping();
      if (!alive) {
        res.status(503).json({ status: 'not_ready', reason: 'db_unavailable' });
        return;
      }
      const status = await getMigrationStatus(db, MIGRATIONS_DIR);
      if (!status.ready) {
        res.status(503).json({ status: 'not_ready', reason: 'migrations_pending' });
        return;
      }
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready', reason: 'db_unavailable' });
    }
  });

  // /api/health：运维探针（返回版本与驱动名，不含任何敏感信息）。
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      ok: true,
      version: SERVER_VERSION,
      db: { driver: db.driver },
      time: new Date().toISOString(),
    });
  });

  // ── 依赖包 ──────────────────────────────────────────────────
  const authDeps = {
    db,
    users: context.users,
    sessions: context.sessions,
    loginMaxFailures: config.authLoginMaxFailures,
    loginLockMs: config.authLoginLockMs,
    loginFailureWindowMs: config.authLoginFailureWindowMs,
    secretKey: config.secretKey,
  };
  const rbacDeps = { db, users: context.users, sessions: context.sessions, members: context.members };
  const shareCache = new TtlCache(60_000);
  const shareViewCache = new TtlCache(60_000);
  const shareTokenSalt = loadOrCreateShareTokenSalt(config.dataDir);

  // 分享公开读取（匿名，独立 router，独立限流，**只注册 GET**）
  app.use(
    '/api/public',
    createPublicShareRouter(
      {
        db,
        share: context.share,
        logger,
        cache: shareCache,
        viewCache: shareViewCache,
        tokenSecret: config.secretKey,
        shareTokenSalt,
        get maxPasswordErrors() {
          return config.sharePasswordMaxErrors;
        },
        get passwordLockMs() {
          return config.sharePasswordLockMs;
        },
      },
      {
        windowMs: config.shareRateWindowSec * 1000,
        max: config.shareRateMax,
        secureCookies: () => config.isProduction,
      },
    ),
  );

  const deviceCredentials = new DeviceCredentialRepository(db);
  // 认证域
  app.use(
    '/api',
    createAuthRouter({
      ...authDeps,
      plans: context.plans,
      members: context.members,
      logger,
      credentials: deviceCredentials,
      accountDeletionCoolingOffDays: config.accountDeletionCoolingOffDays,
    }),
  );

  // Web 登录态 → Android 客户端的一次性登录移交码
  app.use(
    '/api',
    createHandoffRouter({
      db,
      users: context.users,
      logger,
      maxDevicesPerAccount: config.syncMaxDevicesPerAccount,
      dataDir: config.dataDir,
      auth: authDeps,
      credentials: deviceCredentials,
    }),
  );

  // 设备凭证（由 Web 登录态换取与管理；同步协议端点只接受设备凭证）
  app.use(
    '/api',
    createDeviceCredentialsRouter({
      db,
      credentials: deviceCredentials,
      maxDevicesPerAccount: config.syncMaxDevicesPerAccount,
      logger,
      auth: authDeps,
    }),
  );

  // 服务端能力清单（账号会话或设备凭证；未绑定的本地空间不调用）
  app.use(
    '/api',
    createCapabilitiesRouter({
      auth: authDeps,
      users: context.users,
      credentials: deviceCredentials,
      members: context.members,
    }),
  );

  // 成员域
  const memberDeps = {
    db,
    members: context.members,
    memberRepo: context.members,
    invitations: context.invitations,
    plans: context.plans,
    expenses: context.expenses,
    logger,
  };
  // 【为什么统一挂在 `/api/plans` 而不是 `app.use('/api/plans/:planId', router)`】
  // Express 在**路由层匹配成功**时会把 `req.params` 重置为该路由的参数，
  // 于是 `app.use('/api/plans/:planId', router)` 里的 `:planId` 会丢失（变成空串）。
  // 因此所有计划级路由都挂在 `/api/plans` 下，并把 `:planId` 写进**路由路径**。
  app.use('/api/plans', createMembersRouter(memberDeps, rbacDeps));
  app.use('/api/invitations', createInvitationsRouter(memberDeps, rbacDeps));

  // 已绑定计划的同步命令层（Web 写入路径；由 boundPlanGuard 白名单放行）
  app.use(
    '/api/plans',
    createSyncCommandRouter({
      db,
      config: context.config,
      logger,
      members: context.members,
      rbac: rbacDeps,
    }),
  );

  // 分享链接管理
  app.use(
    '/api/plans',
    createShareLinksRouter(
      {
        db,
        share: context.share,
        logger,
        cache: shareCache,
        viewCache: shareViewCache,
        tokenSecret: config.secretKey,
        shareTokenSalt,
        get maxPasswordErrors() {
          return config.sharePasswordMaxErrors;
        },
        get passwordLockMs() {
          return config.sharePasswordLockMs;
        },
        get defaultDays() {
          return config.shareDefaultDays;
        },
        members: context.members,
      },
      rbacDeps,
    ),
  );

  // 行程域
  app.use(
    '/api/plans',
    createItineraryRouter(
      { db, itinerary: context.itinerary, plans: context.plans, logger, ...geometryDeps },
      rbacDeps,
    ),
  );

  // 草稿域—— 挂在 `/api`：既有 `/api/plans/:planId/drafts`，
  // 也有不含计划的 `/api/drafts/:draftId`（成员判定由草稿反查 plan_id 后完成）。
  app.use(
    '/api',
    createDraftsRouter(
      {
        db,
        itinerary: context.itinerary,
        plans: context.plans,
        logger,
        drafts: context.drafts,
        members: context.members,
        ...geometryDeps,
      },
      rbacDeps,
    ),
  );

  // 记账域
  app.use(
    '/api/plans',
    createExpensesRouter({ db, expenses: context.expenses, members: context.members, logger }, rbacDeps),
  );

  // 计划域（ +）
  app.use(
    '/api/plans',
    createPlansRouter(
      {
        db,
        plans: context.plans,
        members: context.members,
        users: context.users,
        itinerary: context.itinerary,
        expenses: context.expenses,
        logger,
        config,
      },
      rbacDeps,
    ),
  );

  // 票据域
  app.use(
    '/api',
    createReceiptsRouter(
      {
        db,
        receipts: context.receipts,
        members: context.members,
        memberRepo: context.members,
        dataDir: config.dataDir,
        maxReceiptsPerExpense: config.maxReceiptsPerExpense,
        logger,
      },
      rbacDeps,
    ),
  );

  // 平台治理
  app.use(
    '/api/admin',
    createAdminRouter({
      db,
      admin: context.admin,
      users: context.users,
      sessions: context.sessions,
      logger,
      config,
    }),
  );

  // 注册策略 / 邮箱验证码 / 邀请注册链接 / 邮件服务配置
  app.use(
    '/api',
    createAccessRouter({
      db,
      secretKey: config.secretKey,
      users: context.users,
      sessions: context.sessions,
      logger,
      ...(context.mailTransport ? { mailTransport: context.mailTransport } : {}),
    }),
  );

  // ── 平台内 AI：配置、连通测试、生成任务 ─────────────────────────────────
  // 生成任务执行器与请求共用同一个供应商客户端；启动时把上次中断的任务标记失败，
  // 排队任务继续执行。`createAiSettingsRouter` 同时承载 `/api/me/*` 与 `/api/admin/*` 的 AI、MCP 配置。
  const aiProvider = context.aiProviders ?? createAiProviderClient();
  const aiCatalog = context.aiCatalog ?? createAiCatalogService({ config, logger });
  const aiSettingsDeps = {
    db,
    ai: context.ai,
    provider: aiProvider,
    secretKey: config.secretKey,
    logger,
    users: context.users,
    sessions: context.sessions,
    members: context.members,
    geocodingProviders: config.geocodingProviders,
    catalog: aiCatalog,
  };
  app.use('/api', createAiSettingsRouter(aiSettingsDeps));
  const generationDeps: AiGenerationDeps = {
    config,
    db,
    plans: context.plans,
    itinerary: context.itinerary,
    drafts: context.drafts,
    logger,
    ai: context.ai,
    provider: aiProvider,
    secretKey: config.secretKey,
    members: context.members,
    users: context.users,
    catalog: aiCatalog,
    ...geometryDeps,
  };
  const aiRunner = new AiGenerationRunner(generationDeps);
  app.use(
    '/api',
    createAiGenerationRouter({
      db,
      users: context.users,
      sessions: context.sessions,
      members: context.members,
      generation: generationDeps,
      runner: aiRunner,
    }),
  );
  void aiRunner.start();

  // ── 通道分级 / MCP 端点─────────────────────────────────────
  // `/api/mcp` 不进上面的 `/api/plans` 分区，必须和业务 API 一起、且在
  // `serveWeb` / `notFound` 之前注册。
  const aiDeps = {
    config,
    db,
    secretKey: config.secretKey,
    shareTokenSalt,
    logger,
    users: context.users,
    sessions: context.sessions,
    members: context.members,
    plans: context.plans,
    share: context.share,
    itinerary: context.itinerary,
    drafts: context.drafts,
    ...geometryDeps,
  };
  app.use('/api/plans', createAiChannelsRouter(aiDeps, rbacDeps));
  app.use('/api/mcp', createMcpRouter(aiDeps));

  // ── 分享页静态预渲染────────────────────────────────────────────
  // 【位置是契约】必须**早于**下面的 `serveWeb`：否则 SPA 兜底会先把
  // `/s/:token` 兜成空壳 `index.html`，`og:meta` 与正文永远不会出现在首字节里
  // （微信内置浏览器与搜索引擎读的就是首字节）。
  app.use(
    createSharePageRouter(
      {
        db,
        share: context.share,
        logger,
        cache: shareCache,
        viewCache: shareViewCache,
        tokenSecret: config.secretKey,
        shareTokenSalt,
        webDistDir: config.webDistDir,
      },
      logger,
      { secureCookies: () => config.isProduction },
    ),
  );

  // ── Web 静态产物（同源托管：单容器形态下 `/` 就是 UI）──────────────────
  // 【位置是契约】必须在**全部** `/api/*` 与探针之后、`notFound` 之前：
  // · 放在前面 → 会截走 API 路由；
  // · 放在 notFound 之后 → 永远轮不到它，UI 依旧 404。
  // 只兜「导航请求」（Accept 含 text/html 且路径无扩展名），API 的 404 仍是 JSON。
  // Android App Links：域名关联文件与未安装 App 时的 HTTPS 落地页（均免登录）。
  app.use(
    createAppLinksRouter({
      packageName: config.androidAppLinkPackageName ?? 'com.tripatlas.app',
      fingerprints: config.androidAppLinkCertSha256 ?? [],
    }),
  );

  app.use(serveWeb(config.webDistDir, logger));

  app.use(notFound());
  app.use(errorHandler(logger));

  return app;
}
