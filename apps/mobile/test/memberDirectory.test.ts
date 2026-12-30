import { createCapabilityProfile, createWorkspaceApp, type SyncTransportRequest } from '@tripatlas/core';
import {
  createMemoryAttachmentFileStore, createSqliteBackupPort, createSqliteSyncedWorkspaceStore,
  LOCAL_MIGRATIONS, migrate,
} from '@tripatlas/local-data';
import { createNodeSqliteDriver } from '@tripatlas/local-data/node';
import { expect, it, vi } from 'vitest';

import { composeOnlineServices, createRemoteOnlineServices } from '../src/remoteOnlineServices.js';
import { createLocalUiServices } from '../src/sharedServices.js';

it('团队读取补全绑定 owner 的成员类型，默认本地读取不联网，离线重开仍可编辑匿名成员', async () => {
  const driver = createNodeSqliteDriver(':memory:');
  const now = '2026-05-01T00:00:00.000Z';
  try {
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS);
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', 'lib', 'owner-fixture', 'instance', 1, 1, 'replica', ?, ?, 0)`, [now, now],
    );
    const store = createSqliteSyncedWorkspaceStore(driver, { now: () => now });
    const files = createMemoryAttachmentFileStore();
    const backup = createSqliteBackupPort(driver, () => now, files);
    let id = 0;
    const createLocal = () => createLocalUiServices({ store, app: createWorkspaceApp({
      store, clock: { nowIso: () => now }, ids: { newId: () => `local-${++id}` },
      transport: { async send() { throw new Error('AI not used'); } }, backup, files,
      secrets: { async get() { return null; }, async set() {}, async remove() {} },
    }) });
    const local = createLocal();
    const { id: planId } = await local.plans.createPlan({
      title: '样例计划', origin: '上海', destinations: ['杭州'], travelers: 4, preferences: [],
    });
    await local.members.addAnonymousMember(planId, { displayName: '本机匿名' });

    // owner 个人库回放只物化成员档案；本地两个拉取成员都没有账号 ID。
    for (const [memberId, displayName, seq] of [['invitee', '受邀乙', 3], ['remote-anon', '匿名丙', 4]] as const) {
      await driver.execute(
        `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status)
         VALUES (?, ?, 'participant', ?, ?, ?, 'active')`, [planId, memberId, displayName, now, seq],
      );
    }

    let active = true;
    let fail = false;
    let releaseDirectory!: () => void;
    const pauseDirectory = new Promise<void>((resolve) => { releaseDirectory = resolve; });
    const send = vi.fn(async (request: SyncTransportRequest) => {
      if (fail) throw new Error('network offline');
      if (request.method === 'PATCH') return { status: 200, json: {} };
      await pauseDirectory;
      return { status: 200, json: [
        { plan_id: planId, id: 'invitee', is_anonymous: false, role: 'admin', user_id: 'other-fixture', contact: 'email' },
        { plan_id: planId, id: 'remote-anon', is_anonymous: true },
        { plan_id: planId, id: 'not-pulled', is_anonymous: false },
      ] };
    });
    const remote = createRemoteOnlineServices({ transport: { send }, getSnapshot: () => ({
      capabilities: createCapabilityProfile('local'), manifest: null, bound: true, remoteActive: active, error: null,
      session: { token: 'fixture-session', user: {
        id: 'owner-fixture', email: 'owner@example.test', display_name: '拥有者',
        platform_role: 'user', status: 'active', created_at: now,
      } },
    }) });
    const composed = composeOnlineServices(local, remote, () => active);
    const teamOptions = { refreshAccountDirectory: true };
    const before = await composed.members.listMembers(planId);
    expect(before).toHaveLength(4);
    expect(before.find((member) => member.id === 'invitee')?.is_anonymous).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await expect(composed.members.updateAnonymousMember(planId, 'invitee', { displayName: '不可写' })).rejects.toMatchObject({ status: 403 });
    await expect(composed.members.removeAnonymousMember(planId, 'invitee')).rejects.toMatchObject({ status: 403 });

    fail = true;
    await expect(composed.members.listMembers(planId, teamOptions)).resolves.toEqual(before);
    fail = false;
    const teamRead = composed.members.listMembers(planId, teamOptions);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await expect(composed.members.listMembers(planId)).resolves.toEqual(before);
    expect(send).toHaveBeenCalledTimes(2);
    releaseDirectory();
    const online = await teamRead;
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'GET', path: `/api/plans/${planId}/members`, auth: 'session' }));
    expect(online.map((member) => member.id)).toEqual(before.map((member) => member.id));
    expect(online.find((member) => member.id === 'invitee')).toMatchObject({
      user_id: '', display_name: '受邀乙', contact: 'none', role: 'participant', is_anonymous: false,
    });
    expect(online.filter((member) => member.is_anonymous).map((member) => member.display_name)).toEqual(['本机匿名', '匿名丙']);
    await composed.members.updateMemberRole(planId, 'invitee', 'admin');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'PATCH', path: `/api/plans/${planId}/members/invitee`, json: { role: 'admin' } }));

    fail = true;
    await expect(composed.members.listMembers(planId, teamOptions)).resolves.toEqual(online);
    active = false;
    send.mockClear();
    const reopened = composeOnlineServices(createLocal(), remote, () => active);
    await expect(reopened.members.listMembers(planId, teamOptions)).resolves.toEqual(online);
    await reopened.members.updateAnonymousMember(planId, 'remote-anon', { displayName: '离线改名' });
    await expect(reopened.members.removeMember(planId, 'invitee')).rejects.toMatchObject({ status: 403 });
    expect(send).not.toHaveBeenCalled();
    expect((await reopened.members.listMembers(planId)).find((member) => member.id === 'remote-anon'))
      .toMatchObject({ display_name: '离线改名', is_anonymous: true });
    const snapshot = await backup.exportSnapshot();
    expect(snapshot.tables.meta).not.toContainEqual(expect.objectContaining({
      value: expect.stringContaining('remote-anon'),
    }));

    await driver.execute("UPDATE sync_binding SET state = 'unbound' WHERE id = 1");
    active = true;
    send.mockClear();
    const unbound = await reopened.members.listMembers(planId, teamOptions);
    expect(unbound.find((member) => member.id === 'remote-anon')?.is_anonymous).toBe(true);
    expect(send).not.toHaveBeenCalled();
  } finally {
    await driver.close();
  }
});
