import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { computeExpenseShares } from '@tripatlas/core/expenses';
import {
  MAX_ATTACHMENT_BYTES,
  createCapabilityProfile,
  createProbeService,
  createWorkspaceApp,
  encodeBase64,
  type AiHttpRequest,
  type AiTransport,
  type ProbeStore,
  type SecretStore,
} from '@tripatlas/core';
import { sha256Bytes } from '@tripatlas/core/contract';

import { expenseScenario } from '../../../tools/fixtures/expenseScenario.mjs';
import {
  collectAttachmentGarbage,
  createSqliteBackupPort,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate, recoverAttachmentRestore, } from '../src/index.js';
import { createMemoryAttachmentFileStore } from '../src/index.js';
import { createNodeAttachmentFileStore, createNodeSqliteDriver } from '../src/nodeDriver.js';
import { minimalTrip } from './support/tripV1.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    await driver.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
}

async function setup(transport?: AiTransport) {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-ws-'));
  tempDirs.push(dir);
  return { dir, ...await openWorkspace(dir, transport) };
}

async function openWorkspace(dir: string, transport?: AiTransport) {
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const secrets = memorySecrets();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `id-${(seq += 1)}` };
  const aiTransport: AiTransport = transport ?? {
    async send() { return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) }; },
  };
  const files = createMemoryAttachmentFileStore();
  const backup = createSqliteBackupPort(driver, clock.nowIso, files);
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets,
    transport: aiTransport,
    backup,
    files,
  });
  const probeStore: ProbeStore = {
    async insert() {},
    async list() { return []; },
    async count() { return 301; },
  };
  const probe = createProbeService({ store: probeStore, clock, ids });
  return { driver, store, app, secrets, probe, files, backup, capabilities: createCapabilityProfile('local') };
}

describe('local workspace app', () => {
  it('runs the local plan → version → expense → settlement flow and persists across reopen', async () => {
    const { app, dir, driver, store } = await setup();
    const info = await app.workspace.info();
    expect(info.mode).toBe('local');
    const plan = await app.plans.create({
      title: '成都四日',
      origin: '上海',
      destinations: ['成都'],
      date_from: '2026-05-01',
      date_to: '2026-05-04',
      travelers: 2,
      preferences: { pace: '慢' },
    });
    const members = await app.members.list(plan.id);
    expect(members).toHaveLength(1);
    const friend = await app.members.add(plan.id, { displayName: '小李' });
    expect(friend.seq).toBe(2);

    const trip = await app.itinerary.saveVersion(plan.id, {
      source: 'manual',
      note: '初版',
      trip: minimalTrip('成都四日', {
        days: 4,
        origin: '上海',
        destination: '成都',
        spotName: '宽窄巷子',
        nightCost: { low: 100, high: 200 },
        dinnerCost: { low: 50, high: 100 },
      }),
    });
    expect(trip.versionNo).toBe(1);
    expect(trip.isActive).toBe(true);
    expect(trip.trip.v).toBe(1);

    const expense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信',
      payer_id: members[0]!.id, amount: 10000, unit_basis: 'per_group', split_mode: 'equal',
      participants: [members[0]!.id, friend.id],
    });
    const debtExpense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-02', category: '餐饮', payment_method: '微信',
      payer_id: members[0]!.id, amount: 10000, unit_basis: 'per_group', split_mode: 'by_amount',
      participants: [members[0]!.id, friend.id], shares: { [members[0]!.id]: 0, [friend.id]: 10000 },
    });
    expect(expense.shares[members[0]!.id]).toBe(5000);
    expect(expense.shares[friend.id]).toBe(5000);

    const conflicts = await store.expenses.listSettlementByPlan(plan.id);
    expect(conflicts.complete).toBe(true);
    expect(conflicts.records).toHaveLength(2);
    const settlement = await app.expenses.settlement(plan.id);
    expect(settlement.total_cents).toBe(20000);
    expect(settlement.complete).toBe(true);
    expect(settlement.settlement.balanced).toBe(true);
    expect(settlement.settlement.transfers[0]).toMatchObject({ from: friend.id, to: members[0]!.id, amount: 15000 });
    expect(await app.expenses.settlementSnapshot(plan.id)).toMatchObject({
      complete: true,
      balanced: true,
      transfers: [{ from: friend.id, to: members[0]!.id, amount: 15000 }],
    });

    await driver.execute(
      'UPDATE expenses SET deleted_at = ?, sync_conflict = 1 WHERE plan_id = ? AND id = ?',
      ['2026-05-03T00:00:00.000Z', plan.id, expense.id],
    );
    const duringConflict = await store.expenses.listSettlementByPlan(plan.id);
    expect(duringConflict).toEqual({
      records: [expect.objectContaining({ id: debtExpense.id })],
      complete: false,
    });
    const incompleteSettlement = await app.expenses.settlement(plan.id);
    expect(incompleteSettlement.complete).toBe(false);
    expect(incompleteSettlement.settlement.balanced).toBe(true);
    expect(incompleteSettlement.settlement.net[friend.id]).toBe(-10000);
    expect(incompleteSettlement.settlement.transfers).toEqual([]);
    expect(await app.expenses.settlementSnapshot(plan.id)).toEqual({
      complete: false,
      balanced: true,
      transfers: [],
      balances: [
        { member_id: members[0]!.id, due: 0, paid: 10000, net: 10000 },
        { member_id: friend.id, due: 10000, paid: 0, net: -10000 },
      ],
    });

    await driver.execute(
      'UPDATE expenses SET deleted_at = NULL, sync_conflict = 0 WHERE plan_id = ? AND id = ?',
      [plan.id, expense.id],
    );
    const resolved = await app.expenses.settlement(plan.id);
    expect(resolved.complete).toBe(true);
    expect(resolved.settlement.transfers).toEqual([
      { from: friend.id, to: members[0]!.id, amount: 15000 },
    ]);
    expect(await app.expenses.settlementSnapshot(plan.id)).toMatchObject({
      complete: true,
      balanced: true,
      transfers: [{ from: friend.id, to: members[0]!.id, amount: 15000 }],
    });

    await driver.close();
    const { app: reopenedApp } = await openWorkspace(dir);
    const summaries = await reopenedApp.plans.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.itinerary_version_count).toBe(1);
    expect(summaries[0]?.expense_total_cents).toBe(20000);
    // 预算估算口径：去程高铁 73–100/人 ×2（146–200）+ 3 晚 100–200/组（300–600）
    // + 第 1 天晚餐 50–100/人 ×2（100–200）= 546–1000，估算取 avg(546, 1000) = 773。
    expect(summaries[0]?.budget_estimate_yuan).toBe(773);
  });

  it('三成员两笔人民币账单的逐笔份额与结算在重开 SQLite 后保持正确', async () => {
    const { members, bills, expected } = expenseScenario;
    const { app, dir, driver } = await setup();
    const plan = await app.plans.create({
      title: '三成员人民币账单', origin: '上海', destinations: ['成都'], travelers: members.length, preferences: {},
    });
    const [owner] = await app.members.list(plan.id);
    expect(owner?.role).toBe('owner');
    const memberIds = new Map([['owner', owner!.id]]);
    for (const { role, display_name } of members) {
      if (role === 'owner') continue;
      const member = await app.members.add(plan.id, { displayName: display_name, role });
      memberIds.set(role, member.id);
    }
    const participants = members.map(({ role }) => memberIds.get(role)!);

    const expenseIds = new Map<string, string>();
    for (const { key, payerRole, input } of bills) {
      const expense = await app.expenses.create(plan.id, {
        ...input, payer_id: memberIds.get(payerRole)!, participants,
      });
      expenseIds.set(key, expense.id);
      expect(expense.amount_cny, key).toBe(expected.bills[key].amountCents);
    }

    await driver.close();
    const { app: reopened } = await openWorkspace(dir);
    expect((await reopened.members.list(plan.id)).map(({ id, role, seq }) => ({ id, role, seq }))).toEqual(
      members.map(({ role }, index) => ({ id: memberIds.get(role), role, seq: index + 1 })),
    );
    const persisted = await reopened.expenses.list(plan.id);
    expect(persisted).toHaveLength(bills.length);
    for (const { key, payerRole } of bills) {
      const expense = persisted.find(({ id }) => id === expenseIds.get(key));
      const { amountCents, shares } = expected.bills[key];
      expect(expense, key).toMatchObject({
        payer_id: memberIds.get(payerRole), amount: amountCents, amount_cny: amountCents, participants,
      });
      expect(expense?.shares, key).toEqual(Object.fromEntries(
        members.map(({ role }) => [memberIds.get(role), shares[role]]),
      ));
    }

    const totals = await reopened.expenses.settlement(plan.id);
    expect(totals).toMatchObject({
      total_cents: expected.totalCents,
      settlement_total_cents: expected.totalCents,
      personal: { team_per_capita: expected.averageCents, share_per_capita: expected.averageCents },
    });
    const snapshot = await reopened.expenses.settlementSnapshot(plan.id);
    expect(snapshot).toEqual({
      complete: true,
      balanced: true,
      balances: members.map(({ role }) => ({
        member_id: memberIds.get(role), due: expected.due[role], paid: expected.paid[role], net: expected.net[role],
      })),
      transfers: expected.transfers.map(({ from, to, amount }) => ({
        from: memberIds.get(from), to: memberIds.get(to), amount,
      })),
    });
  });

  it('本地记账分摊与共享规则一致并拒绝非法自定义分摊', async () => {
    const { app } = await setup();
    const plan = await app.plans.create({
      title: '分摊一致性', origin: '上海', destinations: ['成都'], travelers: 2, preferences: {},
    });
    const owner = (await app.members.list(plan.id))[0]!;
    const friend = await app.members.add(plan.id, { displayName: '小李' });
    const order = (await app.members.list(plan.id)).map((member) => member.id);
    const ratios = { [owner.id]: 2, [friend.id]: 1 };
    const ratioExpense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信',
      payer_id: owner.id, amount: 10000, unit_basis: 'per_group',
      split_mode: 'by_ratio', participants: [owner.id, friend.id], ratios,
    });
    expect(ratioExpense.shares).toEqual(
      computeExpenseShares(
        { amount: 10000, split_mode: 'by_ratio', ratios },
        [owner.id, friend.id],
        order,
        order,
      ),
    );

    const privateExpense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '购物', payment_method: '微信',
      payer_id: owner.id, amount: 3000, unit_basis: 'per_group',
      split_mode: 'exclude_all', participants: [],
    });
    expect(privateExpense.shares).toEqual({ [owner.id]: 0, [friend.id]: 0 });

    await expect(
      app.expenses.create(plan.id, {
        occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信',
        payer_id: owner.id, amount: 10000, unit_basis: 'per_group',
        split_mode: 'by_amount', participants: [owner.id, friend.id],
        shares: { [owner.id]: 6000, [friend.id]: 3000 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('拒绝旧 TripData 格式作为作者态，并拒绝旧分类输入', async () => {
    const { app, store, driver } = await setup();
    const plan = await app.plans.create({
      title: '旧数据', origin: '上海', destinations: ['北京'], date_from: '2026-05-01', date_to: '2026-05-02', travelers: 1, preferences: {},
    });
    const legacyView = {
      contract_version: '2.0', renderer_version: '1.3', title: '旧数据视图',
      meta: { travelers: 1, origin: '上海', destinations: ['北京'], date_from: '2026-05-01', date_to: '2026-05-02', days: 2, nights: 1 },
      overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
      days: [{ day_no: 1, date: '2026-05-01', title: '出发', place_keys: [], slots: { morning: '出发', afternoon: '抵达', evening: '休息' } }],
      places: [], place_infos: {}, ratings: {}, meals: {}, segments: {}, transit_details: {}, budget_items: [],
    };
    await expect(
      app.itinerary.saveVersion(plan.id, { trip: legacyView as never }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const version = await app.itinerary.saveVersion(plan.id, {
      source: 'manual',
      trip: minimalTrip('两日行程', { days: 2, origin: '上海', destination: '北京', spotName: '故宫' }),
    });
    await driver.execute('UPDATE itinerary_versions SET data_json = ? WHERE id = ?', [
      JSON.stringify(legacyView),
      version.id,
    ]);
    await expect(store.itinerary.findById(plan.id, version.id)).rejects.toThrow();
    // 恢复 v1 真源，避免后续读取活动版本时受损坏数据影响。
    await driver.execute('UPDATE itinerary_versions SET data_json = ? WHERE id = ?', [
      JSON.stringify(version.trip),
      version.id,
    ]);

    const owner = (await app.members.list(plan.id))[0]!;
    await expect(app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '机票' as never, payment_method: '微信', payer_id: owner.id,
      amount: 10000, unit_basis: 'per_group', split_mode: 'equal', participants: [owner.id],
    })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('backs up and restores the whole workspace', async () => {
    const { app } = await setup();
    const plan = await app.plans.create({
      title: '备份测试', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const trip = await app.itinerary.saveVersion(plan.id, {
      trip: minimalTrip('备份测试'),
    });
    const backup = await app.data.exportBackup();
    const parsed = JSON.parse(backup.json) as { format: string; tables: { plans: unknown[] } };
    expect(parsed.format).toBe('tripatlas-local-backup');

    await expect(app.data.importIntoPlan(plan.id, '<html><body>no trip here</body></html>')).rejects.toThrow();
    expect((await app.itinerary.listVersions(plan.id))).toHaveLength(1);
    expect(trip.versionNo).toBe(1);

    await app.workspace.deleteAllData();
    expect(await app.plans.list(true)).toHaveLength(0);
    const restored = await app.data.restoreBackup(backup.json);
    expect(restored.restored).toBe(true);
    expect(restored.plans).toBe(1);
    expect(await app.plans.list()).toHaveLength(1);
  });

  it('本地恢复在写入前拒绝缺少必需表的 v2 备份并保留现有数据与附件', async () => {
    const { app, backup, driver, files } = await setup();
    const plan = await app.plans.create({
      title: '保留计划', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const version = await app.itinerary.saveVersion(plan.id, {
      trip: minimalTrip('保留计划', { days: 1, origin: '上海', destination: '杭州' }),
    });
    const original = new TextEncoder().encode('keep-attachment');
    const attachment = await app.attachments.add({
      planId: plan.id, fileName: 'keep.png', mimeType: 'image/png', bytes: original,
    });
    const exported = JSON.parse((await app.data.exportBackup()).json) as {
      tables: Record<string, unknown[]>;
    };

    const allMissing = structuredClone(exported);
    allMissing.tables = {};
    await expect(backup.importSnapshot(allMissing)).rejects.toThrow('备份文件缺少必需数据表：meta');

    const requiredTables = [
      'meta',
      'plans',
      'plan_members',
      'plan_member_accounts',
      'itinerary_versions',
      'expenses',
      'drafts',
      'templates',
      'ai_configs',
      'ai_jobs',
      'attachments',
    ] as const;
    for (const table of requiredTables) {
      const missing = structuredClone(exported);
      delete missing.tables[table];
      await expect(backup.importSnapshot(missing), table).rejects.toThrow(
        `备份文件缺少必需数据表：${table}`,
      );
    }

    expect((await app.plans.list()).map((item) => item.id)).toEqual([plan.id]);
    expect(await driver.query('SELECT id FROM itinerary_versions WHERE id = ?', [version.id])).toHaveLength(1);
    expect(await files.listIds()).toEqual([attachment.id]);
    expect((await app.attachments.read(attachment.id)).bytes).toEqual(original);
  });

  it('本地恢复接受包含全部必需表的空工作区 v2 备份', async () => {
    const { app, driver, files } = await setup();
    const plan = await app.plans.create({
      title: '待清空计划', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const original = new TextEncoder().encode('clear-attachment');
    const attachment = await app.attachments.add({
      planId: plan.id, fileName: 'clear.png', mimeType: 'image/png', bytes: original,
    });
    const emptyBackup = {
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      workspace: {
        id: 'ws_empty',
        name: '空工作区',
        createdAt: '2026-01-01T00:00:00.000Z',
        mode: 'local' as const,
      },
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
      files: {},
      missingFiles: [],
    };

    const restored = await app.data.restoreBackup(JSON.stringify(emptyBackup));
    expect(restored).toEqual({
      restored: true,
      plans: 0,
      expenses: 0,
      versions: 0,
      attachments: 0,
      missingAttachments: 0,
    });
    expect(await app.plans.list(true)).toHaveLength(0);
    expect(await files.listIds()).toEqual([]);
    expect(await driver.query('SELECT id FROM itinerary_versions')).toHaveLength(0);
    await expect(app.attachments.read(attachment.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('备份导出与恢复将 deleted_at 空串统一归一为 NULL', async () => {
    const { app, driver } = await setup();
    const plan = await app.plans.create({
      title: '空串删除时间', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const owner = (await app.members.list(plan.id))[0]!;
    const version = await app.itinerary.saveVersion(plan.id, {
      trip: minimalTrip('空串删除时间', { days: 1, origin: '上海', destination: '杭州' }),
    });
    const expense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信', payer_id: owner.id,
      amount: 1000, unit_basis: 'per_group', split_mode: 'equal', participants: [owner.id],
    });
    const bytes = new TextEncoder().encode('deleted-at-empty-receipt');
    const attachment = await app.attachments.add({
      planId: plan.id, expenseId: expense.id, fileName: '收据.png', mimeType: 'image/png', bytes,
    });
    const deletedPlan = await app.plans.create({
      title: '已删除计划', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const deletedAt = '2026-01-05T00:00:00.000Z';
    await driver.execute('UPDATE plans SET deleted_at = ? WHERE id = ?', [deletedAt, deletedPlan.id]);
    for (const [table, id] of [
      ['plans', plan.id],
      ['itinerary_versions', version.id],
      ['expenses', expense.id],
      ['attachments', attachment.id],
    ] as const) {
      await driver.execute(`UPDATE "${table}" SET deleted_at = '' WHERE id = ?`, [id]);
    }

    const backup = await app.data.exportBackup();
    type Backup = {
      files: Record<string, string>;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    const parsed = JSON.parse(backup.json) as Backup;
    expect(parsed.files[attachment.id]).toBe(encodeBase64(bytes));
    for (const [table, id] of [
      ['plans', plan.id],
      ['itinerary_versions', version.id],
      ['expenses', expense.id],
      ['attachments', attachment.id],
    ] as const) {
      const row = (parsed.tables[table] ?? []).find((item) => item['id'] === id);
      expect(row?.['deleted_at'], `${table}.deleted_at`).toBeNull();
    }
    expect((parsed.tables['plans'] ?? []).find((item) => item['id'] === deletedPlan.id)?.['deleted_at']).toBe(deletedAt);

    // 模拟旧备份中仍带空串 deleted_at：恢复后应归一为 NULL 且附件保持活跃可读。
    const legacy = structuredClone(parsed) as Backup;
    for (const [table, id] of [
      ['plans', plan.id],
      ['itinerary_versions', version.id],
      ['expenses', expense.id],
      ['attachments', attachment.id],
    ] as const) {
      const row = (legacy.tables[table] ?? []).find((item) => item['id'] === id);
      if (row) row['deleted_at'] = '';
    }
    await app.workspace.deleteAllData();
    const restored = await app.data.restoreBackup(JSON.stringify(legacy));
    expect(restored.attachments).toBe(1);
    for (const [table, id] of [
      ['plans', plan.id],
      ['itinerary_versions', version.id],
      ['expenses', expense.id],
      ['attachments', attachment.id],
    ] as const) {
      const rows = await driver.query<{ deleted_at: unknown }>(
        `SELECT deleted_at FROM "${table}" WHERE id = ?`,
        [id],
      );
      expect(rows[0]?.['deleted_at'], `${table}.deleted_at`).toBeNull();
    }
    const deletedRows = await driver.query<{ deleted_at: unknown }>(
      'SELECT deleted_at FROM plans WHERE id = ?',
      [deletedPlan.id],
    );
    expect(deletedRows[0]?.['deleted_at']).toBe(deletedAt);
    expect((await app.attachments.read(attachment.id)).bytes).toEqual(bytes);
  });

  it('generates a local AI draft through the injected transport and adopts it', async () => {
    const requests: AiHttpRequest[] = [];
    const tripPayload = {
      trip: minimalTrip('杭州两日', { days: 2, origin: '上海', destination: '杭州' }),
    };
    const { app, secrets } = await setup({
      async send(request) {
        requests.push(request);
        return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: JSON.stringify(tripPayload) } }] }) };
      },
    });
    const plan = await app.plans.create({
      title: '杭州两日', origin: '上海', destinations: ['杭州'],
      date_from: '2026-06-01', date_to: '2026-06-02', travelers: 1, preferences: {},
    });
    await app.ai.saveConfig({
      protocol: 'openai_chat', baseUrl: 'https://api.example.com/v1', model: 'gpt-5.2',
      reasoningEffort: 'high', apiKey: 'sk-or-test-secret',
    });
    const config = await app.ai.getConfig();
    expect(config).toMatchObject({ model: 'gpt-5.2', reasoningEffort: 'high' });
    expect(secrets.values.get(`ai.apiKey:${config.id}`)).toBe('sk-or-test-secret');
    expect(config.configured).toBe(true);
    expect(config.keyHint).toBe('…cret');

    const test = await app.ai.testConnection();
    expect(test.ok).toBe(true);

    const result = await app.ai.generate(plan.id, { clientMutationId: 'm-1' });
    expect(result.job.status).toBe('succeeded');
    expect(result.draft?.status).toBe('pending');
    expect(JSON.stringify(result.job)).not.toContain('sk-or-test-secret');
    const again = await app.ai.generate(plan.id, { clientMutationId: 'm-1' });
    expect(again.job.id).toBe(result.job.id);
    expect(requests.length).toBe(2);
    const generationBody = JSON.parse(requests[1]?.body ?? '{}') as { messages?: Array<{ content?: string }> };
    expect(generationBody).toMatchObject({ model: 'gpt-5.2', reasoning_effort: 'high' });
    const promptText = generationBody.messages?.[0]?.content ?? '';
    expect(promptText).toContain('行程 JSON 结构');
    expect(promptText).toContain('"v": 1');
    expect(result.draft?.trip.v).toBe(1);

    const version = await app.drafts.adopt(result.draft!.id);
    expect(version.source).toBe('ai');
    expect(version.trip.v).toBe(1);
    expect(version.data.days).toHaveLength(2);
    expect((await app.drafts.get(result.draft!.id)).status).toBe('adopted');
  });

  it('stores attachment files outside the database, includes them in backups and rolls back both on failure', async () => {
    const { app, files } = await setup();
    const plan = await app.plans.create({
      title: '附件测试', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const owner = (await app.members.list(plan.id))[0]!;
    const expense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信', payer_id: owner.id,
      amount: 1000, unit_basis: 'per_group', split_mode: 'equal', participants: [owner.id],
    });
    const original = new TextEncoder().encode('receipt-original');
    const meta = await app.attachments.add({
      planId: plan.id, expenseId: expense.id, fileName: '../票据\\receipt.png',
      mimeType: 'image/png', bytes: original,
    });
    expect(meta.fileName).toBe('.._票据_receipt.png');
    expect(meta.byteSize).toBe(original.byteLength);
    expect(await app.attachments.listByExpense(plan.id, expense.id)).toHaveLength(1);
    expect((await app.attachments.read(meta.id)).bytes).toEqual(original);
    // 文件在私有文件存储中，不在数据库表内
    const rawRows = await files.listIds();
    expect(rawRows).toEqual([meta.id]);

    await expect(app.attachments.add({
      planId: plan.id, expenseId: 'missing-expense', fileName: 'x.pdf', bytes: original,
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(app.attachments.add({
      planId: plan.id, fileName: 'too-big.bin', bytes: new Uint8Array(MAX_ATTACHMENT_BYTES + 1),
    })).rejects.toThrow('5 MB');
    await expect(app.attachments.add({
      planId: plan.id, fileName: 'empty.bin', bytes: new Uint8Array(),
    })).rejects.toThrow('为空');
    expect(await files.listIds()).toEqual([meta.id]);

    const backup = await app.data.exportBackup();
    const parsed = JSON.parse(backup.json) as {
      files: Record<string, string>;
      tables: { attachments: unknown[]; plans: Array<Record<string, unknown>> };
    };
    expect(parsed.files[meta.id]).toBe(encodeBase64(original));
    expect(parsed.tables.attachments).toHaveLength(1);
    expect(JSON.stringify(parsed.tables.attachments)).not.toContain('receipt-original');

    // 缺少文件内容 / 内容损坏 / 大小不一致的备份都拒绝恢复，且不破坏现有数据与文件
    const missingFile = structuredClone(parsed);
    delete missingFile.files[meta.id];
    await expect(app.data.restoreBackup(JSON.stringify(missingFile))).rejects.toThrow('缺少附件文件内容');
    const extraFile = structuredClone(parsed);
    extraFile.files['orphan-id'] = encodeBase64(new Uint8Array([1]));
    await expect(app.data.restoreBackup(JSON.stringify(extraFile))).rejects.toThrow('多余的附件文件');
    const wrongSize = structuredClone(parsed);
    wrongSize.files[meta.id] = encodeBase64(new Uint8Array([1, 2, 3]));
    await expect(app.data.restoreBackup(JSON.stringify(wrongSize))).rejects.toThrow('大小不一致');
    expect((await app.attachments.read(meta.id)).bytes).toEqual(original);
    expect(await app.plans.list()).toHaveLength(1);

    // 删除全部数据会同时清理私有目录文件
    await app.workspace.deleteAllData();
    expect(await app.plans.list(true)).toHaveLength(0);
    expect(await files.listIds()).toEqual([]);
    await expect(app.attachments.read(meta.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 恢复备份会还原元数据与文件
    const restored = await app.data.restoreBackup(backup.json);
    expect(restored.attachments).toBe(1);
    expect((await app.attachments.read(meta.id)).bytes).toEqual(original);
    expect(await app.attachments.listByExpense(plan.id, expense.id)).toHaveLength(1);

    // 文件先写入、数据库事务失败时：数据库与旧附件文件都应回滚
    const replacement = new Uint8Array(original.byteLength).map((_, index) => index + 1);
    const failing = JSON.parse(backup.json) as typeof parsed;
    failing.files[meta.id] = encodeBase64(replacement);
    failing.tables.plans.push({ ...failing.tables.plans[0]! });
    await expect(app.data.restoreBackup(JSON.stringify(failing))).rejects.toThrow();
    expect((await app.attachments.read(meta.id)).bytes).toEqual(original);
    expect(await app.plans.list(true)).toHaveLength(1);

    // 无附件且省略 files 字段的当前格式备份可恢复，并清理当前附件文件
    const withoutFiles = structuredClone(parsed) as {
      files?: Record<string, string>;
      tables: Record<string, unknown>;
    };
    delete withoutFiles.files;
    withoutFiles.tables['attachments'] = [];
    withoutFiles.tables['plans'] = [];
    const restoredWithoutFiles = await app.data.restoreBackup(JSON.stringify(withoutFiles));
    expect(restoredWithoutFiles.attachments).toBe(0);
    expect(await files.listIds()).toEqual([]);

    // 恢复附件备份后再删除单个附件
    await app.data.restoreBackup(backup.json);
    await app.attachments.remove(meta.id);
    expect(await files.listIds()).toEqual([]);
    await expect(app.attachments.read(meta.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('persists attachment files on disk through the node file store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-att-'));
    tempDirs.push(dir);
    const store = createNodeAttachmentFileStore(join(dir, 'attachments'));
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(await store.get('a-1')).toBeNull();
    await store.put('a-1', bytes);
    const loaded = await store.get('a-1');
    expect(new Uint8Array(loaded!)).toEqual(bytes);
    expect(await store.listIds()).toEqual(['a-1']);
    await store.delete('a-1');
    expect(await store.listIds()).toEqual([]);
    await expect(store.put('../escape', bytes)).rejects.toThrow('附件 ID 格式不正确');
  });

  it('附件目录在崩溃后重开：清理遗留临时文件、保留正式文件并保持可读', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-att-crash-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'workspace.db');
    const root = join(dir, 'attachments');
    const files = createNodeAttachmentFileStore(root);
    const openApp = async () => {
      const driver = createNodeSqliteDriver(dbPath);
      drivers.push(driver);
      await driver.open();
      await migrate(driver, LOCAL_MIGRATIONS);
      const store = createSqliteWorkspaceStore(driver);
      let seq = 0;
      const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
      const ids = { newId: () => `crash-${(seq += 1)}` };
      const app = createWorkspaceApp({
        store,
        clock,
        ids,
        secrets: memorySecrets(),
        transport: { async send() { return { status: 200, bodyText: '{}' }; } },
        backup: createSqliteBackupPort(driver, clock.nowIso, files),
        files,
      });
      return { driver, app };
    };
    const first = await openApp();
    const plan = await first.app.plans.create({
      title: '崩溃恢复', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const bytes = new TextEncoder().encode('persisted-attachment');
    const meta = await first.app.attachments.add({
      planId: plan.id, fileName: '票据.png', mimeType: 'image/png', bytes,
    });
    writeFileSync(join(root, 'crash-leftover.123.tmp'), new Uint8Array([9, 9]));
    await first.driver.close();

    const second = await openApp();
    const report = await collectAttachmentGarbage({ driver: second.driver, files });
    expect(report.cleanedTempFiles).toBe(1);
    expect(report.deletedAttachmentIds).toEqual([]);
    expect(report.retainedAttachmentIds).toEqual([meta.id]);
    expect(report.missingAttachmentIds).toEqual([]);
    expect(readdirSync(root).sort()).toEqual([meta.id]);
    expect((await second.app.attachments.read(meta.id)).bytes).toEqual(bytes);
  });
});


describe('本地附件恢复日志与跨进程恢复', () => {
  type TestApp = Awaited<ReturnType<typeof setup>>['app'];
  type BackupSnapshot = {
    format: string;
    formatVersion: number;
    exportedAt: string;
    workspace: Record<string, unknown>;
    tables: Record<string, Array<Record<string, unknown>>>;
    files?: Record<string, string>;
  };

  const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);

  function updateAttachmentFixture(snapshot: BackupSnapshot, id: string, bytes: Uint8Array): void {
    const row = (snapshot.tables['attachments'] ?? []).find((item) => item['id'] === id);
    if (!row) throw new Error('missing attachment row ' + id);
    row['sha256'] = sha256Bytes(bytes);
  }

  function installFileFaults(files: ReturnType<typeof createMemoryAttachmentFileStore>) {
    const basePut = files.put.bind(files);
    const baseGet = files.get.bind(files);
    const baseDelete = files.delete.bind(files);
    const baseListIds = files.listIds.bind(files);
    const baseCleanupTemp = files.cleanupTemp ? files.cleanupTemp.bind(files) : undefined;
    let failPut: ((id: string) => boolean) | null = null;
    let failGet: ((id: string, call: number) => boolean) | null = null;
    let offline = false;
    let offlineOnError = false;
    let getCalls = 0;

    const raw = {
      put: basePut,
      get: baseGet,
      delete: baseDelete,
      listIds: baseListIds,
      ...(baseCleanupTemp ? { cleanupTemp: baseCleanupTemp } : {}),
    };

    files.put = async (id, bytes) => {
      if (offline) throw new Error('模拟文件存储不可用');
      if (failPut?.(id)) {
        if (offlineOnError) offline = true;
        throw new Error('模拟附件写入失败');
      }
      await basePut(id, bytes);
    };
    files.get = async (id) => {
      getCalls += 1;
      if (offline) throw new Error('模拟文件存储不可用');
      if (failGet?.(id, getCalls)) {
        if (offlineOnError) offline = true;
        throw new Error('模拟附件读取失败');
      }
      return baseGet(id);
    };
    files.delete = async (id) => {
      if (offline) throw new Error('模拟文件存储不可用');
      await baseDelete(id);
    };

    return {
      raw,
      reset() {
        failPut = null;
        failGet = null;
        offline = false;
        offlineOnError = false;
        getCalls = 0;
      },
      failPuts(predicate: ((id: string) => boolean) | null, offlineOnErrorValue = false) {
        failPut = predicate;
        offlineOnError = offlineOnErrorValue;
      },
      failGets(predicate: ((id: string, call: number) => boolean) | null, offlineOnErrorValue = false) {
        failGet = predicate;
        getCalls = 0;
        offlineOnError = offlineOnErrorValue;
      },
    };
  }

  async function exportSnapshot(app: TestApp): Promise<BackupSnapshot> {
    const exported = await app.data.exportBackup();
    return JSON.parse(exported.json) as BackupSnapshot;
  }

  async function seedPlan(app: TestApp, title = '恢复测试计划') {
    const plan = await app.plans.create({
      title,
      origin: '上海',
      destinations: ['杭州'],
      travelers: 1,
      preferences: {},
    });
    const first = await app.attachments.add({
      planId: plan.id,
      fileName: 'first.png',
      mimeType: 'image/png',
      bytes: encodeText('old-a'),
    });
    const second = await app.attachments.add({
      planId: plan.id,
      fileName: 'second.png',
      mimeType: 'image/png',
      bytes: encodeText('old-b'),
    });
    return { plan, first, second };
  }

  it('成功恢复后清理暂存文件、恢复日志和不再引用的旧附件', async () => {
    const { app, backup, driver, files } = await setup();
    const faults = installFileFaults(files);
    const { first, second } = await seedPlan(app);
    const snapshot = await exportSnapshot(app);
    const newBytes = encodeText('new-a');
    snapshot.files = { ...(snapshot.files ?? {}), [first.id]: encodeBase64(newBytes) };
    updateAttachmentFixture(snapshot, first.id, newBytes);
    delete snapshot.files[second.id];
    snapshot.tables['attachments'] = snapshot.tables['attachments']!.filter((row) => row['id'] !== second.id);

    await backup.importSnapshot(snapshot);

    expect(await files.listIds()).toEqual([first.id]);
    expect((await app.attachments.read(first.id)).bytes).toEqual(newBytes);
    await expect(app.attachments.read(second.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toEqual([]);
    expect(await driver.query('SELECT title FROM plans')).toHaveLength(1);
    faults.reset();
  });

  it('暂存新文件或旧文件失败时不改动现有附件与数据库', async () => {
    const { app, backup, driver, files } = await setup();
    const faults = installFileFaults(files);
    const { first, second } = await seedPlan(app);
    const snapshot = await exportSnapshot(app);
    const newBytes = encodeText('new-a');
    snapshot.files = { ...(snapshot.files ?? {}), [first.id]: encodeBase64(newBytes) };
    updateAttachmentFixture(snapshot, first.id, newBytes);
    const oldBytes = encodeText('old-a');

    for (const marker of ['_new_', '_old_']) {
      faults.reset();
      faults.failPuts((id) => id.includes(marker));
      await expect(backup.importSnapshot(JSON.parse(JSON.stringify(snapshot)))).rejects.toThrow('模拟附件写入失败');
      expect(await files.listIds()).toEqual([first.id, second.id]);
      expect((await app.attachments.read(first.id)).bytes).toEqual(oldBytes);
      expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toEqual([]);
      expect(await driver.query('SELECT title FROM plans')).toHaveLength(1);
    }
    faults.reset();
  });

  it('恢复最终文件写入失败并留下 prepared 日志后，可通过恢复日志校验旧文件并回滚', async () => {
    const { app, backup, driver, files } = await setup();
    const faults = installFileFaults(files);
    const { plan, first, second } = await seedPlan(app);
    const snapshot = await exportSnapshot(app);
    const oldA = encodeText('old-a');
    const oldB = encodeText('old-b');
    const newA = encodeText('new-a');
    const newB = encodeText('new-b');
    snapshot.files = {
      ...(snapshot.files ?? {}),
      [first.id]: encodeBase64(newA),
      [second.id]: encodeBase64(newB),
    };
    updateAttachmentFixture(snapshot, first.id, newA);
    updateAttachmentFixture(snapshot, second.id, newB);
    faults.reset();
    faults.failPuts((id) => id === second.id, true);

    await expect(backup.importSnapshot(JSON.parse(JSON.stringify(snapshot)))).rejects.toThrow('恢复失败且附件回滚未完成');

    expect(await faults.raw.get(first.id)).toEqual(newA);
    expect(await faults.raw.get(second.id)).toEqual(oldB);
    const journals = await driver.query<{ state: string; payload_json: string }>(
      'SELECT state, payload_json FROM attachment_restore_journal WHERE id = 1',
    );
    expect(journals).toHaveLength(1);
    expect(journals[0]!.state).toBe('prepared');
    const payload = JSON.parse(journals[0]!.payload_json) as {
      entries: Array<{ id: string; oldStageId: string | null }>;
    };
    const firstEntry = payload.entries.find((entry) => entry.id === first.id);
    expect(firstEntry?.oldStageId).toBeTruthy();
    await faults.raw.put(firstEntry!.oldStageId!, encodeText('bad-a'));
    await expect(recoverAttachmentRestore(driver, faults.raw)).rejects.toThrow('附件恢复回滚内容校验失败');
    expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toHaveLength(1);

    await faults.raw.put(firstEntry!.oldStageId!, oldA);
    expect(await recoverAttachmentRestore(driver, faults.raw)).toBe(true);
    expect((await faults.raw.listIds()).sort()).toEqual([first.id, second.id].sort());
    expect(await faults.raw.get(first.id)).toEqual(oldA);
    expect(await faults.raw.get(second.id)).toEqual(oldB);
    expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toEqual([]);
    const plans = await driver.query<{ title: string }>('SELECT title FROM plans');
    expect(plans).toEqual([{ title: plan.title }]);
  });

  it('数据库提交后收尾失败保留 committed 日志，恢复时补写缺失最终文件并清理旧附件', async () => {
    const { app, backup, driver, files } = await setup();
    const faults = installFileFaults(files);
    const { first, second } = await seedPlan(app);
    const snapshot = await exportSnapshot(app);
    const newA = encodeText('new-a');
    snapshot.tables['plans']![0]!['title'] = '恢复后计划';
    snapshot.files = { ...(snapshot.files ?? {}), [first.id]: encodeBase64(newA) };
    updateAttachmentFixture(snapshot, first.id, newA);
    delete snapshot.files[second.id];
    snapshot.tables['attachments'] = snapshot.tables['attachments']!.filter((row) => row['id'] !== second.id);
    faults.reset();
    faults.failGets((_id, call) => call === 2);

    await expect(backup.importSnapshot(JSON.parse(JSON.stringify(snapshot)))).rejects.toMatchObject({
      code: 'WORKSPACE_COMMITTED_PENDING', message: /数据已替换.*附件恢复.*重新打开应用/,
    });

    expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toEqual([
      { state: 'committed' },
    ]);
    expect(await faults.raw.get(first.id)).toEqual(newA);
    await faults.raw.delete(first.id);
    expect(await faults.raw.get(first.id)).toBeNull();
    await collectAttachmentGarbage({ driver, files: faults.raw });

    expect(await recoverAttachmentRestore(driver, faults.raw)).toBe(true);
    expect(await faults.raw.get(first.id)).toEqual(newA);
    expect(await faults.raw.listIds()).toEqual([first.id]);
    expect(await driver.query('SELECT state FROM attachment_restore_journal WHERE id = 1')).toEqual([]);
    expect(await driver.query('SELECT title FROM plans')).toEqual([{ title: '恢复后计划' }]);
  });
});
