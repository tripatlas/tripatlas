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

import {
  collectAttachmentGarbage,
  createSqliteBackupPort,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createMemoryAttachmentFileStore } from '../src/index.js';
import { createNodeAttachmentFileStore, createNodeSqliteDriver } from '../src/nodeDriver.js';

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
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets,
    transport: aiTransport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
  });
  const probeStore: ProbeStore = {
    async insert() {},
    async list() { return []; },
    async count() { return 301; },
  };
  const probe = createProbeService({ store: probeStore, clock, ids });
  return { dir, driver, store, app, secrets, probe, files, capabilities: createCapabilityProfile('local') };
}

describe('local workspace app', () => {
  it('runs the local plan → version → expense → settlement flow and persists across reopen', async () => {
    const { app, dir, driver } = await setup();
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
      trip: {
        contract_version: '2.0', renderer_version: '1.3', title: '成都四日',
        meta: { travelers: 2, origin: '上海', destinations: ['成都'], date_from: '2026-05-01', date_to: '2026-05-04', days: 4, nights: 3 },
        overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
        days: [
          { day_no: 1, date: '2026-05-01', title: '抵达', place_keys: [], slots: { morning: '出发', afternoon: '入住', evening: '火锅' } },
        ],
        places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {},
        budget_items: [
          { id: 'b1', day_no: 1, category: '住宿', item: '酒店', low: 300, high: 500, count_basis: 'per_group' },
          { id: 'b2', day_no: 1, category: '餐饮', item: '正餐', low: 100, high: 200, count_basis: 'per_person' },
        ],
      },
    });
    expect(trip.versionNo).toBe(1);
    expect(trip.isActive).toBe(true);

    const expense = await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '餐饮', payment_method: '微信',
      payer_id: members[0]!.id, amount: 10000, unit_basis: 'per_group', split_mode: 'equal',
      participants: [members[0]!.id, friend.id],
    });
    expect(expense.shares[members[0]!.id]).toBe(5000);
    expect(expense.shares[friend.id]).toBe(5000);

    const settlement = await app.expenses.settlement(plan.id);
    expect(settlement.total_cents).toBe(10000);
    expect(settlement.settlement.balanced).toBe(true);
    expect(settlement.settlement.transfers[0]).toMatchObject({ from: friend.id, to: members[0]!.id, amount: 5000 });

    await driver.close();
    const reopened = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(reopened);
    await reopened.open();
    const reopenedStore = createSqliteWorkspaceStore(reopened);
    const reopenedApp = createWorkspaceApp({
      store: reopenedStore, clock: { nowIso: () => '2026-06-01T00:00:00.000Z' },
      ids: { newId: () => 'reopen-1' }, secrets: memorySecrets(),
      transport: { async send() { return { status: 200, bodyText: '{}' }; } },
      backup: createSqliteBackupPort(reopened, undefined, createMemoryAttachmentFileStore()),
    });
    const summaries = await reopenedApp.plans.list();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.itinerary_version_count).toBe(1);
    expect(summaries[0]?.expense_total_cents).toBe(10000);
    // 预算估算口径：avgOf(300+100, 500+200) = 550（与服务端摘要一致，不是逐项 high 相加 700）
    expect(summaries[0]?.budget_estimate_yuan).toBe(550);
    await reopened.close();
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

  it('不自动迁移旧行程数据，并拒绝旧分类输入', async () => {
    const { app, store, driver } = await setup();
    const plan = await app.plans.create({
      title: '旧数据', origin: '上海', destinations: ['北京'], date_from: '2026-05-01', date_to: '2026-05-02', travelers: 1, preferences: {},
    });
    const version = await app.itinerary.saveVersion(plan.id, {
      trip: {
        contract_version: '2.0', renderer_version: '1.3', title: '旧数据迁移',
        meta: { travelers: 1, origin: '上海', destinations: ['北京'], date_from: '2026-05-01', date_to: '2026-05-02', days: 2, nights: 1 },
        overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
        days: [{ day_no: 1, date: '2026-05-01', title: '出发', place_keys: [], slots: { morning: '出发', afternoon: '抵达', evening: '休息' } }],
        places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {},
        budget_items: [{ id: 'b1', day_no: 1, category: '城际交通', item: '机票', low: 1000, high: 1500, count_basis: 'per_person' }],
      },
    });
    await driver.execute('UPDATE itinerary_versions SET data_json = ? WHERE id = ?', [
      JSON.stringify({
        ...version.data,
        budget_items: [{ day_no: 1, category: '机票', item: '机票', low: 1000, high: 1500, count_basis: 'per_person' }],
      }),
      version.id,
    ]);
    const loaded = await store.itinerary.findById(plan.id, version.id);
    expect(loaded?.data.budget_items?.[0]?.category).toBe('机票');
    expect(loaded?.data.budget_items?.[0]?.id).toBeUndefined();

    const owner = (await app.members.list(plan.id))[0]!;
    await expect(app.expenses.create(plan.id, {
      occurred_on: '2026-05-01', category: '机票' as never, payment_method: '微信', payer_id: owner.id,
      amount: 10000, unit_basis: 'per_group', split_mode: 'equal', participants: [owner.id],
    })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('exports standalone HTML, backs up and restores the whole workspace', async () => {
    const { app } = await setup();
    const plan = await app.plans.create({
      title: '备份测试', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const trip = await app.itinerary.saveVersion(plan.id, {
      trip: {
        contract_version: '2.0', renderer_version: '1.3', title: '备份测试',
        meta: { travelers: 1, origin: '', destinations: [], date_from: '', date_to: '', days: 1, nights: 0 },
        overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
        days: [{ day_no: 1, title: '第一天', place_keys: [], slots: { morning: '上午', afternoon: '下午', evening: '晚上' } }],
        places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {}, budget_items: [],
      },
    });
    const exported = await app.data.exportHtml(plan.id);
    expect(exported.filename).toContain('备份测试');
    expect(exported.html).toContain('<!DOCTYPE html>');
    expect(exported.bytes).toBeGreaterThan(1000);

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

  it('generates a local AI draft through the injected transport and adopts it', async () => {
    const requests: AiHttpRequest[] = [];
    const tripPayload = {
      trip: {
        contract_version: '2.0', renderer_version: '1.3', title: '杭州两日',
        meta: { travelers: 1, origin: '上海', destinations: ['杭州'], date_from: '2026-06-01', date_to: '2026-06-02', days: 2, nights: 1 },
        overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
        days: [
          { day_no: 1, title: '第一天', place_keys: [], slots: { morning: '西湖', afternoon: '灵隐', evening: '河坊街' } },
          { day_no: 2, title: '第二天', place_keys: [], slots: { morning: '早餐', afternoon: '返程', evening: '休息' } },
        ],
        places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {}, budget_items: [],
      },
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
      protocol: 'openai_chat', baseUrl: 'https://openrouter.ai/api/v1', model: 'demo/free', apiKey: 'sk-or-test-secret',
    });
    expect(secrets.values.get('ai.apiKey')).toBe('sk-or-test-secret');
    const config = await app.ai.getConfig();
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
    const generationBody = requests[1]?.body ?? '';
    expect(generationBody).toContain('node_key');
    expect(generationBody).toContain('1.5');

    const version = await app.drafts.adopt(result.draft!.id);
    expect(version.source).toBe('ai');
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
