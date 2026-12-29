import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceApp, encodeBase64, type SyncCredentialScope } from '@tripatlas/core';
import {
  createSpaceRegistry, createSqliteBackupPort, createSqliteMaintenanceCoordinator,
  createSqliteWorkspaceReset, createSqliteWorkspaceStore, LOCAL_MIGRATIONS, migrate,
} from '../src/index.js';
import { createNodeAttachmentFileStore, createNodeSqliteDriver } from '../src/nodeDriver.js';
import { createSequenceClock, InMemorySyncCredentialStore } from './support/syncDoubles.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const oldBytes = new Uint8Array([1, 2, 3]);
const newBytes = new Uint8Array([4, 5, 6]);
const oldTitle = '原计划';
const newTitle = '替换后的计划';
const instanceId = 'local-fixture';
const accountId = 'owner-fixture';
const oldLibrary = 'original-library';

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-reset-'));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const clock = createSequenceClock();
  const credentials = new InMemorySyncCredentialStore();
  const clearCredentials = vi.spyOn(credentials, 'clearSyncCredentials');
  const rawRegistry = createNodeSqliteDriver(join(dir, 'registry.db'));
  cleanups.push(() => rawRegistry.close());
  await rawRegistry.open();
  let spaceSeq = 0;
  const registry = createSpaceRegistry(rawRegistry, clock, () => `space-fixture-${++spaceSeq}`);
  const defaultSpace = await registry.ensureDefaultSpace();
  const space = await registry.createSpace('操作空间');
  const scope = { instanceId, accountId, spaceId: space.id };
  const otherSpaceScope = { instanceId, accountId };
  const otherAccountScope = { ...scope, accountId: 'another-account' };
  const seedCredential = async (target: SyncCredentialScope, deviceId: string) => {
    const issuedAt = clock.nowIso();
    await credentials.write({ scope: target, deviceId, token: `fixture-device-${deviceId}`, label: '测试设备', issuedAt, state: 'active' });
    await credentials.writeSession({ scope: target, accountId: target.accountId, sessionToken: `fixture-session-${deviceId}`, issuedAt });
  };
  await seedCredential(scope, 'old-device');
  await seedCredential(otherSpaceScope, 'other-space-device');
  await seedCredential(otherAccountScope, 'other-account-device');
  await registry.claim({ spaceId: defaultSpace.id, instanceId, accountId: 'another-account', libraryId: 'other-library' });
  await registry.claim({ spaceId: space.id, instanceId, accountId, libraryId: oldLibrary });
  const releaseMatching = vi.spyOn(registry, 'releaseMatching');
  const otherFiles = createNodeAttachmentFileStore(join(dir, 'other-attachments'));
  await otherFiles.put('old-file', oldBytes);
  let seq = 0;
  let failDelete = false;
  async function open() {
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    cleanups.push(() => driver.close());
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS);
    const rawFiles = createNodeAttachmentFileStore(join(dir, 'attachments'));
    const files = { ...rawFiles, async delete(id: string) {
      if (failDelete && id === 'old-file') throw new Error('附件删除故障注入');
      await rawFiles.delete(id);
    } };
    const workspaceReset = createSqliteWorkspaceReset({
      driver, files, clock, credentials, instanceId, spaceId: space.id, deviceBindingRegistry: registry,
    });
    const store = createSqliteWorkspaceStore(driver);
    const backup = createSqliteBackupPort(driver, clock.nowIso, files, workspaceReset);
    const app = createWorkspaceApp({
      store, files, backup, workspaceReset, clock, ids: { newId: () => `test-id-${++seq}` },
      secrets: { async get() { return null; }, async set() {}, async remove() {} },
      transport: { async send() { throw new Error('未配置测试 AI'); } },
      maintenance: createSqliteMaintenanceCoordinator(driver),
    });
    const binding = async () => (await driver.query('SELECT state, binding_generation, library_id FROM sync_binding'))[0];
    return { driver, files, app, store, workspaceReset, backup, binding };
  }
  const first = await open();
  await first.app.workspace.rename('原空间');
  const plan = await first.app.plans.create({
    title: oldTitle, origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
  });
  await first.store.attachments.insert({
    id: 'old-file', planId: plan.id, fileName: 'old.txt', mimeType: 'text/plain', byteSize: 3, createdAt: clock.nowIso(),
  });
  await first.files.put('old-file', oldBytes);
  const snapshot = await first.backup.exportSnapshot();
  const backupPlan = snapshot.tables['plans']?.[0];
  const oldAttachment = snapshot.tables['attachments']?.[0];
  if (!backupPlan || !oldAttachment) throw new Error('测试备份缺少计划或附件');
  backupPlan['title'] = newTitle;
  snapshot.tables.attachments = [{ ...oldAttachment, id: 'new-file', file_name: 'new.txt', sha256: null }];
  snapshot.files = { 'new-file': encodeBase64(newBytes) };
  await first.driver.execute(
    `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation, replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', ?, ?, ?, 1, 5, 'replica-fixture', ?, ?, 0)`,
    [oldLibrary, accountId, instanceId, clock.nowIso(), clock.nowIso()],
  );
  const members = await first.store.members.listByPlan(plan.id);
  const owner = members.find((member) => member.role === 'owner')!;
  await first.store.members.update({ ...owner, userId: accountId });
  await first.driver.execute(
    'INSERT INTO sync_member_links (plan_id, account_id, member_id) VALUES (?, ?, ?)',
    [plan.id, accountId, owner.id],
  );
  const assertOtherTargets = async () => {
    expect(await otherFiles.get('old-file')).toEqual(oldBytes);
    expect(await credentials.read(otherSpaceScope)).toMatchObject({ deviceId: 'other-space-device' });
    expect(await credentials.readSession(otherSpaceScope)).not.toBeNull();
    expect(await credentials.read(otherAccountScope)).toMatchObject({ deviceId: 'other-account-device' });
    expect(await credentials.readSession(otherAccountScope)).not.toBeNull();
    expect(await registry.getBinding(defaultSpace.id)).toMatchObject({ libraryId: 'other-library' });
  };
  return { first, open, registry, releaseMatching, credentials, clearCredentials, scope, space, plan, seedCredential, snapshot,
    setDeleteFailure: (value: boolean) => { failDelete = value; }, assertOtherTargets };
}

describe('工作空间恢复及清空的持久收尾', () => {
  it('提交前事务回滚且重启两次都保留原数据、附件、凭证与注册表绑定', async () => {
    const h = await setup();
    await h.first.driver.execute(`CREATE TRIGGER abort_reset BEFORE INSERT ON workspace_reset_cleanup
      BEGIN SELECT RAISE(ABORT, '提交前故障注入'); END`);
    await expect(h.first.app.data.restoreBackup(JSON.stringify(h.snapshot))).rejects.toThrow('提交前故障注入');
    await h.first.driver.close();
    for (let reboot = 0; reboot < 2; reboot += 1) {
      const next = await h.open();
      expect(await next.workspaceReset.resume()).toBe(false);
      expect(await next.store.plans.findById(h.plan.id)).toMatchObject({ title: oldTitle });
      expect(await next.files.listIds()).toEqual(['old-file']);
      expect(await next.files.get('old-file')).toEqual(oldBytes);
      expect(await next.binding()).toEqual({ state: 'bound', binding_generation: 5, library_id: oldLibrary });
      expect(await h.credentials.read(h.scope)).toMatchObject({ deviceId: 'old-device' });
      expect(await h.credentials.readSession(h.scope)).not.toBeNull();
      expect(await h.registry.getBinding(h.space.id)).toMatchObject({ libraryId: oldLibrary });
      await h.assertOtherTargets();
      await next.driver.close();
    }
    expect(h.clearCredentials).not.toHaveBeenCalled();
    expect(h.releaseMatching).not.toHaveBeenCalled();
  });

  it.each(['restore', 'clear', 'delete'] as const)('%s 提交后附件删除失败，凭证独立清理，重启两次不重复提交', async (operation) => {
    const h = await setup();
    const originalSpace = await h.first.app.workspace.info();
    const run = (opened = h.first) => operation === 'restore'
      ? opened.app.data.restoreBackup(JSON.stringify(h.snapshot))
      : operation === 'delete' ? opened.app.workspace.deleteAllData() : opened.app.data.clearAllData();
    h.setDeleteFailure(true);
    await expect(run()).rejects.toMatchObject({
      code: 'WORKSPACE_COMMITTED_PENDING',
      message: operation === 'restore' ? /已替换.*重新打开应用.*无需再次导入/ : /已清空.*重新打开应用.*无需再次清空/,
    });
    await expect(run()).rejects.toMatchObject({ code: 'WORKSPACE_COMMITTED_PENDING' });
    expect(await h.first.binding()).toEqual({ state: 'unbound', binding_generation: 6, library_id: null });
    expect(await h.first.files.get('old-file')).toEqual(oldBytes);
    expect(await h.credentials.read(h.scope)).toBeNull();
    expect(await h.credentials.readSession(h.scope)).toBeNull();
    expect(await h.registry.getBinding(h.space.id)).toBeNull();
    await h.first.driver.close();
    h.setDeleteFailure(false);
    for (let reboot = 0; reboot < 2; reboot += 1) {
      const next = await h.open();
      expect(await next.workspaceReset.resume()).toBe(reboot === 0);
      expect(await next.binding()).toEqual({ state: 'unbound', binding_generation: 6, library_id: null });
      expect(await next.files.listIds()).toEqual(operation === 'restore' ? ['new-file'] : []);
      if (operation === 'restore') {
        expect(await next.files.get('new-file')).toEqual(newBytes);
        expect(await next.store.plans.findById(h.plan.id)).toMatchObject({ title: newTitle });
      } else {
        expect(await next.store.plans.list(true)).toEqual([]);
        if (operation === 'delete') {
          expect(await next.app.workspace.info()).toMatchObject({ id: originalSpace.id, name: originalSpace.name });
        } else {
          expect(await next.store.meta.get('workspace')).toBeNull();
        }
      }
      expect(await h.credentials.read(h.scope)).toBeNull();
      expect(await h.registry.getBinding(h.space.id)).toBeNull();
      const exported = await next.backup.exportSnapshot();
      expect(exported.tables).not.toHaveProperty('workspace_reset_cleanup');
      expect(exported.tables).not.toHaveProperty('attachment_restore_journal');
      await h.assertOtherTargets();
      await next.driver.close();
    }
    expect(h.clearCredentials).toHaveBeenCalledExactlyOnceWith(h.scope);
    expect(h.releaseMatching).toHaveBeenCalledTimes(1);
  });

  it('凭证首次部分删除异常、随后注册表异常，两次启动按进度续做且不重新导入', async () => {
    const h = await setup();
    h.clearCredentials.mockImplementationOnce(async () => {
      // 模拟安全存储先删了一部分，再回报错误。
      const savedSession = await h.credentials.readSession(h.scope);
      await InMemorySyncCredentialStore.prototype.clearSyncCredentials.call(h.credentials, h.scope);
      if (savedSession) await h.credentials.writeSession(savedSession);
      throw new Error('fixture-secret-external-error');
    });
    h.releaseMatching.mockRejectedValueOnce(new Error('注册表写入失败'));
    const json = JSON.stringify(h.snapshot);
    const pending = { code: 'WORKSPACE_COMMITTED_PENDING', message: /已替换.*重新打开应用/ };
    await expect(h.first.app.data.restoreBackup(json)).rejects.toMatchObject(pending);
    expect(await h.first.files.listIds()).toEqual(['new-file']);
    expect(await h.credentials.read(h.scope)).toBeNull();
    expect(await h.credentials.readSession(h.scope)).not.toBeNull();
    expect(await h.registry.getBinding(h.space.id)).toMatchObject({ libraryId: oldLibrary });
    const journal = JSON.stringify(await h.first.driver.query('SELECT * FROM workspace_reset_cleanup'));
    expect(journal).not.toMatch(/fixture-(device|session)-|fixture-secret-external-error/);
    await h.first.driver.close();
    const reboot1 = await h.open();
    await expect(reboot1.workspaceReset.resume()).rejects.toMatchObject(pending);
    expect(await reboot1.files.get('new-file')).toEqual(newBytes);
    expect(await h.credentials.read(h.scope)).toBeNull();
    expect(await h.credentials.readSession(h.scope)).toBeNull();
    expect(await h.registry.getBinding(h.space.id)).toMatchObject({ libraryId: oldLibrary });
    await reboot1.driver.close();
    const reboot2 = await h.open();
    expect(await reboot2.workspaceReset.resume()).toBe(true);
    expect(await reboot2.binding()).toEqual({ state: 'unbound', binding_generation: 6, library_id: null });
    expect(await reboot2.store.plans.findById(h.plan.id)).toMatchObject({ title: newTitle });
    expect(await h.registry.getBinding(h.space.id)).toBeNull();
    expect(h.clearCredentials.mock.calls).toEqual([[h.scope], [h.scope]]);
    expect(h.releaseMatching).toHaveBeenCalledTimes(2);
    await h.assertOtherTargets();
  });

  it.each(['绑定代次变化', '只有同作用域凭证被换发', '只有设备级注册表被换发'] as const)('重启不碰新绑定：%s', async (change) => {
    const h = await setup();
    h.clearCredentials.mockRejectedValueOnce(new Error('凭证清理故障注入'));
    await expect(h.first.app.data.clearAllData()).rejects.toMatchObject({ code: 'WORKSPACE_COMMITTED_PENDING' });
    if (change !== '只有设备级注册表被换发') await h.seedCredential(h.scope, 'new-device');
    if (change !== '只有同作用域凭证被换发') {
      await h.registry.claim({ spaceId: h.space.id, instanceId, accountId, libraryId: oldLibrary });
    }
    if (change === '绑定代次变化') {
      await h.first.driver.execute(
        `UPDATE sync_binding SET state = 'bound', binding_generation = 7, instance_id = ?, account_id = ?, library_id = ?`,
        [instanceId, accountId, oldLibrary],
      );
    }
    await h.first.driver.close();
    for (let reboot = 0; reboot < 2; reboot += 1) {
      const next = await h.open();
      expect(await next.workspaceReset.resume()).toBe(reboot === 0);
      expect(await h.credentials.read(h.scope)).toMatchObject({ deviceId: change === '只有设备级注册表被换发' ? 'old-device' : 'new-device' });
      expect(await h.credentials.readSession(h.scope)).not.toBeNull();
      if (change === '只有同作用域凭证被换发') {
        expect(await h.registry.getBinding(h.space.id)).toBeNull();
      } else {
        expect(await h.registry.getBinding(h.space.id)).toMatchObject({ libraryId: oldLibrary });
      }
      if (change === '绑定代次变化') expect(await next.binding()).toMatchObject({ state: 'bound', binding_generation: 7 });
      await next.driver.close();
      await h.assertOtherTargets();
    }
    expect(h.clearCredentials).toHaveBeenCalledExactlyOnceWith(h.scope);
  });
});
