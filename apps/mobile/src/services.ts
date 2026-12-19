import {
  createCapabilityProfile,
  createProbeService,
  createWorkspaceApp,
  type AppServices,
  type DiagnosticsPort,
  type ProbeRecord,
  type ProbeService,
  type ProbeStore,
} from '@tripatlas/core';
import type { OnlineServices } from '@tripatlas/ui/online';
import { createLocalUiServices } from './sharedServices.js';
import {
  composeOnlineServices,
  createRemoteOnlineServices,
} from './remoteOnlineServices.js';
import {
  LOCAL_MIGRATIONS,
  PROBE_MIGRATIONS,
  collectAttachmentGarbage,
  createSqliteBackupPort,
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSqliteOperatorBindingProvider,
  createSqliteProbeStore,
  createSqliteSyncedWorkspaceStore,
  createSqliteWorkspaceStore,
  createSyncCoordinator,
  createSyncPort,
  getUserVersion,
  migrate,
  resetStaleMaintenance,
  runDriverContract,
  type SqliteDriver,
} from '@tripatlas/local-data';

import { runOpenRouterProbe } from './adapters/aiProbe.js';
import { createNativeAttachmentFileStore } from './adapters/attachmentFileStore.js';
import { createCommunitySqliteDriver } from './adapters/communityDriver.js';
import { createFetchAiTransport } from './adapters/fetchAiTransport.js';
import { createFallbackAiTransport, createNativeAiTransport } from './adapters/nativeAiTransport.js';
import { createMobilePlatformAdapter } from './adapters/mobilePlatform.js';
import { NativeSqlite } from './adapters/nativeBridge.js';
import { createNativeSqliteDriver } from './adapters/nativeDriver.js';
import { createNativeSecretStore, type NativeSecretStore } from './adapters/secureStore.js';
import { createMobileSyncCredentialStore } from './adapters/syncCredentialStore.js';
import {
  bindTransportToSyncPort,
  createFetchSyncTransport,
  createNativeSyncTransport,
  withDevFetchFallback,
} from './adapters/syncTransport.js';
import {
  createMobileOnlineRuntime,
  type MobileOnlineRuntime,
} from './onlineRuntime.js';

/** 客户端同步协议版本线（服务端最低客户端版本为 0.2.0）。 */
const MOBILE_SYNC_CLIENT_VERSION = '0.2.0';
const INSTANCE_ID_KEY = 'app.instanceId';

function safeMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** 安装级实例 ID：保存在安全存储非 `sync:` 命名空间，解绑/退出清理凭证时不会改变。 */
async function resolveInstanceId(secrets: NativeSecretStore): Promise<string> {
  const existing = (await secrets.get(INSTANCE_ID_KEY))?.trim();
  if (existing) return existing;
  const created = crypto.randomUUID();
  await secrets.set(INSTANCE_ID_KEY, created);
  return created;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function openWorkspaceDriver(log: (line: string) => void): Promise<SqliteDriver> {
  const community = createCommunitySqliteDriver('tripatlas_workspace');
  try {
    await community.open();
    await community.query('SELECT 1 AS ok');
    log('workspace.driver=community-sqlite');
    return community;
  } catch (error) {
    log(`workspace.community.open.failed=${safeMessage(error)}`);
    await community.close().catch(() => undefined);
  }
  const native = createNativeSqliteDriver('tripatlas_workspace');
  await native.open();
  log('workspace.driver=native-sqlite');
  return native;
}

/**
 * 升级前保留可恢复数据库副本。仅在已有数据库且目标迁移版本更高、且已有表版本时可执行。
 * VACUUM INTO 生成一致性快照，失败会中止迁移，原数据库保持不变。
 */
async function backupBeforeMigration(driver: SqliteDriver, currentVersion: number, log: (line: string) => void): Promise<void> {
  if (currentVersion <= 0) return;
  const latest = LOCAL_MIGRATIONS.reduce((max, item) => Math.max(max, item.version), 0);
  if (currentVersion >= latest) return;
  // 迁移前一致性副本放入应用私有 no_backup 目录（不进入系统备份 / 设备迁移）。
  const { path: backupDir } = await NativeSqlite.noBackupDir();
  const prefix = 'triatlas_workspace_backup_before_';
  const target = `${backupDir}/${prefix}v${latest}_${Date.now()}.db`;
  await driver.execute(`VACUUM INTO ${sqlString(target)}`);
  // 纳入清理：仅保留最近 3 份迁移前备份，旧文件同步删除。
  const pruned = await NativeSqlite.pruneBackupFiles({ prefix, keep: 3 });
  log(`workspace.migration.backup=${target} pruned=${pruned.deleted}`);
}

function createMemoryProbeStore(): ProbeStore {
  const records: ProbeRecord[] = [];
  return {
    async insert(record) {
      records.push(record);
    },
    async list() {
      return [...records];
    },
    async count() {
      return records.length;
    },
  };
}

/**
 * 诊断探针只在开发构建里持久化到独立的 `app_probe` SQLite 库用于排查；
 * 正式构建改用内存记录，启动时不额外创建数据库。
 */
async function openProbeDeps(log: (line: string) => void): Promise<ProbeStore> {
  if (!import.meta.env.DEV) return createMemoryProbeStore();
  const appDriver = createNativeSqliteDriver('app_probe');
  await appDriver.open();
  await migrate(appDriver, PROBE_MIGRATIONS);
  const store = createSqliteProbeStore(appDriver);
  log(`persist.before=${await store.count()}`);
  log('persist.store=sqlite');
  return store;
}

/** 移动端启动组合根输出：本地能力集合 + 共享 UI 服务适配器 + 动态在线能力运行时。 */
export interface MobileServices {
  services: AppServices;
  ui: OnlineServices;
  runtime: MobileOnlineRuntime;
}

export async function createMobileServices(log: (line: string) => void): Promise<MobileServices> {
  const clock = { nowIso: () => new Date().toISOString() };
  const ids = { newId: () => crypto.randomUUID() };

  const probeStore = await openProbeDeps(log);
  const probe: ProbeService = createProbeService({ store: probeStore, clock, ids });
  if (import.meta.env.DEV) {
    await probe.append(`session ${clock.nowIso()}`);
    log(`persist.after=${await probeStore.count()}`);
  }

  // 本地业务工作空间数据库
  const workspaceDriver = await openWorkspaceDriver(log);
  try {
    const currentVersion = await getUserVersion(workspaceDriver);
    const latestVersion = LOCAL_MIGRATIONS.reduce((max, item) => Math.max(max, item.version), 0);
    log(`workspace.schema.current=${currentVersion} target=${latestVersion}`);
    await backupBeforeMigration(workspaceDriver, currentVersion, log);
    await migrate(workspaceDriver, LOCAL_MIGRATIONS);
    log(`workspace.schema.ready=${await getUserVersion(workspaceDriver)}`);
  } catch (error) {
    log(`workspace.migration.failed=${safeMessage(error)}`);
    throw new Error(
      `本地数据库升级失败：${safeMessage(error)}。原数据库与升级前备份仍保留，应用已停止加载业务数据；请勿卸载或清除应用数据，可导出备份或等待修复后再打开。`,
    );
  }
  const staleMaintenance = await resetStaleMaintenance(workspaceDriver);
  if (staleMaintenance) log(`workspace.maintenance.stale_cleared=${staleMaintenance.reason ?? 'unknown'}`);

  const secrets = createNativeSecretStore();
  const files = createNativeAttachmentFileStore();
  const workspaceStore = createSqliteWorkspaceStore(workspaceDriver);
  // 启动对账：清理崩溃遗留临时文件、无引用附件文件与 blob 缓存；失败不阻塞启动。
  try {
    const gc = await collectAttachmentGarbage({ driver: workspaceDriver, files });
    if (
      gc.deletedAttachmentIds.length > 0 ||
      gc.removedBlobCacheShas.length > 0 ||
      gc.cleanedTempFiles > 0 ||
      gc.missingAttachmentIds.length > 0
    ) {
      log(
        `workspace.attachment.gc deleted=${gc.deletedAttachmentIds.length} cache=${gc.removedBlobCacheShas.length} temp=${gc.cleanedTempFiles} missing=${gc.missingAttachmentIds.length}`,
      );
    }
  } catch (error) {
    log(`workspace.attachment.gc.failed=${safeMessage(error)}`);
  }
  const backup = createSqliteBackupPort(workspaceDriver, clock.nowIso, files);
  const maintenance = createSqliteMaintenanceCoordinator(workspaceDriver);
  const envKey = (import.meta.env.VITE_OPENROUTER_KEY as string | undefined)?.trim() ?? '';
  const envModel = (import.meta.env.VITE_OPENROUTER_MODEL as string | undefined)?.trim() ?? '';
  const envBase = (import.meta.env.VITE_OPENROUTER_BASE_URL as string | undefined)?.trim() || 'https://openrouter.ai/api/v1';
  const defaultAi =
    envKey && envModel
      ? { protocol: 'openai_chat' as const, baseUrl: envBase, model: envModel, apiKey: envKey }
      : undefined;

  const operatorBinding = createSqliteOperatorBindingProvider(workspaceDriver);
  // 本地界面写入经同步写入桥：绑定后在同一事务内经寄存器差异生成发件箱操作。
  const syncedWorkspaceStore = createSqliteSyncedWorkspaceStore(workspaceDriver, {
    now: clock.nowIso,
    operatorBinding,
  });
  const app = createWorkspaceApp({
    store: syncedWorkspaceStore,
    clock,
    ids,
    secrets,
    transport: createFallbackAiTransport(createFetchAiTransport(), createNativeAiTransport()),
    backup,
    files,
    workspaceName: '我的旅行空间',
    ownerDisplayName: '我',
    operatorBinding,
    maintenance,
    ...(defaultAi ? { defaultAi } : {}),
  });

  // 同步通道与协调器：独立原生 HTTPS 插件优先；仅 DEV 且显式开关时允许 localhost HTTP 调试。
  const instanceId = await resolveInstanceId(secrets);
  const credentials = createMobileSyncCredentialStore(secrets);
  const allowInsecureLocalhost =
    import.meta.env.DEV && import.meta.env.VITE_SYNC_ALLOW_INSECURE_LOCALHOST === 'true';
  const nativeSyncTransport = createNativeSyncTransport({
    getDeviceToken: () => credentials.readActiveDeviceToken(instanceId),
    allowInsecureLocalhost,
  });
  // WebView fetch 只在开发构建作为明确网络/CORS 错误的回退；正式包仅保留原生 HTTPS 通道。
  const syncTransport = import.meta.env.DEV
    ? withDevFetchFallback(
        nativeSyncTransport,
        createFetchSyncTransport({
          getDeviceToken: () => credentials.readActiveDeviceToken(instanceId),
          allowInsecureLocalhost,
        }),
      )
    : nativeSyncTransport;
  const boundCommands = createSqliteBoundCommandRunner(workspaceDriver, { now: clock.nowIso });
  const coordinator = createSyncCoordinator({
    driver: workspaceDriver,
    maintenance,
    transport: syncTransport,
    boundCommands,
    attachmentFiles: files,
    clock,
    clientVersion: MOBILE_SYNC_CLIENT_VERSION,
  });
  try {
    await coordinator.prepareAfterStartup();
  } catch (error) {
    log(`sync.startup.prepare.failed=${safeMessage(error)}`);
  }
  const sync = bindTransportToSyncPort(
    createSyncPort({
      driver: workspaceDriver,
      coordinator,
      boundCommands,
      transport: syncTransport,
      credentials,
      maintenance,
      attachmentFiles: files,
      store: workspaceStore,
      operatorBinding,
      clock,
      instanceId,
      clientVersion: MOBILE_SYNC_CLIENT_VERSION,
    }),
    syncTransport,
  );
  const workspaceInfo = await app.workspace.info();
  log(`workspace.info id=${workspaceInfo.id}`);
  const aiConfig = await app.ai.getConfig();
  log(`workspace.ai.configured=${aiConfig.configured} model=${aiConfig.model || 'none'}`);
  const platform = createMobilePlatformAdapter();

  const diagnostics: DiagnosticsPort = {
    drivers: [
      {
        id: 'native',
        label: '薄插件（系统 SQLite）',
        run: async () => {
          const backupName = `backup_native_${Date.now()}`;
          const { path } = await NativeSqlite.databasePath({ name: backupName });
          try {
            return await runDriverContract({
              driverName: 'native-sqlite',
              driver: createNativeSqliteDriver('contract_native'),
              backup: {
                path,
                openBackup: async () => createNativeSqliteDriver(backupName),
              },
            });
          } finally {
            await NativeSqlite.remove({ name: backupName }).catch(() => undefined);
          }
        },
      },
      {
        id: 'community',
        label: '社区插件 SQLCipher 9.0.0',
        run: async () => {
          const backupName = `backup_community_${Date.now()}`;
          const { path } = await NativeSqlite.databasePath({ name: 'contract_community' });
          const dir = path.replace(/[\\/][^\\/]+$/, '');
          try {
            return await runDriverContract({
              driverName: 'community-sqlite',
              driver: createCommunitySqliteDriver('contract_community'),
              backup: {
                path: `${dir}/${backupName}SQLite.db`,
                openBackup: async () => createCommunitySqliteDriver(backupName),
              },
            });
          } catch (error) {
            log(`community contract threw: ${safeMessage(error)}`);
            throw error;
          } finally {
            await NativeSqlite.remove({ name: `${backupName}SQLite.db` }).catch(() => undefined);
          }
        },
      },
    ],
    runAiProbe: runOpenRouterProbe,
  };

  const localUi = createLocalUiServices({ app, store: workspaceStore, sync });
  const baseCapabilities = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
  const runtime = createMobileOnlineRuntime({
    sync,
    transport: syncTransport,
    baseCapabilities,
    meta: {
      get: (key) => workspaceStore.meta.get(key),
      set: (key, value) => workspaceStore.meta.set(key, value),
    },
    log,
  });
  const remote = createRemoteOnlineServices({
    transport: syncTransport,
    getSnapshot: runtime.getSnapshot,
  });
  const ui = composeOnlineServices(localUi, remote, () => runtime.getSnapshot().remoteActive);
  return {
    services: {
      capabilities: baseCapabilities,
      probe,
      diagnostics,
      app,
      platform,
      sync,
    },
    ui,
    runtime,
  };
}
