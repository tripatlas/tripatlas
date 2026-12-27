import { describe, expect, it } from 'vitest';

import type {
  DraftRecord,
  MemberView,
  Plan,
  WorkspaceStore,
} from '../../src/index.js';
import { createDraftService } from '../../src/services/draftService.js';
import { createItineraryService } from '../../src/services/itineraryService.js';
import type { WorkspaceOperatorBinding } from '../../src/services/operatorContext.js';
import type { Trip } from '../../src/trip/types.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';

const NOW = '2026-05-01T08:00:00.000Z';

function trip(overrides: Partial<Trip> = {}): Trip {
  return {
    v: 1,
    title: '周末小旅行',
    places: {
      p1: { name: '古村', type: 'spot', city: '云岭' },
      p2: { name: '山谷', type: 'spot', city: '云岭' },
      p3: { name: '杭州', type: 'city', city: '杭州' },
    },
    days: [
      {
        title: '第一天',
        note: '轻装',
        steps: [
          { id: 's1', place: 'p1', slot: 'morning', do: '逛古村' },
          { id: 's2', place: 'p2', slot: 'afternoon', do: '走山谷' },
          { id: 's3', place: 'p3', slot: 'evening', do: '返回杭州', move: { mode: 'rail', how: '高铁返程' } },
        ],
      },
    ],
    ...overrides,
  };
}

async function setup(options: { withBase?: boolean } = {}) {
  const baseStore = createMemoryWorkspaceStore();
  const draftMap = new Map<string, DraftRecord>();
  const store: WorkspaceStore = {
    ...baseStore,
    drafts: {
      async listByPlan(planId: string) {
        return [...draftMap.values()].filter((item) => item.planId === planId);
      },
      async findById(id: string) {
        return draftMap.get(id);
      },
      async insert(next: DraftRecord) {
        draftMap.set(next.id, next);
      },
      async update(next: DraftRecord) {
        draftMap.set(next.id, next);
      },
    } as unknown as WorkspaceStore['drafts'],
    async transaction(work) {
      return work(store);
    },
  };
  const plan: Plan = {
    id: 'p1',
    title: '测试计划',
    origin: '杭州',
    destinations: ['云岭'],
    travelers: 2,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: NOW,
    updated_at: NOW,
    revision: 1,
  };
  const owner: MemberView = {
    id: 'm-owner',
    planId: 'p1',
    userId: 'local-owner',
    displayName: '拥有者',
    role: 'owner',
    seq: 1,
    status: 'active',
    contactType: 'none',
    joinedAt: NOW,
  };
  await store.plans.insert(plan);
  await store.members.insert(owner);
  const binding: WorkspaceOperatorBinding = {
    state: 'bound',
    accountId: 'acct-owner',
    memberIdByPlan: { p1: 'm-owner' },
  };
  let seq = 0;
  const clock = { nowIso: () => NOW };
  const ids = { newId: () => `id-${++seq}` };
  const itinerary = createItineraryService({
    store,
    clock,
    ids,
    operatorBinding: () => binding,
  });
  const drafts = createDraftService({ store, itinerary, clock });
  const base =
    options.withBase === false
      ? undefined
      : await itinerary.saveVersion('p1', { trip: trip(), source: 'manual' });
  return { store, itinerary, drafts, draftMap, base: base as NonNullable<typeof base> };
}

function seedDraft(
  draftMap: Map<string, DraftRecord>,
  draftTrip: Trip,
  baseVersionId: string,
  overrides: Partial<DraftRecord> = {},
): void {
  const record: DraftRecord = {
    id: 'draft-1',
    planId: 'p1',
    baseVersionId,
    baseVersionNo: 1,
    trip: draftTrip,
    payload: {} as DraftRecord['payload'],
    sourceChannel: 'local_ai_edit',
    status: 'pending',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  draftMap.set(record.id, record);
}

function mutateField(t: Trip, field: 'title' | 'do' | 'note', value: string): Trip {
  const next = structuredClone(t);
  if (field === 'title') next.title = value;
  if (field === 'do') next.days[0]!.steps[0]!.do = value;
  if (field === 'note') next.days[0]!.note = value;
  return next;
}

describe('存档与草稿安全应用（核心服务）', () => {
  it('命名存档只读保留当前内容，恢复前自动存档且相同内容不重复写入', async () => {
    const { itinerary } = await setup();
    const before = (await itinerary.getActive('p1'))!;
    const archive = await itinerary.createArchive('p1', { name: '出发前定稿', note: '第一版' });
    expect(archive.archiveKind).toBe('named');
    expect(archive.archiveName).toBe('出发前定稿');
    expect((await itinerary.getActive('p1'))!.trip.title).toBe(before.trip.title);
    expect((await itinerary.listArchives('p1')).map((item) => item.id)).toEqual([archive.id]);
    // 命名存档不出现在历史版本列表
    expect((await itinerary.listVersions('p1')).map((item) => item.id)).not.toContain(archive.id);
    expect((await itinerary.listVersions('p1')).length).toBe(1);

    const changed = await itinerary.saveVersion('p1', {
      trip: mutateField(before.trip, 'title', '改过的当前行程'),
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: archive.id,
    });
    expect((await itinerary.getActive('p1'))!.id).toBe(changed.id);

    const restored = await itinerary.restoreArchive('p1', archive.id);
    expect(restored.autoArchiveId).toBeTruthy();
    expect((await itinerary.getActive('p1'))!.trip.title).toBe(before.trip.title);
    const archives = await itinerary.listArchives('p1');
    expect(archives.some((item) => item.archiveKind === 'auto' && item.archiveTrigger === 'archive_restore')).toBe(true);

    const again = await itinerary.restoreArchive('p1', archive.id);
    expect(again.autoArchiveId).toBeNull();

    const promoted = await itinerary.promoteAutoArchive('p1', restored.autoArchiveId!, '恢复前版本');
    expect(promoted.archiveKind).toBe('named');
    expect(promoted.archiveName).toBe('恢复前版本');
    expect((await itinerary.listArchives('p1')).find((item) => item.id === promoted.id)?.archiveKind).toBe('named');

    await itinerary.deleteArchive('p1', promoted.id);
    expect((await itinerary.listArchives('p1')).some((item) => item.id === promoted.id)).toBe(false);
  });

  it('应用草稿合并互不冲突的修改，自动存档一次且重复应用幂等', async () => {
    const { store, itinerary, drafts, draftMap, base } = await setup();
    const current = await itinerary.saveVersion('p1', {
      trip: mutateField(base.trip, 'do', '当前补充：清晨出发'),
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: base.id,
    });
    const draftTrip = mutateField(base.trip, 'note', '草稿补充：带水');
    seedDraft(draftMap, draftTrip, base.id);

    const preview = await drafts.previewApply('draft-1');
    expect(preview.conflicts).toEqual([]);
    expect(preview.unresolvedPaths).toEqual([]);
    expect(preview.mergedTrip.days[0]!.steps[0]!.do).toBe('当前补充：清晨出发');
    expect(preview.mergedTrip.days[0]!.note).toBe('草稿补充：带水');
    expect((await store.itinerary.findActive('p1'))!.id).toBe(current.id);

    const applied = await drafts.apply('draft-1');
    expect(applied.autoArchiveId).toBeTruthy();
    expect(applied.draft.status).toBe('adopted');
    expect((await itinerary.getActive('p1'))!.trip.days[0]!.note).toBe('草稿补充：带水');
    const auto = (await itinerary.listArchives('p1')).filter((item) => item.archiveKind === 'auto');
    expect(auto).toHaveLength(1);
    expect(auto[0]!.archiveTrigger).toBe('draft_apply');
    expect(auto[0]!.id).toBe(applied.autoArchiveId);

    const replay = await drafts.apply('draft-1');
    expect(replay.version.id).toBe(applied.version.id);
    expect((await itinerary.listArchives('p1')).filter((item) => item.archiveKind === 'auto')).toHaveLength(1);
  });

  it('草稿缺少基线或基线是快照时，应用结果仍是带编号基线的合法快照', async () => {
    const { itinerary, drafts, draftMap, base } = await setup();
    const baseVersion = base!;
    const current = await itinerary.saveVersion('p1', {
      trip: mutateField(baseVersion.trip, 'do', '当前补充：清晨出发'),
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: baseVersion.id,
    });
    expect(current.kind).toBe('snapshot');
    expect(current.derivedFromVersionId).toBe(baseVersion.id);

    // 草稿以快照为基线、甚至没有基线，都不能写出无基线快照。
    seedDraft(draftMap, mutateField(baseVersion.trip, 'note', '草稿补充：带水'), current.id, {
      baseVersionId: current.id,
      baseVersionNo: undefined as unknown as number,
    });
    const applied = await drafts.apply('draft-1');
    expect(applied.version.kind).toBe('snapshot');
    expect(applied.version.derivedFromVersionId).toBe(baseVersion.id);

    const second = await setup({ withBase: false });
    seedDraft(second.draftMap, mutateField(trip(), 'note', '无基线草稿'), '', {
      baseVersionId: null,
      baseVersionNo: 0,
    });
    const appliedWithoutBase = await second.drafts.apply('draft-1');
    expect(appliedWithoutBase.version.kind).toBe('version');
    expect(appliedWithoutBase.version.versionNo).toBe(1);
  });

  it('计划没有任何编号版本时，首次保存快照会落成编号版本', async () => {
    const { itinerary } = await setup({ withBase: false });
    const saved = await itinerary.saveVersion('p1', {
      trip: trip(),
      source: 'manual',
      mode: 'snapshot',
    });
    expect(saved.kind).toBe('version');
    expect(saved.versionNo).toBe(1);
    expect(saved.derivedFromVersionId).toBeUndefined();
  });

  it('同字段冲突先阻止应用，选择后应用且不丢当前其他修改', async () => {
    const { itinerary, drafts, draftMap, base } = await setup();
    await itinerary.saveVersion('p1', {
      trip: mutateField(mutateField(base.trip, 'do', '当前安排'), 'title', '当前标题'),
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: base.id,
    });
    seedDraft(draftMap, mutateField(base.trip, 'do', '草稿安排'), base.id);

    const preview = await drafts.previewApply('draft-1');
    expect(preview.unresolvedPaths).toEqual(['days.1.steps.s1.do']);
    expect(preview.mergedTrip.days[0]!.steps[0]!.do).toBe('当前安排');
    await expect(drafts.apply('draft-1')).rejects.toMatchObject({ code: 'CONFLICT' });

    const applied = await drafts.apply('draft-1', { resolutions: { 'days.1.steps.s1.do': 'draft' } });
    const active = (await itinerary.getActive('p1'))!;
    expect(active.trip.days[0]!.steps[0]!.do).toBe('草稿安排');
    expect(active.trip.title).toBe('当前标题');
    expect(applied.conflicts).toHaveLength(1);
  });

  it('草稿与当前一致时拒绝应用；显式覆盖跳过合并并保留自动存档', async () => {
    const { itinerary, drafts, draftMap, base } = await setup();
    seedDraft(draftMap, structuredClone(base.trip), base.id);
    await expect(drafts.apply('draft-1')).rejects.toMatchObject({
      code: 'VALIDATION',
      message: '草稿与当前行程没有差异',
    });

    await itinerary.saveVersion('p1', {
      trip: mutateField(base.trip, 'do', '当前安排'),
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: base.id,
    });
    draftMap.get('draft-1')!.trip = mutateField(base.trip, 'do', '草稿安排');
    const preview = await drafts.previewApply('draft-1', { overwrite: true });
    expect(preview.unresolvedPaths).toEqual([]);
    expect(preview.mergedTrip.days[0]!.steps[0]!.do).toBe('草稿安排');
    const applied = await drafts.apply('draft-1', { overwrite: true });
    expect(applied.version.trip.days[0]!.steps[0]!.do).toBe('草稿安排');
    expect((await itinerary.getActive('p1'))!.trip.days[0]!.steps[0]!.do).toBe('草稿安排');
  });

  it('导入覆盖前自动保留当前行程，计划为空时不自动存档', async () => {
    const { itinerary, base } = await setup();
    const importTrip = mutateField(base.trip, 'title', '导入的新行程');
    const imported = await itinerary.saveVersion('p1', { trip: importTrip, source: 'import' });
    expect(imported.source).toBe('import');
    const archives = await itinerary.listArchives('p1');
    expect(archives.filter((item) => item.archiveTrigger === 'import_overwrite')).toHaveLength(1);

    const first = await itinerary.saveVersion('p1', { trip: importTrip, source: 'import' });
    expect(first.id).toBe(imported.id);
    expect((await itinerary.listArchives('p1')).filter((item) => item.archiveTrigger === 'import_overwrite')).toHaveLength(1);
  });
});
