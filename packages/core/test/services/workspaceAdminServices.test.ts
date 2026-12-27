import { describe, expect, it, vi } from 'vitest';

import type {
  MemberView,
  Plan,
  WorkspaceBackupPort,
  WorkspaceStore,
} from '../../src/index.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';
import type { WorkspaceOperatorBinding } from '../../src/services/operatorContext.js';
import {
  createDataService,
  createWorkspaceService,
} from '../../src/services/workspaceAdminServices.js';

const NOW = '2026-05-01T00:00:00.000Z';
const validBackupJson = JSON.stringify({
  format: 'tripatlas-local-backup',
  formatVersion: 2,
  tables: {
    meta: [],
    plans: [],
    plan_members: [],
    plan_member_accounts: [],
    itinerary_versions: [],
    expenses: [],
    drafts: [],
    templates: [],
    ai_configs: [],
    ai_jobs: [],
    attachments: [],
  },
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
    const prepareAfterFailure = vi.fn(async () => cleanup);
    failImport = true;
    const failing = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      prepareSyncCredentialCleanup: prepareAfterFailure,
    });
    await expect(failing.restoreBackup(validBackupJson)).rejects.toThrow('bad backup');
    expect(events).toEqual(['import']);
    expect(prepareAfterFailure).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();

    events.length = 0;
    await expect(failing.restoreBackup('not json')).rejects.toMatchObject({
      code: 'VALIDATION',
      message: '备份文件不是有效的 JSON',
    });
    const missingTable = JSON.parse(validBackupJson) as { tables: Record<string, unknown> };
    delete missingTable.tables['attachments'];
    await expect(failing.restoreBackup(JSON.stringify(missingTable))).rejects.toMatchObject({
      code: 'VALIDATION',
      message: '备份文件缺少必需数据表：attachments',
    });
    expect(events).toEqual([]);
    expect(prepareAfterFailure).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

const importTripJson = JSON.stringify({
  v: 1,
  title: '导入行程',
  places: {
    sight: { name: '西湖', type: 'spot', city: '杭州' },
    home: { name: '上海', type: 'city', city: '上海' },
  },
  days: [
    {
      title: '第一天',
      steps: [
        {
          id: 'd1-1',
          place: 'sight',
          do: '游览西湖',
          move: { mode: 'rail', how: '高铁 上海→杭州', duration_min: 60 },
        },
        {
          id: 'd1-2',
          place: 'home',
          do: '返程',
          move: { mode: 'rail', how: '高铁 杭州→上海', duration_min: 60 },
        },
      ],
    },
  ],
});

async function seedPlan(store: WorkspaceStore, planId = 'p1') {
  const plan: Plan = {
    id: planId,
    title: `计划 ${planId}`,
    origin: '上海',
    destinations: ['杭州'],
    travelers: 1,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: NOW,
    updated_at: NOW,
    revision: 0,
  };
  const base: Pick<MemberView, 'planId' | 'contactType' | 'joinedAt' | 'status'> = {
    planId,
    contactType: 'none',
    joinedAt: NOW,
    status: 'active',
  };
  const members: MemberView[] = [
    { ...base, id: `${planId}-owner`, userId: 'local-owner', displayName: '拥有者', role: 'owner', seq: 1 },
    { ...base, id: `${planId}-admin`, displayName: '管理员', role: 'admin', seq: 2 },
    { ...base, id: `${planId}-part`, displayName: '参与', role: 'participant', seq: 3 },
  ];
  await store.plans.insert(plan);
  for (const member of members) await store.members.insert(member);
  return { plan, members };
}

async function makeAdminHarness() {
  const workspaceBase = makeWorkspace();
  const seeded = await seedPlan(workspaceBase.store);
  let binding: WorkspaceOperatorBinding = { state: 'unbound' };
  const setBinding = (next: WorkspaceOperatorBinding): void => {
    binding = next;
  };
  const operatorBinding = (): WorkspaceOperatorBinding => binding;
  const saveVersion = vi.fn(async () => ({ id: 'imported-version' }) as never);
  const clock = { nowIso: () => NOW };
  const data = createDataService({
    store: workspaceBase.store,
    clock,
    itinerary: { saveVersion } as never,
    backup: fakeBackup(async () => {
      workspaceBase.events.push('import');
    }),
    operatorBinding,
    prepareSyncCredentialCleanup: workspaceBase.prepare,
  });
  const workspace = createWorkspaceService({
    store: workspaceBase.store,
    clock,
    ids: { newId: () => 'ws-1' },
    operatorBinding,
    prepareSyncCredentialCleanup: workspaceBase.prepare,
  });
  return { ...workspaceBase, ...seeded, setBinding, operatorBinding, saveVersion, data, workspace };
}

const workspaceOperations = [
  {
    label: 'workspace.deleteAllData',
    action: 'workspace:delete',
    events: ['prepare', 'clear', 'cleanup'],
    run: (h: Awaited<ReturnType<typeof makeAdminHarness>>) => h.workspace.deleteAllData(),
  },
  {
    label: 'data.clearAllData',
    action: 'workspace:delete',
    events: ['prepare', 'clear', 'cleanup'],
    run: (h: Awaited<ReturnType<typeof makeAdminHarness>>) => h.data.clearAllData(),
  },
  {
    label: 'data.restoreBackup',
    action: 'workspace:restore',
    events: ['prepare', 'import', 'cleanup'],
    run: (h: Awaited<ReturnType<typeof makeAdminHarness>>) => h.data.restoreBackup(validBackupJson),
  },
] as const;

describe('导入、清空与恢复的操作者授权', () => {
  it('importIntoPlan 按 itinerary:write 能力校验，只读或未映射账号不可导入', async () => {
    const h = await makeAdminHarness();

    await h.data.importIntoPlan('p1', importTripJson);
    expect(h.saveVersion).toHaveBeenCalledTimes(1);

    h.setBinding({ state: 'bound', accountId: 'acct-admin', memberIdByPlan: { p1: 'p1-admin' } });
    await h.data.importIntoPlan('p1', importTripJson);
    expect(h.saveVersion).toHaveBeenCalledTimes(2);

    h.setBinding({ state: 'bound', accountId: 'acct-owner', memberIdByPlan: { p1: 'p1-owner' } });
    await h.data.importIntoPlan('p1', importTripJson);
    expect(h.saveVersion).toHaveBeenCalledTimes(3);

    h.setBinding({ state: 'bound', accountId: 'acct-part', memberIdByPlan: { p1: 'p1-part' } });
    await expect(h.data.importIntoPlan('p1', importTripJson)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: {
        reason: 'operator_action_denied',
        action: 'itinerary:write',
        role: 'participant',
        bindingState: 'bound',
        readOnly: false,
      },
    });

    h.setBinding({
      state: 'bound',
      accountId: 'acct-owner',
      readOnly: true,
      memberIdByPlan: { p1: 'p1-owner' },
    });
    await expect(h.data.importIntoPlan('p1', importTripJson)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: {
        reason: 'operator_action_denied',
        action: 'itinerary:write',
        role: 'owner',
        readOnly: true,
      },
    });

    h.setBinding({ state: 'bound', accountId: 'acct-other', memberIdByPlan: { p1: 'p1-missing' } });
    await expect(h.data.importIntoPlan('p1', importTripJson)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'plan_not_visible', bindingState: 'bound' },
    });

    h.setBinding({ state: 'bound', accountId: 'acct-empty', memberIdByPlan: {} });
    await expect(h.data.importIntoPlan('p1', importTripJson)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'plan_not_visible', bindingState: 'bound' },
    });

    expect(h.saveVersion).toHaveBeenCalledTimes(3);
  });

  it('清空/删除与恢复要求 owner，非 owner/只读/缺少账号时拒绝且不触发清理', async () => {
    for (const operation of workspaceOperations) {
      const h = await makeAdminHarness();

      h.setBinding({ state: 'bound', accountId: 'acct-part', memberIdByPlan: { p1: 'p1-part' } });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'workspace_owner_required',
          action: operation.action,
          planId: 'p1',
          role: 'participant',
        },
      });

      h.setBinding({ state: 'bound', accountId: 'acct-admin', memberIdByPlan: { p1: 'p1-admin' } });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'workspace_owner_required',
          action: operation.action,
          planId: 'p1',
          role: 'admin',
        },
      });

      h.setBinding({
        state: 'bound',
        accountId: 'acct-owner',
        readOnly: true,
        memberIdByPlan: { p1: 'p1-owner' },
      });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'operator_action_denied',
          action: operation.action,
          readOnly: true,
          bindingState: 'bound',
        },
      });

      h.setBinding({ state: 'bound', accountId: null, memberIdByPlan: { p1: 'p1-owner' } });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'workspace_owner_required', action: operation.action, role: null },
      });

      h.setBinding({ state: 'bound', accountId: 'acct-unmapped', memberIdByPlan: {} });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'workspace_owner_required',
          action: operation.action,
          planId: 'p1',
          role: null,
        },
      });

      expect(h.events).toEqual([]);
      expect(h.prepare).not.toHaveBeenCalled();

      h.setBinding({ state: 'unbound', readOnly: true });
      await expect(operation.run(h)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'operator_action_denied',
          action: operation.action,
          readOnly: true,
          bindingState: 'unbound',
        },
      });
      expect(h.events).toEqual([]);

      h.setBinding({ state: 'unbound', readOnly: false });
      await operation.run(h);
      expect(h.events).toEqual([...operation.events]);
      expect(h.prepare).toHaveBeenCalledTimes(1);
    }
  });

  it('绑定 owner 允许操作；共享副本不阻止清理，自有计划角色不足时拒绝', async () => {
    for (const operation of workspaceOperations) {
      const ownerHarness = await makeAdminHarness();
      ownerHarness.setBinding({
        state: 'bound',
        accountId: 'acct-owner',
        memberIdByPlan: { p1: 'p1-owner' },
      });
      await operation.run(ownerHarness);
      expect(ownerHarness.events).toEqual([...operation.events]);

      const sharedHarness = await makeAdminHarness();
      await seedPlan(sharedHarness.store, 'p2');
      sharedHarness.setBinding({
        state: 'bound',
        accountId: 'acct-owner',
        memberIdByPlan: { p1: 'p1-owner' },
        sharedMemberIdByPlan: { p2: 'p2-part' },
      });
      await operation.run(sharedHarness);
      expect(sharedHarness.events).toEqual([...operation.events]);

      const mixedHarness = await makeAdminHarness();
      await seedPlan(mixedHarness.store, 'p2');
      mixedHarness.setBinding({
        state: 'bound',
        accountId: 'acct-owner',
        memberIdByPlan: { p1: 'p1-owner', p2: 'p2-part' },
      });
      await expect(operation.run(mixedHarness)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: {
          reason: 'workspace_owner_required',
          action: operation.action,
          planId: 'p2',
          role: 'participant',
        },
      });
      expect(mixedHarness.events).toEqual([]);
    }
  });
});
