import { describe, expect, it } from 'vitest';
import type { ItineraryVersionDetail, Plan, DraftRecord, WorkspaceStore } from '../../src/index.js';
import type { ItineraryService } from '../../src/services/itineraryService.js';
import {
  addDaysToIsoDate,
  computeDraftPlanSync,
  createDraftService,
  describeDraftPlanSync,
  planDayCount,
  planDaysFromRange,
} from '../../src/index.js';
import { ZHANGJIAJIE_GOLDEN } from '../fixtures/zhangjiajie.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';

function tripWithDays(count: number) {
  const trip = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
  trip.days = trip.days.slice(0, count);
  return trip;
}

function makePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    id: 'p1',
    title: '计划',
    origin: '长沙',
    destinations: ['张家界'],
    travelers: 1,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: '2026-05-01T00:00:00.000Z',
    updated_at: '2026-05-01T00:00:00.000Z',
    revision: 2,
    ...overrides,
  };
}

function makeDraft(trip: DraftRecord['trip'], overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    id: 'draft_1',
    planId: 'p1',
    baseVersionId: 'ver_active',
    baseVersionNo: 1,
    trip,
    payload: {} as DraftRecord['payload'],
    sourceChannel: 'local_ai_edit',
    status: 'pending',
    createdAt: '2026-05-02T00:00:00.000Z',
    ...overrides,
  };
}

function setup(plan: Plan, draft: DraftRecord, activeTrip: DraftRecord['trip'] | null) {
  const base = createMemoryWorkspaceStore();
  const draftMap = new Map<string, DraftRecord>([[draft.id, draft]]);
  const store: WorkspaceStore = {
    ...base,
    drafts: {
      async listByPlan(planId) {
        return [...draftMap.values()].filter((item) => item.planId === planId);
      },
      async findById(id) {
        return draftMap.get(id);
      },
      async insert(next) {
        draftMap.set(next.id, next);
      },
      async update(next) {
        draftMap.set(next.id, next);
      },
    },
    async transaction(work) {
      return work(store);
    },
  };
  const saved: Array<{ planId: string; input: Record<string, unknown> }> = [];
  const itinerary = {
    async getActive() {
      return activeTrip ? ({ trip: activeTrip } as ItineraryVersionDetail) : null;
    },
    async saveVersion(planId: string, input: Record<string, unknown>) {
      saved.push({ planId, input });
      return { id: 'ver_new', planId, trip: input['trip'] } as unknown as ItineraryVersionDetail;
    },
  } as unknown as ItineraryService;
  const drafts = createDraftService({ store, itinerary });
  return { store, drafts, saved, draftMap };
}

describe('draftPlanSync 纯函数', () => {
  it('日期加减与区间天数（含跨月/闰年/非法输入）', () => {
    expect(addDaysToIsoDate('2026-05-01', 2)).toBe('2026-05-03');
    expect(addDaysToIsoDate('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDaysToIsoDate('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysToIsoDate('2026/05/01', 1)).toBeNull();
    expect(addDaysToIsoDate('', 1)).toBeNull();

    expect(planDaysFromRange('2026-05-01', '2026-05-04')).toBe(4);
    expect(planDaysFromRange('2026-05-01', '2026-05-01')).toBe(1);
    expect(planDaysFromRange('2026-05-04', '2026-05-01')).toBe(0);
    expect(planDaysFromRange(null, '2026-05-04')).toBe(0);
  });

  it('planDayCount：显式 days 优先，其次日期区间，否则 0', () => {
    expect(planDayCount({ days: 6, start_date: '2026-05-01', end_date: '2026-05-04' })).toBe(6);
    expect(planDayCount({ days: null, start_date: '2026-05-01', end_date: '2026-05-04' })).toBe(4);
    expect(planDayCount({ start_date: '2026-05-01', end_date: '2026-05-04' })).toBe(4);
    expect(planDayCount({})).toBe(0);
  });

  it('computeDraftPlanSync：仅天数变化时同步返回日期与显式天数', () => {
    const unchanged = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04', days: 4 },
      4,
      4,
    );
    expect(unchanged.patch).toEqual({});
    expect(unchanged.sync.will_update).toBe(false);

    const shorter = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04', days: null },
      4,
      3,
    );
    expect(shorter.patch).toEqual({ end_date: '2026-05-03' });
    expect(shorter.sync).toMatchObject({
      days_before: 4,
      days_after: 3,
      start_date: '2026-05-01',
      end_date_before: '2026-05-04',
      end_date_after: '2026-05-03',
      plan_days_synced: false,
      will_update: true,
    });

    const withDaysColumn = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04', days: 4 },
      4,
      5,
    );
    expect(withDaysColumn.patch).toEqual({ end_date: '2026-05-05', days: 5 });
    expect(withDaysColumn.sync.plan_days_synced).toBe(true);

    // 无出发日期：不改日期；只有显式 days 列会同步
    const noStart = computeDraftPlanSync({ days: 4, start_date: null, end_date: null }, 4, 3);
    expect(noStart.patch).toEqual({ days: 3 });
    expect(noStart.sync.start_date).toBeNull();
    expect(noStart.sync.end_date_after).toBeNull();
    expect(noStart.sync.will_update).toBe(true);
    expect(computeDraftPlanSync({}, 4, 3).sync.will_update).toBe(false);

    // 返回日期已匹配但显式天数不一致 → 仍同步 days
    const onlyDays = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-03', days: 4 },
      4,
      3,
    );
    expect(onlyDays.patch).toEqual({ days: 3 });
    expect(onlyDays.sync).toMatchObject({
      end_date_before: '2026-05-03',
      end_date_after: '2026-05-03',
      plan_days_synced: true,
      will_update: true,
    });

    // 首版草稿（before=0）：按计划日期/天数推算采纳前天数
    const firstDraft = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04' },
      0,
      3,
    );
    expect(firstDraft.sync.days_before).toBe(4);
    expect(firstDraft.patch).toEqual({ end_date: '2026-05-03' });
  });

  it('describeDraftPlanSync：生成评审页提前告知文案', () => {
    const shorter = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04' },
      4,
      3,
    ).sync;
    expect(describeDraftPlanSync(shorter)).toBe(
      '行程天数 4→3，计划返回日期 2026-05-04→2026-05-03，采纳后生效',
    );
    const onlyDays = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-03', days: 4 },
      4,
      3,
    ).sync;
    expect(describeDraftPlanSync(onlyDays)).toBe('行程天数 4→3，计划天数同步为 3，采纳后生效');
    const noStart = computeDraftPlanSync({ days: 4 }, 4, 3).sync;
    expect(describeDraftPlanSync(noStart)).toBe('行程天数 4→3，计划天数同步为 3，采纳后生效');
    expect(describeDraftPlanSync({ ...noStart, will_update: false })).toBeNull();
    expect(describeDraftPlanSync(null)).toBeNull();
    const first = computeDraftPlanSync(
      { start_date: '2026-05-01', end_date: '2026-05-04' },
      0,
      3,
    ).sync;
    expect(describeDraftPlanSync(first)).toBe(
      '行程天数 4→3，计划返回日期 2026-05-04→2026-05-03，采纳后生效',
    );
  });
});

describe('本地 draftService 采纳时同步计划日期', () => {
  it('天数变化且有出发日期：更新计划返回日期与 revision，并标记草稿已采纳', async () => {
    const plan = makePlan({ date_from: '2026-05-01', date_to: '2026-05-04', revision: 2 });
    const draft = makeDraft(tripWithDays(3));
    const { store, drafts, saved } = setup(plan, draft, tripWithDays(4));
    await store.plans.insert(plan);

    const version = await drafts.adopt('draft_1');
    expect(version.id).toBe('ver_new');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.input['trip']).toEqual(tripWithDays(3));
    expect(saved[0]?.input['note']).toBe('采纳 AI 编辑草稿');
    const updatedPlan = await store.plans.findById('p1');
    expect(updatedPlan?.date_to).toBe('2026-05-03');
    expect(updatedPlan?.date_from).toBe('2026-05-01');
    expect(updatedPlan?.revision).toBe(3);
    const adopted = await store.drafts.findById('draft_1');
    expect(adopted?.status).toBe('adopted');
    expect(adopted?.adoptedVersionId).toBe('ver_new');
  });

  it('无出发日期或天数不变：不改计划日期与 revision', async () => {
    const noStart = makePlan({ date_to: '2026-05-04', revision: 2 });
    const setupNoStart = setup(noStart, makeDraft(tripWithDays(3)), tripWithDays(4));
    await setupNoStart.store.plans.insert(noStart);
    await setupNoStart.drafts.adopt('draft_1');
    const keptNoStart = await setupNoStart.store.plans.findById('p1');
    expect(keptNoStart?.date_to).toBe('2026-05-04');
    expect(keptNoStart?.revision).toBe(2);

    const sameDays = makePlan({ date_from: '2026-05-01', date_to: '2026-05-04', revision: 2 });
    const setupSame = setup(sameDays, makeDraft(tripWithDays(4)), tripWithDays(4));
    await setupSame.store.plans.insert(sameDays);
    await setupSame.drafts.adopt('draft_1');
    const keptSame = await setupSame.store.plans.findById('p1');
    expect(keptSame?.date_to).toBe('2026-05-04');
    expect(keptSame?.revision).toBe(2);
  });

  it('首版草稿（无生效版本）按计划日期算天数并同步返回日期；重复采纳拒绝', async () => {
    const plan = makePlan({ date_from: '2026-05-01', date_to: '2026-05-04', revision: 0 });
    const draft = makeDraft(tripWithDays(3), { baseVersionId: null, baseVersionNo: 0 });
    const { store, drafts } = setup(plan, draft, null);
    await store.plans.insert(plan);
    await drafts.adopt('draft_1');
    expect((await store.plans.findById('p1'))?.date_to).toBe('2026-05-03');
    await expect(drafts.adopt('draft_1')).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
