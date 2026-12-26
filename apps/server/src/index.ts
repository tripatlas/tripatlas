/**
 * 服务端入口。
 *
 * 启动流程（服务端应用装配 / 迁移向前兼容与升级流程）：
 * `读配置 → 建连接 → 跑迁移 → 建应用 → listen`
 *
 * 优雅停机：
 * `SIGTERM → 停止接受新连接 → 等在途请求（≤30s）→ 关 DB 连接池 → exit(0)`
 */
import { mkdirSync } from 'node:fs';
import type { Server } from 'node:http';

import { createApp, type AppContext } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/connection.js';
import { MIGRATIONS_DIR, runMigrations } from './db/migrate.js';
import { ensureInstanceIdentity } from './instance/identity.js';
import { acquireInstanceLock } from './instance/lock.js';
import { createLogger } from './logger.js';
import { AdminRepository } from './modules/admin/repository.js';
import { syncSuperAdminWhitelist } from './modules/admin/service.js';
import { createAiCatalogService } from './modules/ai/catalogService.js';
import { AiRepository } from './modules/ai/repository.js';
import { SessionRepository, UserRepository } from './modules/auth/repository.js';
import { DEFAULT_ADMIN_ENV_WARNING, ensureDefaultAdmin } from './modules/auth/seedAdmin.js';
import { ExpenseRepository } from './modules/expenses/repository.js';
import { DraftRepository } from './modules/drafts/repository.js';
import { ItineraryRepository } from './modules/itinerary/repository.js';
import { InvitationRepository, MemberRepository } from './modules/members/repository.js';
import { PlanRepository } from './modules/plans/repository.js';
import { startAccountDeletionScheduler } from './modules/auth/accountDeletionScheduler.js';
import { startRecycleBinScheduler } from './modules/plans/recycleBinScheduler.js';
import { ReceiptRepository } from './modules/receipts/repository.js';
import { ShareRepository } from './modules/share/repository.js';

/** 启动主流程。 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });

  // 密钥是「留空即自动生成并持久化」的：首次生成的那条告警由 config 层直接写 stderr
  // （生成发生在 `wait-for-db` 阶段，那时还没有日志器）。这里只留一条 debug 级的来源快照，
  // 供 `LOG_LEVEL=debug` 排障时确认「这个部署的密钥到底来自 env 还是数据卷」——**不输出值**。
  logger.debug('config.secrets_resolved', {
    jwtSecret: config.secretInfo.jwtSecret.source,
    secretKey: config.secretInfo.secretKey.source,
  });

  // 地理编码是可选能力：启动时明确告知是否启用（**不输出 key**），避免「以为配了其实没生效」。
  const geocodingEnabled = config.geocodingProviders.length > 0;
  logger.info('geocoding.status', {
    providers: config.geocodingProviders,
    enabled: geocodingEnabled,
  });

  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.backupDir, { recursive: true });

  // ── 单实例约束：先拿实例锁，再连接数据库 / 跑迁移 ───────────────────
  // 拿不到锁直接启动失败（首版禁止多实例同时运行与分配序号）。
  const instanceLock = await acquireInstanceLock({
    databaseUrl: config.databaseUrl,
    dataDir: config.dataDir,
    ssl: config.dbSsl,
    onLost: (reason) => logger.error('instance.lock_lost', { reason }),
  });

  // ── 唯一的环境分支点：DATABASE_URL 的 scheme 决定驱动 ─────────
  let db: ReturnType<typeof createDatabase>;
  try {
    db = createDatabase(config.databaseUrl, {
      max: config.dbPoolMax,
      ssl: config.dbSsl,
    });
  } catch (error) {
    await instanceLock.release();
    throw error;
  }

  // 迁移失败 → 进程退出（容器启动失败），不得以半迁移状态运行。
  try {
    const applied = await runMigrations(db, MIGRATIONS_DIR);
    logger.info('migrations.completed', { driver: db.driver, appliedCount: applied.length });
  } catch (error) {
    logger.error('migrations.failed', {
      driver: db.driver,
      detail: error instanceof Error ? error.message : String(error),
    });
    await instanceLock.release().catch(() => undefined);
    await db.close();
    process.exit(1);
  }

  // 实例身份（控制文件 + 数据库镜像）比对：不一致/单侧缺失必须走受控恢复 CLI。
  try {
    const identity = await ensureInstanceIdentity(db, config.dataDir);
    logger.info('instance.identity_ready', { instanceId: identity.instanceId, epoch: identity.epoch });
  } catch (error) {
    logger.error('instance.identity_failed', {
      driver: db.driver,
      detail: error instanceof Error ? error.message : String(error),
    });
    await instanceLock.release().catch(() => undefined);
    await db.close();
    process.exit(1);
  }

  const aiCatalog = createAiCatalogService({ config, logger });
  const context: AppContext = {
    db,
    config,
    logger,
    instanceLock,
    aiCatalog,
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
  };

  // ── 默认管理员（`DEFAULT_ADMIN` / `DEFAULT_PASSWORD`）────────────────
  // 环境变量是默认管理员账号的真相源：启动时幂等创建 / 补授超管 / 校正口令。
  // 未配置则**什么都不做**（不产生任何超管，最小权限）。
  if (config.defaultAdminEmail && config.defaultAdminPassword) {
    const seeded = await ensureDefaultAdmin(
      { db, users: context.users, sessions: context.sessions, logger },
      { email: config.defaultAdminEmail, password: config.defaultAdminPassword },
    );
    // 日志只记事实与状态，**绝不输出邮箱明文与口令**。
    logger.info('admin.default_seeded', {
      created: seeded.created,
      roleGranted: seeded.roleGranted,
      passwordSynced: seeded.passwordSynced,
      banned: seeded.banned,
    });
    logger.warn('admin.default_env_managed', { detail: DEFAULT_ADMIN_ENV_WARNING });
    if (seeded.banned) {
      logger.warn('admin.default_banned', {
        detail: '默认管理员账号处于封禁状态，不会自动解封；如需使用请由其它超管解封或更换 DEFAULT_ADMIN',
      });
    }
  }

  // 超管白名单：启动时按审计来源同步（授予名单内账号，回收已移出名单且原由白名单授予的超管，
  // 保留手动授予、DEFAULT_ADMIN 与最后一个超管）；为空则**不产生任何新超管**。
  try {
    const synced = await syncSuperAdminWhitelist(
      { db, admin: context.admin, users: context.users, sessions: context.sessions, logger, config },
      config.superAdminEmails,
      { preserveEmails: config.defaultAdminEmail ? [config.defaultAdminEmail] : [] },
    );
    if (synced.granted > 0 || synced.revoked > 0) {
      logger.info('superadmin.whitelist_synced', {
        granted: synced.granted,
        revoked: synced.revoked,
      });
    }
    if (synced.lastSuperAdminProtected > 0) {
      logger.warn('superadmin.last_protected', {
        detail: '白名单已移出超管，但为保留最后一个超级管理员未回收剩余账号',
        skipped: synced.lastSuperAdminProtected,
      });
    }
  } catch (error) {
    logger.warn('superadmin.whitelist_sync_failed', {
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const app = createApp(context);
  aiCatalog.startAutoRefresh();
  const recycleBinScheduler = startRecycleBinScheduler(
    { db, config, logger },
    { runOnStart: true },
  );
  const accountDeletionScheduler = startAccountDeletionScheduler(
    { db, config, logger },
    { runOnStart: true },
  );
  const server: Server = app.listen(config.port, config.host, () => {
    logger.info('server.listening', {
      host: config.host,
      port: config.port,
      driver: db.driver,
      nodeEnv: config.nodeEnv,
    });
  });

  // ── 优雅停机 ─────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    recycleBinScheduler.stop();
    accountDeletionScheduler.stop();
    aiCatalog.stopAutoRefresh();
    logger.info('server.shutdown_started', { signal });

    const forceTimer = setTimeout(() => {
      logger.error('server.shutdown_timeout', { signal });
      process.exit(1);
    }, config.shutdownGraceMs);
    forceTimer.unref?.();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      await db.close();
    } catch (error) {
      logger.warn('server.db_close_failed', { detail: error instanceof Error ? error.message : String(error) });
    }
    try {
      await instanceLock.release();
    } catch (error) {
      logger.warn('server.instance_lock_release_failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    clearTimeout(forceTimer);
    logger.info('server.shutdown_completed', { signal });
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'server.start_failed', detail: message })}\n`);
  process.exit(1);
});
