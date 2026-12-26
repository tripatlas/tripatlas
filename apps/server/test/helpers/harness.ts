/**
 * 测试脚手架 —— 在临时目录里起一个真实的 SQLite 数据库 + 完整应用实例。
 *
 * 【为什么用真实 DB】本服务的核心语义（事务、乐观锁、唯一约束、迁移幂等）
 * 都依赖真实数据库行为；用 mock 会测不到这些。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Express } from 'express';
import supertest from 'supertest';
import type { PlaceGeocoderPort } from '@tripatlas/core';

import { createApp, type AppContext } from '../../src/app.js';
import type { MailTransport } from '../../src/modules/access/mailer.js';
import type { Config } from '../../src/config.js';
import { createDatabase } from '../../src/db/connection.js';
import { MIGRATIONS_DIR, runMigrations } from '../../src/db/migrate.js';
import { createLogger } from '../../src/logger.js';
import { AdminRepository } from '../../src/modules/admin/repository.js';
import type { AiCatalogService } from '../../src/modules/ai/catalogService.js';
import type { AiProviderClient } from '../../src/modules/ai/providers.js';
import { AiRepository } from '../../src/modules/ai/repository.js';
import { SessionRepository, UserRepository } from '../../src/modules/auth/repository.js';
import { ExpenseRepository } from '../../src/modules/expenses/repository.js';
import { DraftRepository } from '../../src/modules/drafts/repository.js';
import { ItineraryRepository } from '../../src/modules/itinerary/repository.js';
import { InvitationRepository, MemberRepository } from '../../src/modules/members/repository.js';
import { PlanRepository } from '../../src/modules/plans/repository.js';
import { ReceiptRepository } from '../../src/modules/receipts/repository.js';
import { ShareRepository } from '../../src/modules/share/repository.js';

/** 测试脚手架。 */
export interface Harness {
  /** 应用实例。 */
  app: Express;
  /** 数据库句柄。 */
  db: ReturnType<typeof createDatabase>;
  /** 生效配置（用例可临时改可选项）。 */
  config: Config;
  /** 临时目录。 */
  dir: string;
  /** 关闭并清理。 */
  cleanup: () => Promise<void>;
  /** supertest 客户端。 */
  request: () => supertest.Agent;
  /** 已注册用户的登录 token。 */
  login: (email: string, password: string) => Promise<string>;
}

/**
 * 构造测试配置。
 *
 * @param dataDir 临时数据目录。
 * @param webDistDir Web 产物目录（默认指向一个**不存在**的路径 —— 让绝大多数用例
 *   跑在「纯 API 形态」下，避免误命中真实 `apps/web/dist` 而让 404 断言变得不确定）。
 */
export function testConfig(dataDir: string, webDistDir = join(dataDir, 'no-web-dist')): Config {
  return {
    nodeEnv: 'test',
    isProduction: false,
    port: 0,
    host: '127.0.0.1',
    databaseUrl: `file:${join(dataDir, 'trip.db')}`,
    dbPoolMax: 1,
    dbSsl: false,
    jwtSecret: 'test-jwt-secret-0000000000000000000000000000',
    secretKey: 'test-app-secret-000000000000000000000000000',
    secretInfo: { jwtSecret: { source: 'env' }, secretKey: { source: 'env' } },
    dataDir,
    webDistDir,
    backupDir: join(dataDir, 'backups'),
    corsOrigins: [],
    trustProxy: false,
    trustedProxyCount: 0,
    logLevel: 'error',
    logFormat: 'json',
    superAdminEmails: [],
    defaultAdminEmail: null,
    defaultAdminPassword: null,
    maxUploadBytes: 5 * 1024 * 1024,
    maxReceiptsPerExpense: 3,
    shareDefaultDays: 7,
    recycleBinRetentionDays: 30,
    recycleBinSweepIntervalMs: 60 * 60 * 1000,
    accountDeletionCoolingOffDays: 7,
    accountDeletionSweepIntervalMs: 60 * 60 * 1000,
    adminBreakGlassTtlMinutes: 15,
    jsonBodyLimit: 2 * 1024 * 1024,
    shutdownGraceMs: 30_000,
    authLoginMaxFailures: 5,
    authLoginLockMs: 15 * 60 * 1000,
    authLoginFailureWindowMs: 15 * 60 * 1000,
    shareRateWindowSec: 60,
    shareRateMax: 30,
    sharePasswordLockMs: 30 * 60 * 1000,
    sharePasswordMaxErrors: 3,
    syncMaxDevicesPerAccount: 10,
    syncMaxMembersPerPlan: 100,
    syncMaxVersionsPerPlan: 200,
    syncMaxExpensesPerPlan: 5000,
    syncPushMaxOpBytes: 256 * 1024,
    syncPushBodyLimit: 4 * 1024 * 1024,
    syncJsonDepth: 32,
    syncPushMaxBatch: 100,
    syncRateWindowMs: 60_000,
    syncRateMaxPerDevice: 120,
    syncRateMaxPerIp: 600,
    syncCheckpointIntervalOps: 100,
    syncMaxOpsPerPlan: 5000,
    geocodingProviders: [],
    geocodingAmapKey: '',
    geocodingTencentKey: '',
    geocodingTimeoutMs: 5000,
    geocodingMaxRetries: 1,
    geocodingMinIntervalMs: 100,
    geocodingCacheTtlMs: 7 * 24 * 60 * 60 * 1000,
    geocodingMinConfidence: 0.8,
    aiCatalogSourceUrl: 'https://models.dev/api.json',
    aiCatalogRefreshIntervalMs: 24 * 60 * 60 * 1000,
    aiCatalogTimeoutMs: 15_000,
  };
}

const TEST_SYNC_CLIENT_VERSION = '0.2.0';

/**
 * 用当前测试客户端版本的同步请求头包装 supertest。
 *
 * 仅同步协议路由附加 `x-tripatlas-client-version`，模拟当前移动端传输层行为；
 * 验证缺失头的用例直接使用 `supertest(harness.app)`。
 */
function withSyncClientHeaders(agent: supertest.Agent): supertest.Agent {
  const methods = new Set(['get', 'post', 'put', 'patch', 'delete']);
  return new Proxy(agent, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (typeof prop === 'string' && methods.has(prop)) {
        return (url: string, ...rest: unknown[]) => {
          const test = value.call(target, url, ...rest);
          return url.startsWith('/api/sync/v1')
            ? test.set('x-tripatlas-client-version', TEST_SYNC_CLIENT_VERSION)
            : test;
        };
      }
      return value.bind(target);
    },
  });
}

/**
 * 创建一个测试实例。
 *
 * @param options 可选项：`migrate`（默认 true）是否执行迁移；
 *   `webDistDir` 指定 Web 产物目录（默认不存在 = 纯 API 形态）。
 */
export async function createHarness(
  options: {
    migrate?: boolean;
    webDistDir?: string;
    aiProvider?: AiProviderClient;
    /** 可注入模型目录服务替身（缺省按 dataDir 缓存与随包目录装配，不启动定时器）。 */
    aiCatalog?: AiCatalogService;
    /** 可注入地理编码器替身（缺省按配置离线/不解析）。 */
    placeGeocoder?: PlaceGeocoderPort | null;
    /** 可注入单实例锁替身（测试锁丢失时拒绝写入）。 */
    instanceLock?: { isHeld(): boolean };
    /** 覆盖测试配置字段（在创建应用前生效）。 */
    config?: Partial<Config>;
    /** 可注入邮件传输替身（缺省使用真实 SMTP 客户端，测试不应连外网）。 */
    mailTransport?: MailTransport;
  } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-test-'));
  const config: Config = { ...testConfig(dir, options.webDistDir), ...options.config };
  const logger = createLogger({ level: 'error', format: 'json' });

  const db = createDatabase(config.databaseUrl);
  if (options.migrate !== false) {
    await runMigrations(db, MIGRATIONS_DIR);
    // 测试夹具显式采用开放注册，避免既有业务用例依赖产品默认策略（默认已收紧为 invite_only）。
    await db.exec(
      `INSERT INTO platform_registration_policy (id, mode, email_verification_enabled, updated_at, updated_by)
       VALUES ('singleton', 'open', 0, NULL, NULL)
       ON CONFLICT (id) DO NOTHING`,
    );
  }

  const context: AppContext = {
    db,
    config,
    logger,
    users: new UserRepository(db),
    sessions: new SessionRepository(db),
    plans: new PlanRepository(db),
    members: new MemberRepository(db),
    invitations: new InvitationRepository(db),
    itinerary: new ItineraryRepository(db),
    drafts: new DraftRepository(db),
    expenses: new ExpenseRepository(db),
    share: new ShareRepository(db),
    receipts: new ReceiptRepository(db),
    admin: new AdminRepository(db),
    ai: new AiRepository(db),
    ...(options.aiProvider ? { aiProviders: options.aiProvider } : {}),
    ...(options.aiCatalog ? { aiCatalog: options.aiCatalog } : {}),
    ...(options.placeGeocoder !== undefined ? { placeGeocoder: options.placeGeocoder } : {}),
    ...(options.instanceLock ? { instanceLock: options.instanceLock } : {}),
    ...(options.mailTransport ? { mailTransport: options.mailTransport } : {}),
  };

  const app = createApp(context);

  return {
    app,
    db,
    config,
    dir,
    request: () => withSyncClientHeaders(supertest(app)),
    cleanup: async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    },
    login: async (email: string, password: string): Promise<string> => {
      const response = await supertest(app).post('/api/auth/login').send({ email, password });
      if (response.status !== 200) {
        throw new Error(`登录失败：${response.status} ${JSON.stringify(response.body)}`);
      }
      return String(response.body['token']);
    },
  };
}

/** 注册一个用户并返回登录 token。 */
export async function registerUser(
  harness: Harness,
  email: string,
  password = 'password-123',
  displayName = '测试用户',
): Promise<{ token: string; userId: string }> {
  const response = await harness.request().post('/api/auth/register').send({ email, password, display_name: displayName });
  if (response.status !== 201) {
    throw new Error(`注册失败：${response.status} ${JSON.stringify(response.body)}`);
  }
  return { token: String(response.body['token']), userId: String(response.body['user']['id']) };
}

/** 把用户提升为超级管理员（直接写库，模拟白名单同步）。 */
export async function promoteToSuperAdmin(harness: Harness, userId: string): Promise<void> {
  await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [userId]);
}

/** 创建一个带 owner 的计划。 */
export async function createPlan(
  harness: Harness,
  token: string,
  name = '云南七日游',
): Promise<{ planId: string; ownerMemberId: string }> {
  const response = await harness
    .request()
    .post('/api/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({ name, destinations: ['西双版纳', '腾冲'], headcount: 3 });
  if (response.status !== 201) {
    throw new Error(`创建计划失败：${response.status} ${JSON.stringify(response.body)}`);
  }
  const planId = String(response.body['id']);
  const members = await harness
    .request()
    .get(`/api/plans/${planId}/members`)
    .set('Authorization', `Bearer ${token}`);
  const owner = (members.body as { id: string; role: string }[]).find((m) => m.role === 'owner');
  return { planId, ownerMemberId: owner?.id ?? '' };
}
