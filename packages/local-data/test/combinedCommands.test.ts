import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceApp,
  type AiTransport,
  type DraftRecord,
  type SecretStore,
  type WorkspaceStore,
} from '@tripatlas/core';

import {
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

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

function minimalTrip(title: string) {
  return {
    contract_version: '2.0', renderer_version: '1.5', title,
    meta: {
      travelers: 1, origin: '上海', destinations: ['杭州'], date_from: '2026-05-01',
      date_to: '2026-05-02', days: 2, nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
    days: [
      { day_no: 1, date: '2026-05-01', title: '第一天', place_keys: [], slots: { morning: '西湖', afternoon: '灵隐', evening: '休息' } },
    ],
    places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {}, budget_items: [],
  };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-combined-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const baseStore = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `op-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() { return { status: 200, bodyText: '{}' }; },
  };

  let outerTransactions = 0;
  let failNextItineraryInsert = false;
  const wrapTxStore = (tx: WorkspaceStore): WorkspaceStore => {
    const wrapped: WorkspaceStore = {
      ...tx,
      itinerary: {
        ...tx.itinerary,
        async insert(detail) {
          if (failNextItineraryInsert) {
            failNextItineraryInsert = false;
            throw new Error('injected itinerary insert failure');
          }
          return tx.itinerary.insert(detail);
        },
      },
      async transaction(work) {
        // 嵌套调用复用当前事务，不再额外开启新事务。
        return work(wrapped);
      },
    };
    return wrapped;
  };
  const store: WorkspaceStore = {
    ...baseStore,
    async transaction(work) {
      outerTransactions += 1;
      return baseStore.transaction(async (tx) => work(wrapTxStore(tx)));
    },
  };

  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
  });

  return {
    app,
    store,
    baseStore,
    getOuterTransactions: () => outerTransactions,
    resetOuterTransactions: () => { outerTransactions = 0; },
    failNextItineraryInsert: () => { failNextItineraryInsert = true; },
  };
}

function draftFor(planId: string, title: string): DraftRecord {
  return {
    id: 'draft-1',
    planId,
    baseVersionId: null,
    baseVersionNo: 0,
    payload: minimalTrip(title),
    sourceChannel: 'ai_generate',
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('绑定空间组合命令单事务', () => {
  it('模板实例化在一个事务内创建计划与行程，失败时整体回滚', async () => {
    const ctx = await setup();
    const template = await ctx.app.templates.createFromTrip('模板行程', minimalTrip('模板行程'));

    ctx.failNextItineraryInsert();
    ctx.resetOuterTransactions();
    await expect(ctx.app.templates.instantiate(template.id)).rejects.toThrow('injected itinerary insert failure');
    expect(ctx.getOuterTransactions()).toBe(1);
    expect(await ctx.app.plans.list(true)).toHaveLength(0);

    ctx.resetOuterTransactions();
    const instantiated = await ctx.app.templates.instantiate(template.id);
    expect(ctx.getOuterTransactions()).toBe(1);
    expect(instantiated.plan.title).toBe('模板行程');
    expect(instantiated.version).toMatchObject({ planId: instantiated.plan.id, versionNo: 1, isActive: true });
    expect(await ctx.app.itinerary.listVersions(instantiated.plan.id)).toHaveLength(1);
  });

  it('导入行程在一个事务内读取计划并保存版本，失败时不残留版本', async () => {
    const ctx = await setup();
    const plan = await ctx.app.plans.create({
      title: '导入目标', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const before = await ctx.store.plans.findById(plan.id);
    const raw = JSON.stringify({ trip: minimalTrip('导入行程') });

    ctx.failNextItineraryInsert();
    ctx.resetOuterTransactions();
    await expect(ctx.app.data.importIntoPlan(plan.id, raw)).rejects.toThrow('injected itinerary insert failure');
    expect(ctx.getOuterTransactions()).toBe(1);
    expect(await ctx.app.itinerary.listVersions(plan.id)).toHaveLength(0);
    expect((await ctx.store.plans.findById(plan.id))?.revision).toBe(before?.revision);

    ctx.resetOuterTransactions();
    const imported = await ctx.app.data.importIntoPlan(plan.id, raw);
    expect(ctx.getOuterTransactions()).toBe(1);
    expect(imported.version.versionNo).toBe(1);
    expect(imported.version.source).toBe('import');
    expect(await ctx.app.itinerary.listVersions(plan.id)).toHaveLength(1);
  });

  it('草稿采纳在一个事务内落版本并回写草稿状态，失败时草稿保持待处理', async () => {
    const ctx = await setup();
    const plan = await ctx.app.plans.create({
      title: '草稿计划', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    await ctx.baseStore.drafts.insert(draftFor(plan.id, 'AI 草稿'));

    ctx.failNextItineraryInsert();
    ctx.resetOuterTransactions();
    await expect(ctx.app.drafts.adopt('draft-1')).rejects.toThrow('injected itinerary insert failure');
    expect(ctx.getOuterTransactions()).toBe(1);
    expect((await ctx.app.drafts.get('draft-1')).status).toBe('pending');
    expect(await ctx.app.itinerary.listVersions(plan.id)).toHaveLength(0);

    ctx.resetOuterTransactions();
    const version = await ctx.app.drafts.adopt('draft-1');
    expect(ctx.getOuterTransactions()).toBe(1);
    expect(version.source).toBe('ai');
    const adopted = await ctx.app.drafts.get('draft-1');
    expect(adopted.status).toBe('adopted');
    expect(adopted.adoptedVersionId).toBe(version.id);
  });
});
