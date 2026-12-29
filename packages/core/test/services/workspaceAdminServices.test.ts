import { describe, expect, it, vi } from 'vitest';
import { AppError, createWorkspaceApp, type WorkspaceAppDeps } from '../../src/index.js';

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
  const clear = vi.fn(async () => {
    events.push('clear');
    await store.clearAll();
  });
  return { store, events, workspaceReset: { clear } };
}

describe('本地清空与恢复的提交状态', () => {
  it('deleteAllData 将空间信息交给清空端口同次提交，且透传收尾状态', async () => {
    const { store, workspaceReset } = makeWorkspace();
    let saved: string | null = null;
    store.meta.get = async () => saved;
    store.meta.set = async (_key, value) => { saved = value; };
    const workspace = createWorkspaceService({
      store,
      clock: { nowIso: () => NOW },
      ids: { newId: () => 'ws-1' },
      workspaceReset,
    });

    await workspace.rename('原空间');
    await workspace.deleteAllData();
    expect(workspaceReset.clear).toHaveBeenCalledWith({
      id: 'ws-1', name: '原空间', mode: 'local', createdAt: NOW,
    });
    const pending = new AppError('WORKSPACE_COMMITTED_PENDING', '收尾未完成');
    workspaceReset.clear.mockRejectedValueOnce(pending);
    await expect(workspace.deleteAllData()).rejects.toBe(pending);
  });

  it('clearAllData 不保留空间信息，且区分端口提交前错误与已提交待收尾', async () => {
    const { store, workspaceReset } = makeWorkspace();
    const backup = fakeBackup();
    const data = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup,
      workspaceReset,
    });

    await data.clearAllData();
    expect(workspaceReset.clear).toHaveBeenCalledWith(undefined);
    const failed = new Error('数据库写入失败');
    const pending = new AppError('WORKSPACE_COMMITTED_PENDING', '收尾未完成');
    workspaceReset.clear.mockRejectedValueOnce(failed).mockRejectedValueOnce(pending);
    await expect(data.clearAllData()).rejects.toBe(failed);
    await expect(data.clearAllData()).rejects.toBe(pending);
  });

  it('restoreBackup 拒绝无效快照并透传数据端口提交前与提交后的错误', async () => {
    const { store, workspaceReset } = makeWorkspace();
    const importSnapshot = vi.fn(async () => ({ restored: true as const, plans: 0, expenses: 0, versions: 0 }));
    const data = createDataService({
      store,
      clock: { nowIso: () => NOW },
      itinerary: {} as never,
      backup: { ...fakeBackup(), importSnapshot },
      workspaceReset,
    });

    await expect(data.restoreBackup('not json')).rejects.toMatchObject({
      code: 'VALIDATION',
      message: '备份文件不是有效的 JSON',
    });
    const missingTable = JSON.parse(validBackupJson) as { tables: Record<string, unknown> };
    delete missingTable.tables['attachments'];
    await expect(data.restoreBackup(JSON.stringify(missingTable))).rejects.toMatchObject({
      code: 'VALIDATION',
      message: '备份文件缺少必需数据表：attachments',
    });
    expect(importSnapshot).not.toHaveBeenCalled();
    const failed = new Error('数据库导入失败');
    const pending = new AppError('WORKSPACE_COMMITTED_PENDING', '收尾未完成');
    importSnapshot.mockRejectedValueOnce(failed).mockRejectedValueOnce(pending);
    await expect(data.restoreBackup(validBackupJson)).rejects.toBe(failed);
    await expect(data.restoreBackup(validBackupJson)).rejects.toBe(pending);
    await expect(data.restoreBackup(validBackupJson)).resolves.toMatchObject({ restored: true });
    expect(workspaceReset.clear).not.toHaveBeenCalled();
  });
});

describe('WorkspaceApp 的旧凭证清理端口兼容', () => {
  function legacyHarness(overrides: Partial<WorkspaceAppDeps> = {}) {
    const store = createMemoryWorkspaceStore();
    const cleanup = vi.fn(async () => undefined);
    const prepare = vi.fn(async () => cleanup);
    const importSnapshot = vi.fn(async () => ({ restored: true as const, plans: 1, expenses: 0, versions: 0 }));
    const app = createWorkspaceApp({
      store,
      clock: { nowIso: () => NOW },
      ids: { newId: () => 'space' },
      secrets: { async get() { return null; }, async set() {}, async remove() {} },
      transport: { async send() { throw new Error('未配置测试 AI'); } },
      backup: { ...fakeBackup(), importSnapshot },
      prepareSyncCredentialCleanup: prepare,
      ...overrides,
    });
    return { app, store, prepare, cleanup, importSnapshot };
  }

  it('恢复不清理无效备份和提交前失败；提交后错误仍执行旧清理并保留阶段', async () => {
    const h = legacyHarness();
    const before = new Error('提交前失败');
    const after = new AppError('WORKSPACE_COMMITTED_PENDING', '数据已替换，请重新打开应用');
    h.importSnapshot.mockRejectedValueOnce(before).mockRejectedValueOnce(after);
    await expect(h.app.data.restoreBackup('无效')).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(h.prepare).not.toHaveBeenCalled();
    await expect(h.app.data.restoreBackup(validBackupJson)).rejects.toBe(before);
    expect(h.cleanup).not.toHaveBeenCalled();
    await expect(h.app.data.restoreBackup(validBackupJson)).rejects.toBe(after);
    expect(h.cleanup).toHaveBeenCalledTimes(1);
    h.cleanup.mockRejectedValueOnce(new Error('凭证清理失败'));
    await expect(h.app.data.restoreBackup(validBackupJson)).rejects.toMatchObject({
      code: 'WORKSPACE_COMMITTED_PENDING', message: /已替换.*重新打开应用/,
    });
    await expect(h.app.data.restoreBackup(validBackupJson)).resolves.toMatchObject({ restored: true, plans: 1 });
    expect(h.cleanup).toHaveBeenCalledTimes(3);
  });

  it.each(['clear', 'delete'] as const)('%s 仅在提交后执行旧清理，即使附件失败也有状态提示', async (method) => {
    const events: string[] = [];
    const files: NonNullable<WorkspaceAppDeps['files']> = {
      async listIds() { return ['old-file']; }, async get() { return null; }, async put() {},
      async delete() { events.push('attachment'); throw new Error('附件删除失败'); },
    };
    const h = legacyHarness({ files });
    const run = method === 'clear' ? h.app.data.clearAllData : h.app.workspace.deleteAllData;
    const baseClear = h.store.clearAll;
    const failure = new Error('清空事务失败');
    h.store.clearAll = vi.fn().mockRejectedValueOnce(failure).mockImplementation(async () => {
      events.push('commit');
      await baseClear();
    });
    h.prepare.mockImplementation(async () => { events.push('prepare'); return h.cleanup; });
    h.cleanup.mockImplementation(async () => { events.push('cleanup'); });
    await expect(run()).rejects.toBe(failure);
    expect(events).toEqual(['prepare']);
    events.length = 0;
    await expect(run()).rejects.toMatchObject({ code: 'WORKSPACE_COMMITTED_PENDING', message: /已清空.*重新打开应用/ });
    expect(events).toEqual(['prepare', 'commit', 'attachment', 'cleanup']);
  });

  it('注入持久清空端口时三个入口都不会再走旧闭包', async () => {
    const clear = vi.fn(async () => undefined);
    const h = legacyHarness({ workspaceReset: { clear } });
    await h.app.data.clearAllData();
    await h.app.workspace.deleteAllData();
    await h.app.data.restoreBackup(validBackupJson);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(h.importSnapshot).toHaveBeenCalledTimes(1);
    expect(h.prepare).not.toHaveBeenCalled();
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
    workspaceReset: workspaceBase.workspaceReset,
  });
  const workspace = createWorkspaceService({
    store: workspaceBase.store,
    clock,
    ids: { newId: () => 'ws-1' },
    operatorBinding,
    workspaceReset: workspaceBase.workspaceReset,
  });
  return { ...workspaceBase, ...seeded, setBinding, operatorBinding, saveVersion, data, workspace };
}

const workspaceOperations = [
  {
    label: 'workspace.deleteAllData',
    action: 'workspace:delete',
    events: ['clear'],
    run: (h: Awaited<ReturnType<typeof makeAdminHarness>>) => h.workspace.deleteAllData(),
  },
  {
    label: 'data.clearAllData',
    action: 'workspace:delete',
    events: ['clear'],
    run: (h: Awaited<ReturnType<typeof makeAdminHarness>>) => h.data.clearAllData(),
  },
  {
    label: 'data.restoreBackup',
    action: 'workspace:restore',
    events: ['import'],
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
