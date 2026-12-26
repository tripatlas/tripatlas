import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  AppError,
  createWorkspaceApp,
  type AiTransport,
  type SecretStore,
} from '@tripatlas/core';

import {
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteOperatorBindingProvider,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { minimalTrip } from './support/tripV1.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-operator-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `op-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() { return { status: 200, bodyText: '{}' }; },
  };
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
    operatorBinding: createSqliteOperatorBindingProvider(driver),
  });
  const setBinding = async (accountId: string | null, readOnly = false) => {
    await driver.execute(
      `INSERT INTO sync_binding (id, state, account_id, read_only, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state = excluded.state, account_id = excluded.account_id,
         read_only = excluded.read_only, updated_at = excluded.updated_at`,
      [accountId ? 'bound' : 'unbound', accountId, readOnly ? 1 : 0, clock.nowIso()],
    );
  };
  const setPlanLink = async (planId: string, memberId: string, accountId: string) => {
    await driver.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [planId]);
    await driver.execute(
      'INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)',
      [planId, memberId, accountId],
    );
  };
  return { dir, driver, app, setBinding, setPlanLink };
}

async function captureError(run: () => Promise<unknown>): Promise<AppError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AppError);
  return caught as AppError;
}

describe('本地操作者上下文与同步状态', () => {
  it('未绑定空间默认是本地 owner 成员，my_role 与 createdBy 来自操作者成员', async () => {
    const { app } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const [owner] = await app.members.list(plan.id);
    expect(owner).toBeDefined();
    const summary = await app.plans.getSummary(plan.id);
    expect(summary.my_role).toBe('owner');
    expect(summary.access).toMatchObject({
      bindingState: 'unbound',
      source: 'local-owner',
      memberId: owner!.id,
      role: 'owner',
      canRead: true,
      readOnly: false,
    });
    expect(summary.access?.actions).toContain('plan:transfer');
    expect(summary.access?.actions).toContain('share:manage');
    expect(summary.access?.actions).toContain('itinerary:delete');
    expect(summary.access?.actions).toContain('member:manage');

    const version = await app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('初版') });
    expect(version.createdBy).toBe(owner!.id);
    expect(version.createdBy).not.toBe('local-owner');

    const listed = await app.plans.list();
    expect(listed.map((item) => item.id)).toEqual([plan.id]);
    expect(listed[0]?.access?.source).toBe('local-owner');
  });

  it('绑定空间按计划映射管理员：可写本地、不能执行服务端独占操作', async () => {
    const { app, driver, setBinding, setPlanLink } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const [owner, admin, participant] = await app.members.list(plan.id).then(async (list) => [
      ...list,
      await app.members.add(plan.id, { displayName: '管理', role: 'admin' }),
      await app.members.add(plan.id, { displayName: '参与', role: 'participant' }),
    ]);
    await setPlanLink(plan.id, admin!.id, 'acct-admin');
    await setBinding('acct-admin');

    const summary = await app.plans.getSummary(plan.id);
    expect(summary.my_role).toBe('admin');
    expect(summary.access).toMatchObject({
      bindingState: 'bound',
      accountId: 'acct-admin',
      source: 'bound-account',
      memberId: admin!.id,
      role: 'admin',
      canRead: true,
    });
    expect(summary.access?.actions).toContain('itinerary:write');
    expect(summary.access?.actions).toContain('member:manage');
    expect(summary.access?.actions).toContain('plan:update');
    expect(summary.access?.actions).not.toContain('plan:delete');
    expect(summary.access?.actions).not.toContain('plan:transfer');
    expect(summary.access?.actions).toContain('share:manage');
    expect(summary.access?.actions).not.toContain('itinerary:delete');

    const version = await app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('管理员版本') });
    expect(version.createdBy).toBe(admin!.id);

    const renamed = await app.members.update(plan.id, participant!.id, {
      displayName: '参与改名',
      seq: 7,
    });
    expect(renamed.displayName).toBe('参与改名');
    expect(renamed.seq).toBe(7);

    const leftMember = await app.members.update(plan.id, participant!.id, { status: 'left' });
    expect(leftMember.status).toBe('left');
    const activeAgain = await app.members.update(plan.id, participant!.id, { status: 'active' });
    expect(activeAgain.status).toBe('active');

    const accountError = await captureError(() =>
      app.members.update(plan.id, owner!.id, { displayName: '不能改' }),
    );
    expect(accountError.code).toBe('FORBIDDEN');
    expect(accountError.details['reason']).toBe('account_member_server_only');

    const contactError = await captureError(() =>
      app.members.add(plan.id, { displayName: '联系人', contactType: 'email', contactValue: 'a@b.c' }),
    );
    expect(contactError.code).toBe('FORBIDDEN');
    expect(contactError.details['reason']).toBe('account_link_server_only');

    const added = await app.members.add(plan.id, { displayName: '匿名成员' });
    expect(added.userId).toBeUndefined();

    const updatedPlan = await app.plans.update(plan.id, { title: '管理员改名' });
    expect(updatedPlan.title).toBe('管理员改名');

    const transferError = await captureError(() =>
      app.members.transferOwnership(plan.id, participant!.id),
    );
    expect(transferError.code).toBe('FORBIDDEN');
    expect(transferError.details['action']).toBe('plan:transfer');

    const deleteError = await captureError(() => app.plans.delete(plan.id));
    expect(deleteError.code).toBe('FORBIDDEN');
    expect(deleteError.details['action']).toBe('plan:delete');

    const stored = await driver.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [plan.id],
    );
    expect(stored[0]?.owner_user_id).toBe('local-owner');
  });

  it('绑定空间映射参与者只读业务：不能写行程或管理成员，也不能转让所有权', async () => {
    const { app, setBinding, setPlanLink } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const participant = await app.members.add(plan.id, { displayName: '参与', role: 'participant' });
    await setPlanLink(plan.id, participant.id, 'acct-part');
    await setBinding('acct-part');

    const summary = await app.plans.getSummary(plan.id);
    expect(summary.my_role).toBe('participant');
    expect(summary.access?.role).toBe('participant');
    expect(summary.access?.actions).toEqual(expect.arrayContaining([
      'plan:read', 'itinerary:read', 'member:read', 'expense:read',
      'expense:create', 'expense:update', 'expense:delete', 'attachment:add', 'attachment:remove',
    ]));
    expect(summary.access?.actions).not.toContain('plan:update');
    expect(summary.access?.actions).not.toContain('itinerary:write');
    expect(summary.access?.actions).not.toContain('member:manage');
    expect(summary.access?.actions).not.toContain('plan:delete');
    expect(summary.access?.actions).not.toContain('itinerary:delete');

    const writeError = await captureError(() =>
      app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('参与者版本') }),
    );
    expect(writeError.code).toBe('FORBIDDEN');
    expect(writeError.details['action']).toBe('itinerary:write');

    const memberError = await captureError(() => app.members.add(plan.id, { displayName: '新成员' }));
    expect(memberError.code).toBe('FORBIDDEN');
    expect(memberError.details['action']).toBe('member:manage');

    const deleteError = await captureError(() => app.plans.delete(plan.id));
    expect(deleteError.code).toBe('FORBIDDEN');
    expect(deleteError.details['action']).toBe('plan:delete');

    const transferError = await captureError(() => app.members.transferOwnership(plan.id, participant.id));
    expect(transferError.code).toBe('FORBIDDEN');
    expect(transferError.details['action']).toBe('plan:transfer');

    const updateError = await captureError(() =>
      app.plans.update(plan.id, { notes: '参与者不可更新计划信息' }),
    );
    expect(updateError.code).toBe('FORBIDDEN');
    expect(updateError.details['action']).toBe('plan:update');

    // 绑定空间离线允许：账单新建、整修订、软删除、恢复与附件添加、读取、墓碑。
    const expense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信', payer_id: participant.id,
      amount: 1000, unit_basis: 'per_group', split_mode: 'equal', participants: [participant.id],
    });
    const changedExpense = await app.expenses.update(plan.id, expense.id, {
      note: '参与者修改整单',
      amount: 1200,
    });
    expect(changedExpense.note).toBe('参与者修改整单');
    expect(changedExpense.revision).toBe(expense.revision + 1);

    const bytes = new TextEncoder().encode('participant-receipt');
    const attachment = await app.attachments.add({
      planId: plan.id, expenseId: expense.id, fileName: 'receipt.png', mimeType: 'image/png', bytes,
    });
    expect((await app.attachments.read(attachment.id)).bytes).toEqual(bytes);
    expect(await app.attachments.listByExpense(plan.id, expense.id)).toHaveLength(1);

    await app.attachments.remove(attachment.id);
    expect(await app.attachments.listByExpense(plan.id, expense.id)).toHaveLength(0);

    await app.expenses.delete(plan.id, expense.id);
    expect((await app.expenses.list(plan.id)).some((item) => item.id === expense.id)).toBe(false);
    const restoredExpense = await app.expenses.restore(plan.id, expense.id);
    expect(restoredExpense.deletedAt).toBeUndefined();
    expect((await app.expenses.list(plan.id)).some((item) => item.id === expense.id)).toBe(true);

    const bundle = await app.itinerary.getBundle(plan.id);
    expect(bundle.versions).toEqual([]);
  });

  it('绑定空间只读状态由 core 返回并阻止所有写入', async () => {
    const { app, setBinding, setPlanLink } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const admin = await app.members.add(plan.id, { displayName: '管理', role: 'admin' });
    await app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('初版') });
    const existingExpense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信', payer_id: admin.id,
      amount: 800, unit_basis: 'per_group', split_mode: 'equal', participants: [admin.id],
    });
    const existingAttachment = await app.attachments.add({
      planId: plan.id, expenseId: existingExpense.id, fileName: 'a.png', mimeType: 'image/png',
      bytes: new TextEncoder().encode('readonly-file'),
    });
    await setPlanLink(plan.id, admin.id, 'acct-admin');
    await setBinding('acct-admin', true);

    const summary = await app.plans.getSummary(plan.id);
    expect(summary.my_role).toBe('admin');
    expect(summary.access?.readOnly).toBe(true);
    expect(summary.access?.actions).toEqual([
      'plan:read', 'itinerary:read', 'member:read', 'expense:read', 'attachment:read',
    ]);
    expect(await app.members.list(plan.id)).toHaveLength(2);
    expect((await app.itinerary.getBundle(plan.id)).versions).toHaveLength(1);
    expect(await app.expenses.list(plan.id)).toHaveLength(1);
    expect(await app.attachments.listByPlan(plan.id)).toHaveLength(1);
    expect((await app.attachments.read(existingAttachment.id)).bytes.byteLength).toBeGreaterThan(0);

    const updateError = await captureError(() => app.plans.update(plan.id, { title: '只读不能改' }));
    expect(updateError.code).toBe('FORBIDDEN');
    expect(updateError.details['action']).toBe('plan:update');

    const writeError = await captureError(() =>
      app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('只读版本') }),
    );
    expect(writeError.code).toBe('FORBIDDEN');
    expect(writeError.details['action']).toBe('itinerary:write');

    const memberError = await captureError(() => app.members.add(plan.id, { displayName: '只读成员' }));
    expect(memberError.code).toBe('FORBIDDEN');
    expect(memberError.details['action']).toBe('member:manage');

    const expenseCreateError = await captureError(() =>
      app.expenses.create(plan.id, {
        occurred_on: '2026-05-02', category: '餐饮', payment_method: '微信', payer_id: admin.id,
        amount: 100, unit_basis: 'per_group', split_mode: 'equal', participants: [admin.id],
      }),
    );
    expect(expenseCreateError.code).toBe('FORBIDDEN');
    expect(expenseCreateError.details['action']).toBe('expense:create');

    const expenseUpdateError = await captureError(() =>
      app.expenses.update(plan.id, existingExpense.id, { note: '只读不能改' }),
    );
    expect(expenseUpdateError.code).toBe('FORBIDDEN');
    expect(expenseUpdateError.details['action']).toBe('expense:update');

    const expenseDeleteError = await captureError(() => app.expenses.delete(plan.id, existingExpense.id));
    expect(expenseDeleteError.code).toBe('FORBIDDEN');
    expect(expenseDeleteError.details['action']).toBe('expense:delete');

    const attachmentAddError = await captureError(() =>
      app.attachments.add({
        planId: plan.id, expenseId: existingExpense.id, fileName: 'b.png', mimeType: 'image/png',
        bytes: new TextEncoder().encode('new-file'),
      }),
    );
    expect(attachmentAddError.code).toBe('FORBIDDEN');
    expect(attachmentAddError.details['action']).toBe('attachment:add');

    const attachmentRemoveError = await captureError(() => app.attachments.remove(existingAttachment.id));
    expect(attachmentRemoveError.code).toBe('FORBIDDEN');
    expect(attachmentRemoveError.details['action']).toBe('attachment:remove');
  });

  it('绑定空间未映射的计划在列表隐藏，直接访问被拒绝', async () => {
    const { app, setBinding } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    await setBinding('acct-nobody');

    expect(await app.plans.list()).toEqual([]);
    expect(await app.plans.get(plan.id)).toBeUndefined();
    const summaryError = await captureError(() => app.plans.getSummary(plan.id));
    expect(summaryError.code).toBe('FORBIDDEN');
    expect(summaryError.details['reason']).toBe('plan_not_visible');
    const bundleError = await captureError(() => app.itinerary.getBundle(plan.id));
    expect(bundleError.code).toBe('FORBIDDEN');
    const membersError = await captureError(() => app.members.list(plan.id));
    expect(membersError.code).toBe('FORBIDDEN');
  });

  it('绑定空间本地 owner 映射仍禁用转让、分享与删除版本，并禁止改动账号成员', async () => {
    const { app, setBinding, setPlanLink } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const [owner] = await app.members.list(plan.id);
    const anonymous = await app.members.add(plan.id, { displayName: '朋友', role: 'participant' });
    await setPlanLink(plan.id, owner!.id, 'acct-owner');
    await setBinding('acct-owner');

    const summary = await app.plans.getSummary(plan.id);
    expect(summary.my_role).toBe('owner');
    expect(summary.access?.actions).toEqual(expect.arrayContaining([
      'plan:delete', 'plan:restore', 'itinerary:write', 'member:manage', 'plan:update',
    ]));
    expect(summary.access?.actions).not.toContain('plan:transfer');
    expect(summary.access?.actions).toContain('share:manage');
    expect(summary.access?.actions).not.toContain('itinerary:delete');

    const transferError = await captureError(() => app.members.transferOwnership(plan.id, anonymous.id));
    expect(transferError.code).toBe('FORBIDDEN');
    expect(transferError.details['action']).toBe('plan:transfer');

    const accountError = await captureError(() =>
      app.members.update(plan.id, owner!.id, { displayName: '改 owner' }),
    );
    expect(accountError.code).toBe('FORBIDDEN');
    expect(accountError.details['reason']).toBe('account_member_server_only');

    const anonymousUpdate = await app.members.update(plan.id, anonymous.id, { role: 'admin' });
    expect(anonymousUpdate.role).toBe('admin');

    const version = await app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('本地 owner 版本') });
    expect(version.createdBy).toBe(owner!.id);

    const deleteError = await captureError(() => app.itinerary.deleteVersion(plan.id, version.id));
    expect(deleteError.code).toBe('FORBIDDEN');
    expect(deleteError.details['action']).toBe('itinerary:delete');

    const softDeleted = await app.plans.delete(plan.id);
    expect(softDeleted).toBeUndefined();
    const deletedSummary = await app.plans.getSummary(plan.id);
    expect(deletedSummary.deleted_at).toBeTruthy();
    await app.plans.restore(plan.id);
    expect((await app.plans.getSummary(plan.id)).deleted_at).toBeUndefined();
  });

  it('导入、清空与恢复按绑定账号的角色和只读状态校验', async () => {
    const { app, setBinding, setPlanLink } = await setup();
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const [owner] = await app.members.list(plan.id);
    const participant = await app.members.add(plan.id, { displayName: '参与', role: 'participant' });
    await app.itinerary.saveVersion(plan.id, { source: 'manual', trip: minimalTrip('初版') });
    const backup = await app.data.exportBackup();
    const raw = JSON.stringify(minimalTrip('导入行程'));
    const versionCount = async () => (await app.itinerary.getBundle(plan.id)).versions.length;
    expect(await versionCount()).toBe(1);

    await setPlanLink(plan.id, participant.id, 'acct-part');
    await setBinding('acct-part');

    const importError = await captureError(() => app.data.importIntoPlan(plan.id, raw));
    expect(importError.code).toBe('FORBIDDEN');
    expect(importError.details).toMatchObject({
      reason: 'operator_action_denied',
      action: 'itinerary:write',
      role: 'participant',
    });

    const deniedOperations = [
      [() => app.workspace.deleteAllData(), 'workspace:delete'],
      [() => app.data.clearAllData(), 'workspace:delete'],
      [() => app.data.restoreBackup(backup.json), 'workspace:restore'],
    ] as const;
    for (const [run, action] of deniedOperations) {
      const error = await captureError(run);
      expect(error.code).toBe('FORBIDDEN');
      expect(error.details).toMatchObject({
        reason: 'workspace_owner_required',
        action,
        planId: plan.id,
        role: 'participant',
      });
    }
    expect(await versionCount()).toBe(1);
    expect(await app.plans.get(plan.id)).toBeDefined();

    await setPlanLink(plan.id, owner!.id, 'acct-owner');
    await setBinding('acct-owner', true);
    const readOnlyImport = await captureError(() => app.data.importIntoPlan(plan.id, raw));
    expect(readOnlyImport.code).toBe('FORBIDDEN');
    expect(readOnlyImport.details).toMatchObject({
      reason: 'operator_action_denied',
      action: 'itinerary:write',
      readOnly: true,
    });
    const readOnlyClear = await captureError(() => app.data.clearAllData());
    expect(readOnlyClear.code).toBe('FORBIDDEN');
    expect(readOnlyClear.details).toMatchObject({
      reason: 'operator_action_denied',
      action: 'workspace:delete',
      readOnly: true,
    });
    expect(await versionCount()).toBe(1);
    expect(await app.plans.get(plan.id)).toBeDefined();

    await setBinding('acct-owner');
    const imported = await app.data.importIntoPlan(plan.id, raw);
    expect(imported.version.source).toBe('import');
    expect(await versionCount()).toBe(2);

    await app.data.clearAllData();
    expect(await app.plans.get(plan.id)).toBeUndefined();

    await app.data.restoreBackup(backup.json);
    expect(await versionCount()).toBe(1);
    await setPlanLink(plan.id, owner!.id, 'acct-owner');
    await setBinding('acct-owner');
    await app.workspace.deleteAllData();
    expect(await app.plans.get(plan.id)).toBeUndefined();
  });
});
