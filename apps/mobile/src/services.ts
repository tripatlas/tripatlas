import {
  createCapabilityProfile,
  createAppUpdateController,
  createProbeService,
  createWorkspaceApp,
  type AppServices,
  type DiagnosticsPort,
  type ProbeRecord,
  type ProbeService,
  type ProbeStore,
} from '@tripatlas/core';
import type { OnlineServices, AppHandoffServices } from '@tripatlas/ui/online';
import type { AppUpdateService } from '@tripatlas/core';
import { createLocalUiServices } from './sharedServices.js';
import {
  composeOnlineServices,
  createRemoteOnlineServices,
} from './remoteOnlineServices.js';
import {
  LOCAL_MIGRATIONS,
  PROBE_MIGRATIONS,
  collectAttachmentGarbage, recoverAttachmentRestore,
  createSpaceRegistry,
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
import { createNativeAttachmentFileStore, removeNativeAttachmentSpace } from './adapters/attachmentFileStore.js';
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
import { MOBILE_APP_VERSION } from './appVersion.js';
import {
  createLocalStorageUpdatePrefsStore,
  createNativeAppUpdatePort,
  resolveMobileUpdateSources,
} from './adapters/appUpdate.js';
import { createMobileAppHandoffService } from './appHandoff.js';
import { createMobileOnlineRuntime,
  type MobileOnlineRuntime,
} from './onlineRuntime.js';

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

async function openSqliteDriverByName(
  name: string,
  label: string,
  log: (line: string) => void,
): Promise<SqliteDriver> {
  const community = createCommunitySqliteDriver(name);
  try {
    await community.open();
    await community.query('SELECT 1 AS ok');
    log(`${label}.driver=community-sqlite`);
    return community;
  } catch (error) {
    log(`${label}.community.open.failed=${safeMessage(error)}`);
    await community.close().catch(() => undefined);
  }
  const native = createNativeSqliteDriver(name);
  await native.open();
  log(`${label}.driver=native-sqlite`);
  return native;
}

async function openWorkspaceDriver(log: (line: string) => void, name = 'tripatlas_workspace'): Promise<SqliteDriver> {
  return openSqliteDriverByName(name, 'workspace', log);
}

/** 设备级空间注册表数据库（不随业务空间清空或恢复备份而改变）。 */
async function openSpaceRegistryDriver(log: (line: string) => void): Promise<SqliteDriver> {
  const driver = await openSqliteDriverByName('tripatlas_spaces', 'space-registry', log);
  await driver.execute(
    `CREATE TABLE IF NOT EXISTS device_spaces (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       database_name TEXT NOT NULL UNIQUE,
       attachment_namespace TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       last_opened_at TEXT
     )`,
  );
  await driver.execute(
    `CREATE TABLE IF NOT EXISTS device_space_meta (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,
  );
  await driver.execute(
    `CREATE TABLE IF NOT EXISTS device_space_bindings (
       space_id TEXT PRIMARY KEY,
       instance_id TEXT NOT NULL,
       account_id TEXT NOT NULL,
       library_id TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       UNIQUE(instance_id, account_id)
     )`,
  );
  return driver;
}

/**
 * 升级前保留可恢复数据库副本。仅在已有数据库且目标迁移版本更高、且已有表版本时可执行。
 * VACUUM INTO 生成一致性快照，失败会中止迁移，原数据库保持不变。
 */
async function backupBeforeMigration(
  driver: SqliteDriver,
  currentVersion: number,
  log: (line: string) => void,
  spaceId: string,
): Promise<void> {
  if (currentVersion <= 0) return;
  const latest = LOCAL_MIGRATIONS.reduce((max, item) => Math.max(max, item.version), 0);
  if (currentVersion >= latest) return;
  // 迁移前一致性副本放入应用私有 no_backup 目录（不进入系统备份 / 设备迁移）；按空间隔离前缀。
  const { path: backupDir } = await NativeSqlite.noBackupDir();
  const prefix = `triatlas_workspace_${spaceId.replace(/[^A-Za-z0-9_-]/g, '_')}_backup_before_`;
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
  services: AppServices & {
    appUpdate: AppUpdateService;
    appHandoff: AppHandoffServices;
  };
  ui: OnlineServices;
  runtime: MobileOnlineRuntime;
  /** 本地可同步写入提交后的通知订阅，用于去抖触发自动同步。 */
  subscribeLocalChange: (listener: () => void) => () => void;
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

  // 设备级多本地空间注册表，随后打开当前活动空间的独立 SQLite。
  const registryDriver = await openSpaceRegistryDriver(log);
  const spaceRegistry = createSpaceRegistry(registryDriver, clock);
  await spaceRegistry.init();
  const activeSpace = await spaceRegistry.ensureDefaultSpace();
  log(`workspace.space=${activeSpace.id} db=${activeSpace.databaseName}`);
  const workspaceDriver = await openWorkspaceDriver(log, activeSpace.databaseName);
  try {
    const currentVersion = await getUserVersion(workspaceDriver);
    const latestVersion = LOCAL_MIGRATIONS.reduce((max, item) => Math.max(max, item.version), 0);
    log(`workspace.schema.current=${currentVersion} target=${latestVersion}`);
    if (currentVersion > latestVersion) {
      throw new Error(
        `本地数据库版本（${currentVersion}）高于当前应用支持的最高版本（${latestVersion}），请安装更新版本的应用后再打开；请勿卸载或清除应用数据`,
      );
    }
    await backupBeforeMigration(workspaceDriver, currentVersion, log, activeSpace.id);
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
  const files = createNativeAttachmentFileStore(activeSpace.attachmentNamespace ?? undefined);
  const workspaceStore = createSqliteWorkspaceStore(workspaceDriver);
  // 若上次恢复在附件落盘与数据库提交之间中断，先回滚或收尾恢复日志，再允许 GC 清理附件文件。
  try {
    const recovered = await recoverAttachmentRestore(workspaceDriver, files);
    if (recovered) log('workspace.attachment_restore.recovered');
  } catch (error) {
    log(`workspace.attachment_restore.recovery_failed=${safeMessage(error)}`);
    throw new Error(
      `本地附件恢复未完成：${safeMessage(error)}。应用已停止加载业务数据，请重新打开应用重试；请勿卸载或清除应用数据。`,
    );
  }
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
  const localChangeListeners = new Set<() => void>();
  const subscribeLocalChange = (listener: () => void): (() => void) => {
    localChangeListeners.add(listener);
    return () => {
      localChangeListeners.delete(listener);
    };
  };
  const notifyLocalChange = (): void => {
    for (const listener of [...localChangeListeners]) {
      try {
        listener();
      } catch {
        // 自动同步触发失败不影响已提交的业务写入。
      }
    }
  };
  // 本地界面写入经同步写入桥：绑定后在同一事务内经寄存器差异生成发件箱操作。
  const syncedWorkspaceStore = createSqliteSyncedWorkspaceStore(workspaceDriver, {
    now: clock.nowIso,
    operatorBinding,
    onLocalChange: notifyLocalChange,
  });
  const syncCleanupBridge: { prepare?: () => Promise<() => Promise<void>> } = {};
  const app = createWorkspaceApp({
    store: syncedWorkspaceStore,
    clock,
    ids,
    secrets,
    transport: createFallbackAiTransport(createFetchAiTransport(), createNativeAiTransport()),
    backup,
    files,
    workspaceName: activeSpace.name,
    ownerDisplayName: '我',
    operatorBinding,
    maintenance,
    prepareSyncCredentialCleanup: async () => {
      const prepare = syncCleanupBridge.prepare;
      if (!prepare) return async () => {};
      return prepare();
    },
    ...(defaultAi ? { defaultAi } : {}),
  });

  // 同步通道与协调器：独立原生 HTTPS 插件优先；仅 DEV 且显式开关时允许 localhost HTTP 调试。
  const instanceId = await resolveInstanceId(secrets);
  const credentials = createMobileSyncCredentialStore(secrets);
  const allowInsecureLocalhost =
    import.meta.env.DEV && import.meta.env.VITE_SYNC_ALLOW_INSECURE_LOCALHOST === 'true';
  // 默认兼容空间不增加凭证命名空间段，保持旧命名空间；新空间独立命名空间。
  const credentialSpaceId = activeSpace.id === 'space_default' ? undefined : activeSpace.id;
  const nativeSyncTransport = createNativeSyncTransport({
    getDeviceToken: () => credentials.readActiveDeviceToken(instanceId, credentialSpaceId),
    allowInsecureLocalhost,
    clientVersion: MOBILE_APP_VERSION,
  });
  // WebView fetch 只在开发构建作为明确网络/CORS 错误的回退；正式包仅保留原生 HTTPS 通道。
  const syncTransport = import.meta.env.DEV
    ? withDevFetchFallback(
        nativeSyncTransport,
        createFetchSyncTransport({
          getDeviceToken: () => credentials.readActiveDeviceToken(instanceId, credentialSpaceId),
          allowInsecureLocalhost,
          clientVersion: MOBILE_APP_VERSION,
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
    clientVersion: MOBILE_APP_VERSION,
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
      ...(credentialSpaceId ? { spaceId: credentialSpaceId } : {}),
      deviceBindingRegistry: spaceRegistry,
      clientVersion: MOBILE_APP_VERSION,
    }),
    syncTransport,
  );
  syncCleanupBridge.prepare = () => sync.prepareSyncCredentialCleanup();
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
        label: '社区 SQLite 插件（未启用加密）',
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

  const localUi = createLocalUiServices({ app, store: syncedWorkspaceStore, sync });
  const baseCapabilities = createCapabilityProfile('local', {
    remoteConnection: true,
    ownPlanSync: true,
    appUpdate: true,
  });
  const runtime = createMobileOnlineRuntime({
    sync,
    transport: syncTransport,
    baseCapabilities,
    meta: {
      get: async (key) => (await workspaceStore.meta.get(key)) || null,
      set: (key, value) => workspaceStore.meta.set(key, value ?? ''),
    },
    log,
  });
  const remote = createRemoteOnlineServices({
    transport: syncTransport,
    getSnapshot: runtime.getSnapshot,
    renewSession: () => runtime.renewSession(),
  });
  const composedUi = composeOnlineServices(localUi, remote, () => runtime.getSnapshot().remoteActive);
  const updateSources = resolveMobileUpdateSources(
    import.meta.env.VITE_APP_UPDATE_MIRROR_PREFIXES as string | undefined,
  );
  const appUpdate = createAppUpdateController({
    port: createNativeAppUpdatePort(),
    prefs: createLocalStorageUpdatePrefsStore(),
    clientVersion: MOBILE_APP_VERSION,
    ...(updateSources ? { sources: updateSources } : {}),
    log,
  });
  const appHandoff = createMobileAppHandoffService({
    sync,
    transport: syncTransport,
    allowInsecureLocalhost,
    log,
  });
  composedUi.appUpdate = appUpdate;
  composedUi.appHandoff = appHandoff;
  const toSpaceView = (space: Awaited<ReturnType<typeof spaceRegistry.listSpaces>>[number]) => ({
    id: space.id,
    name: space.name,
    active: space.active,
    bound: space.bound,
    bound_account_id: space.boundAccountId,
    created_at: space.createdAt,
    updated_at: space.updatedAt,
  });
  if (composedUi.workspace) {
    const baseWorkspace = composedUi.workspace;
    composedUi.workspace = {
      ...baseWorkspace,
      deleteAllData: async () => {
        await baseWorkspace.deleteAllData();
        await spaceRegistry.release(activeSpace.id).catch(() => undefined);
      },
      rename: async (name: string) => {
        const updated = await baseWorkspace.rename(name);
        await spaceRegistry.renameSpace(activeSpace.id, updated.name);
        return updated;
      },
      listSpaces: async () => (await spaceRegistry.listSpaces()).map(toSpaceView),
      createSpace: async (name: string) => toSpaceView(await spaceRegistry.createSpace(name)),
      switchSpace: async (spaceId: string) => {
        if (spaceId === activeSpace.id) return;
        await spaceRegistry.setActiveSpace(spaceId);
      },
      renameSpace: async (spaceId: string, name: string) => {
        if (spaceId === activeSpace.id) {
          await baseWorkspace.rename(name);
        }
        return toSpaceView(await spaceRegistry.renameSpace(spaceId, name));
      },
      deleteSpace: async (spaceId: string) => {
        if (spaceId === activeSpace.id) {
          throw new Error('不能删除当前正在使用的本地空间');
        }
        const removed = await spaceRegistry.removeSpace(spaceId);
        if (removed.attachmentNamespace) {
          await removeNativeAttachmentSpace(removed.attachmentNamespace).catch(() => undefined);
        }
        await NativeSqlite.remove({ name: removed.databaseName }).catch(() => undefined);
        await NativeSqlite.remove({ name: `${removed.databaseName}SQLite.db` }).catch(() => undefined);
      },
    };
  }
  if (composedUi.data) {
    const baseData = composedUi.data;
    composedUi.data = {
      ...baseData,
      clearAllData: async () => {
        await baseData.clearAllData();
        await spaceRegistry.release(activeSpace.id).catch(() => undefined);
      },
      restoreBackup: async (json: string) => {
        const result = await baseData.restoreBackup(json);
        await spaceRegistry.release(activeSpace.id).catch(() => undefined);
        return result;
      },
    };
  }
  return {
    services: {
      capabilities: baseCapabilities,
      probe,
      diagnostics,
      app,
      platform,
      sync,
      appUpdate,
      appHandoff,
    },
    ui: composedUi,
    runtime,
    subscribeLocalChange,
  };
}
