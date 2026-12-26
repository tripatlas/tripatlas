import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalValue, PlanProjection, ProjectedRegister } from '@tripatlas/sync';

import {
  LOCAL_MIGRATIONS,
  materializePlanProjection,
  migrate,
  type SqliteDriver,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = '2026-06-01T00:00:00.000Z';
const PLAN_ID = 'plan-version-order';

interface VersionFixture {
  id: string;
  opId: string;
  replicaId: string;
  replicaSeq: number;
  kind?: 'version' | 'snapshot';
  deletedAt?: string;
}

async function openDriver(): Promise<SqliteDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-version-no-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  return driver;
}

async function seedPlan(driver: SqliteDriver): Promise<void> {
  await driver.execute(
    `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
       member_roles_json, owner_user_id, revision, created_at, updated_at)
     VALUES (?, '版本编号计划', '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
    [PLAN_ID, NOW, NOW],
  );
}

function contentValue(fixture: VersionFixture): CanonicalValue {
  return {
    title: fixture.id,
    dayCount: 0,
    data: {},
    phases: [],
    fingerprint: 'fp',
    contractVersion: '1',
    rendererVersion: '1',
    source: 'manual',
    importLevel: 'L0',
    note: '',
    createdByMemberId: 'mem-owner',
    ...(fixture.kind === 'snapshot' ? { kind: 'snapshot' } : {}),
  };
}

function buildProjection(fixtures: readonly VersionFixture[]): PlanProjection {
  const registers: Record<string, ProjectedRegister> = {};
  for (const fixture of fixtures) {
    const value = contentValue(fixture);
    registers[`itineraryVersion/${fixture.id}/content`] = {
      status: 'resolved',
      value,
      valueHash: `hash-${fixture.id}`,
      candidates: [
        {
          opId: fixture.opId,
          origin: { replicaId: fixture.replicaId, replicaSeq: fixture.replicaSeq },
          value,
          valueHash: `hash-${fixture.id}`,
        },
      ],
    };
    if (fixture.deletedAt) {
      registers[`itineraryVersion/${fixture.id}/lifecycle`] = {
        status: 'resolved',
        value: { deleted: true, deletedAt: fixture.deletedAt },
        valueHash: `lifecycle-${fixture.id}`,
        candidates: [
          {
            opId: `lifecycle-${fixture.opId}`,
            origin: { replicaId: fixture.replicaId, replicaSeq: fixture.replicaSeq },
            value: { deleted: true, deletedAt: fixture.deletedAt },
            valueHash: `lifecycle-${fixture.id}`,
          },
        ],
      };
    }
  }
  return {
    planId: PLAN_ID,
    registers,
    conflicts: [],
    resolvedValues: {},
    lifecycle: 'alive',
    deleted: false,
    activeVersionId: 'iv-a',
    activeVersionStatus: 'active',
  };
}

async function readVersions(driver: SqliteDriver): Promise<Array<Record<string, unknown>>> {
  const rows = await driver.query<Record<string, unknown>>(
    `SELECT id, kind, version_no, display_order, deleted_at
     FROM itinerary_versions WHERE plan_id = ? ORDER BY id`,
    [PLAN_ID],
  );
  return rows;
}

describe('materializePlanProjection version_no determinism', () => {
  it('同一投影在不同到达顺序与两端物化后得到相同编号，墓碑占号不复用，快照不占号', async () => {
    const fixtures: VersionFixture[] = [
      { id: 'iv-b', opId: 'op-iv-b', replicaId: 'replica-local', replicaSeq: 3 },
      { id: 'iv-a', opId: 'op-iv-a', replicaId: 'replica-local', replicaSeq: 1 },
      { id: 'iv-deleted', opId: 'op-iv-deleted', replicaId: 'replica-local', replicaSeq: 2, deletedAt: '2026-06-02T00:00:00.000Z' },
      { id: 'iv-snap', opId: 'op-iv-snap', replicaId: 'replica-local', replicaSeq: 4, kind: 'snapshot' },
    ];
    const projection = buildProjection(fixtures);

    const first = await openDriver();
    await seedPlan(first);
    // 设备 A 先仅收到较晚创建的 iv-b，再收到其余版本（顺序与寄存器无关）。
    await materializePlanProjection(first, buildProjection([fixtures[0]!]), { now: NOW });
    await materializePlanProjection(first, projection, { now: NOW });

    const second = await openDriver();
    await seedPlan(second);
    await materializePlanProjection(second, projection, { now: NOW });

    const rows = await readVersions(first);
    expect(rows).toEqual(await readVersions(second));
    expect(rows).toEqual([
      { id: 'iv-a', kind: 'version', version_no: 1, display_order: 1, deleted_at: null },
      { id: 'iv-b', kind: 'version', version_no: 3, display_order: 3, deleted_at: null },
      { id: 'iv-deleted', kind: 'version', version_no: 2, display_order: 2, deleted_at: '2026-06-02T00:00:00.000Z' },
      { id: 'iv-snap', kind: 'snapshot', version_no: null, display_order: 0, deleted_at: null },
    ]);
  });
});
