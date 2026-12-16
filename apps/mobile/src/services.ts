import {
  createCapabilityProfile,
  createProbeService,
  type AppServices,
  type DiagnosticsPort,
} from '@tripatlas/core';
import {
  PROBE_MIGRATIONS,
  createSqliteProbeStore,
  migrate,
  runDriverContract,
} from '@tripatlas/local-data';

import { runOpenRouterProbe } from './adapters/aiProbe.js';
import { createCommunitySqliteDriver } from './adapters/communityDriver.js';
import { ProbeSqlite } from './adapters/nativeBridge.js';
import { createNativeSqliteDriver } from './adapters/nativeDriver.js';

function safeMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export async function createMobileServices(log: (line: string) => void): Promise<AppServices> {
  const clock = { nowIso: () => new Date().toISOString() };
  const ids = { newId: () => crypto.randomUUID() };

  // 应用自身的探针库始终走自写原生插件，用来验证「杀进程重启后数据仍在」。
  const appDriver = createNativeSqliteDriver('app_probe');
  await appDriver.open();
  await migrate(appDriver, PROBE_MIGRATIONS);
  const store = createSqliteProbeStore(appDriver);
  const probe = createProbeService({ store, clock, ids });
  log(`persist.before=${await store.count()}`);
  await probe.append(`session ${clock.nowIso()}`);
  log(`persist.after=${await store.count()}`);

  const diagnostics: DiagnosticsPort = {
    drivers: [
      {
        id: 'native',
        label: '自写薄插件（系统 SQLite）',
        run: async () => {
          const backupName = `backup_native_${Date.now()}`;
          const { path } = await ProbeSqlite.databasePath({ name: backupName });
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
            await ProbeSqlite.remove({ name: backupName }).catch(() => undefined);
          }
        },
      },
      {
        id: 'community',
        label: '社区插件 SQLCipher 9.0.0',
        run: async () => {
          const backupName = `backup_community_${Date.now()}`;
          const { path } = await ProbeSqlite.databasePath({ name: 'contract_community' });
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
            await ProbeSqlite.remove({ name: `${backupName}SQLite.db` }).catch(() => undefined);
          }
        },
      },
    ],
    runAiProbe: runOpenRouterProbe,
  };

  return {
    capabilities: createCapabilityProfile('local'),
    probe,
    diagnostics,
  };
}
