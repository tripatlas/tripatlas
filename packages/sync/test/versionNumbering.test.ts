import { describe, expect, it } from 'vitest';

import {
  deriveItineraryVersionNumbering,
  type CanonicalValue,
  type ItineraryVersionNumbering,
  type PlanProjection,
  type ProjectedRegister,
} from '../src/index.js';

interface VersionFixture {
  id: string;
  opId: string;
  replicaId: string;
  replicaSeq: number;
  kind?: 'version' | 'snapshot';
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
    createdByMemberId: 'mem-1',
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
  }
  return {
    planId: 'plan-1',
    registers,
    conflicts: [],
    resolvedValues: {},
    lifecycle: 'alive',
    deleted: false,
    activeVersionId: null,
    activeVersionStatus: 'none',
  };
}

function numberingRecord(projection: PlanProjection): Record<string, ItineraryVersionNumbering> {
  return Object.fromEntries([...deriveItineraryVersionNumbering(projection).entries()].sort(([a], [b]) => a.localeCompare(b)));
}

describe('deriveItineraryVersionNumbering', () => {
  it('按来源副本与序号生成确定性编号，不受寄存器插入顺序影响', () => {
    const fixtures: VersionFixture[] = [
      { id: 'iv-c', opId: 'op-c', replicaId: 'replica-a', replicaSeq: 3 },
      { id: 'iv-b', opId: 'op-b', replicaId: 'replica-a', replicaSeq: 2 },
      { id: 'iv-a', opId: 'op-a', replicaId: 'replica-a', replicaSeq: 1 },
      { id: 'iv-snap', opId: 'op-snap', replicaId: 'replica-a', replicaSeq: 2, kind: 'snapshot' },
    ];
    const forward = numberingRecord(buildProjection(fixtures));
    const reversed = numberingRecord(buildProjection([...fixtures].reverse()));

    expect(reversed).toEqual(forward);
    expect(forward['iv-a']).toMatchObject({ kind: 'version', versionNo: 1, displayOrder: 1 });
    expect(forward['iv-b']).toMatchObject({ kind: 'version', versionNo: 2, displayOrder: 2 });
    expect(forward['iv-c']).toMatchObject({ kind: 'version', versionNo: 3, displayOrder: 3 });
    expect(forward['iv-snap']).toMatchObject({ kind: 'snapshot', versionNo: null, displayOrder: 0 });
  });

  it('跨副本按时间前缀与副本 ID 稳定排序，UUIDv7 同毫秒时按来源序号区分', () => {
    const fixtures: VersionFixture[] = [
      {
        id: 'iv-later',
        opId: '00000000-0100-7000-8000-000000000002',
        replicaId: 'replica-a',
        replicaSeq: 1,
      },
      {
        id: 'iv-earlier',
        opId: '00000000-0000-7000-8000-000000000001',
        replicaId: 'replica-a',
        replicaSeq: 9,
      },
      {
        id: 'iv-same-ms-second',
        opId: '00000000-0000-7000-8000-000000000003',
        replicaId: 'replica-b',
        replicaSeq: 2,
      },
    ];
    const numbered = numberingRecord(buildProjection(fixtures));
    expect(numbered['iv-earlier']?.versionNo).toBe(1);
    expect(numbered['iv-same-ms-second']?.versionNo).toBe(2);
    expect(numbered['iv-later']?.versionNo).toBe(3);
  });
});
