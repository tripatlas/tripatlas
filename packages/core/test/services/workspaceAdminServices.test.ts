import { describe, expect, it, vi } from 'vitest';

import type { WorkspaceBackupPort } from '../../src/index.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';
import {
  createDataService,
  createWorkspaceService,
} from '../../src/services/workspaceAdminServices.js';

const NOW = '2026-05-01T00:00:00.000Z';
const validBackupJson = JSON.stringify({
  format: 'tripatlas-local-backup',
  formatVersion: 2,
  tables: {},
});

function fakeBackup(importImplementation?: () => Promise<void>): WorkspaceBackupPort {
  return {
    async exportSnapshot() {
      throw new Error('unused');
    },
    async importSnapshot() {
      await importImplementation?.();
      return { restored: true, plans: 0, expenses: 0, versions: 0 };
    },
  };
}

function makeWorkspace() {
  const store = createMemoryWorkspaceStore();
  const events: string[] = [];
  const originalClearAll = store.clearAll.bind(store);
  store.clearAll = async () => {
    events.push('clear');
    await originalClearAll();
  };
  const prepare = vi.fn(async () => {
    events.push('prepare');
    return async () => {
      events.push('cleanup');
    };
  });
  return { store, events, prepare };
}

describe('本地清空与恢复的同步凭证清理', () => {
  it('deleteAllData 在清空成功后执行捕获的同步凭证清理，清空失败时不执行', async () => {
    const { store, events, prepare } = makeWorkspace();
    const workspace = createWorkspaceService({
      store,
      clock: { nowIso: () => NOW },
      ids: { newId: () => 'ws-1' },
      prepareSyncCredentialCleanup: prepare,
    });

    await workspace.deleteAllData();
    expect(events).toEqual(['prepare', 'clear', 'cleanup']);
    expect(prepare).toHaveBeenCalledTimes(1);

    events.length = 0;
    const cleanup = vi.fn(async () => undefined);
    store.clearAll = async () => {
      events.push('clear');
      throw new Error('clear failed');
    };
    const failing = createWorkspaceService({
      store,
      clock: { nowIso: () => NOW },
      ids: { newId: () => 'ws-2' },
      prepareSyncCredentialCleanup: async () => cleanup,
    });
    await expect(failing.deleteAllData()).rejects.toThrow('clear failed');
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('clearAllData 在清空成功后执行清理，清空失败时不执行', async () => {
    const { store, events, prepare } = makeWorkspace();
    const backup = fakeBackup();
    const data = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      prepareSyncCredentialCleanup: prepare,
    });

    await data.clearAllData();
    expect(events).toEqual(['prepare', 'clear', 'cleanup']);

    events.length = 0;
    const cleanup = vi.fn(async () => undefined);
    store.clearAll = async () => {
      events.push('clear');
      throw new Error('clear failed');
    };
    const failing = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      prepareSyncCredentialCleanup: async () => cleanup,
    });
    await expect(failing.clearAllData()).rejects.toThrow('clear failed');
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('restoreBackup 仅在恢复成功后执行清理；无效备份或恢复失败不执行', async () => {
    const { store, events, prepare } = makeWorkspace();
    let failImport = false;
    const backup = fakeBackup(async () => {
      events.push('import');
      if (failImport) throw new Error('bad backup');
    });
    const data = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      prepareSyncCredentialCleanup: prepare,
    });

    await data.restoreBackup(validBackupJson);
    expect(events).toEqual(['prepare', 'import', 'cleanup']);

    events.length = 0;
    const cleanup = vi.fn(async () => undefined);
    failImport = true;
    const failing = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      prepareSyncCredentialCleanup: async () => cleanup,
    });
    await expect(failing.restoreBackup(validBackupJson)).rejects.toThrow('bad backup');
    expect(events).toEqual(['import']);
    expect(cleanup).not.toHaveBeenCalled();

    events.length = 0;
    await expect(failing.restoreBackup('not json')).rejects.toThrow('备份文件不是有效的 JSON');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
  });
});
