import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceApp,
  type AiTransport,
  type SecretStore,
} from '@tripatlas/core';

import { createMemoryAttachmentFileStore, LOCAL_MIGRATIONS, migrate } from '../src/index.js';
import { createSqliteBackupPort, createSqliteWorkspaceStore } from '../src/workspaceStore.js';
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

async function openApp() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-snapshot-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `u-${(seq += 1)}` };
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
  });
  return { app, driver, store };
}

function trip(title: string) {
  return minimalTrip(title);
}

describe('itinerary snapshots', () => {
  it('keeps snapshots out of version numbers and seals them into the next numbered version', async () => {
    const { app } = await openApp();
    const plan = await app.plans.create({
      title: '快照测试', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const v1 = await app.itinerary.saveVersion(plan.id, { trip: trip('第一版') });
    expect(v1.versionNo).toBe(1);
    expect(v1.kind).toBe('version');

    const snapshot = await app.itinerary.saveVersion(plan.id, {
      trip: trip('未封存修改'),
      mode: 'snapshot',
      baseVersionId: v1.id,
      expectedActiveVersionId: v1.id,
    });
    expect(snapshot.kind).toBe('snapshot');
    expect(snapshot.versionNo).toBe(0);
    expect(snapshot.derivedFromVersionId).toBe(v1.id);

    const versions = await app.itinerary.listVersions(plan.id);
    expect(versions.map((version) => version.id)).toEqual([v1.id]);
    const bundle = await app.itinerary.getBundle(plan.id);
    expect(bundle.active?.id).toBe(snapshot.id);
    expect(bundle.active?.kind).toBe('snapshot');
    expect(bundle.activeDetail?.trip.title).toBe('未封存修改');
    expect(bundle.versions.map((version) => version.id)).toEqual([v1.id]);

    const sealed = await app.itinerary.saveVersion(plan.id, {
      trip: snapshot.trip,
      mode: 'version',
      baseVersionId: snapshot.id,
      expectedActiveVersionId: snapshot.id,
    });
    expect(sealed.kind).toBe('version');
    expect(sealed.versionNo).toBe(2);
    expect(sealed.derivedFromVersionId).toBe(v1.id);
    const afterSeal = await app.itinerary.listVersions(plan.id);
    expect(afterSeal.map((version) => version.id)).toEqual([sealed.id, v1.id]);
    expect((await app.itinerary.getBundle(plan.id)).active?.id).toBe(sealed.id);
  });

  it('does not create a version when nothing changed, and reverts active snapshot to baseline on undo-to-baseline', async () => {
    const { app } = await openApp();
    const plan = await app.plans.create({
      title: '无变化测试', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const v1 = await app.itinerary.saveVersion(plan.id, { trip: trip('第一版') });
    const noop = await app.itinerary.saveVersion(plan.id, {
      trip: trip('第一版'),
      expectedActiveVersionId: v1.id,
    });
    expect(noop.id).toBe(v1.id);
    expect(await app.itinerary.listVersions(plan.id)).toHaveLength(1);

    const snapshot = await app.itinerary.saveVersion(plan.id, {
      trip: trip('改了'),
      mode: 'snapshot',
      baseVersionId: v1.id,
    });
    expect(snapshot.kind).toBe('snapshot');
    const reverted = await app.itinerary.saveVersion(plan.id, {
      trip: trip('第一版'),
      mode: 'snapshot',
      baseVersionId: snapshot.id,
    });
    expect(reverted.id).toBe(v1.id);
    expect(reverted.kind).toBe('version');
    const bundle = await app.itinerary.getBundle(plan.id);
    expect(bundle.active?.id).toBe(v1.id);
    expect(await app.itinerary.listVersions(plan.id)).toHaveLength(1);
  });

  it('keeps only the active snapshot, the newest unreferenced snapshot, and referenced snapshots', async () => {
    const { app, driver, store } = await openApp();
    const plan = await app.plans.create({
      title: '快照回收', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const v1 = await app.itinerary.saveVersion(plan.id, { trip: trip('第一版') });
    const sA = await app.itinerary.saveVersion(plan.id, {
      trip: trip('修改A'), mode: 'snapshot', baseVersionId: v1.id,
    });
    await driver.execute(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload_json, source_channel, status, created_at)
       VALUES ('draft-a', ?, 1, ?, ?, 'platform_ai', 'pending', '2026-01-01T00:00:00.000Z')`,
      [plan.id, sA.id, JSON.stringify(trip('草稿'))],
    );
    const sB = await app.itinerary.saveVersion(plan.id, {
      trip: trip('修改B'), mode: 'snapshot', baseVersionId: v1.id,
    });
    const sC = await app.itinerary.saveVersion(plan.id, {
      trip: trip('修改C'), mode: 'snapshot', baseVersionId: v1.id,
    });
    const liveIds = (await store.itinerary.listSnapshots(plan.id)).map((snapshot) => snapshot.id);
    expect(liveIds).toEqual(expect.arrayContaining([sA.id, sB.id, sC.id]));

    const sD = await app.itinerary.saveVersion(plan.id, {
      trip: trip('修改D'), mode: 'snapshot', baseVersionId: v1.id,
    });
    const after = (await store.itinerary.listSnapshots(plan.id)).map((snapshot) => snapshot.id);
    expect(after).toEqual(expect.arrayContaining([sA.id, sC.id, sD.id]));
    expect(after).not.toContain(sB.id);
  });
});
