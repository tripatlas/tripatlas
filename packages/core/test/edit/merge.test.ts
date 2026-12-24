import { describe, expect, it } from 'vitest';

import { mergeTripDraft, tripValuesEqual, unresolvedMergeConflicts } from '../../src/edit/merge.js';
import type { Trip } from '../../src/trip/types.js';

function baseTrip(): Trip {
  return {
    v: 1,
    title: '云岭两日',
    summary: ['慢走古村'],
    places: {
      p1: { name: '古村', type: 'spot', city: '云岭' },
      p2: { name: '山谷', type: 'spot', city: '云岭' },
    },
    days: [
      {
        title: '抵达云岭',
        note: '轻装',
        steps: [
          { id: 's1', place: 'p1', slot: 'morning', do: '逛古村' },
          { id: 's2', place: 'p2', slot: 'afternoon', do: '走山谷' },
        ],
      },
      {
        title: '返程',
        steps: [{ id: 's3', place: 'p1', slot: 'morning', do: '买特产' }],
      },
    ],
  };
}

function cloneTrip(trip: Trip): Trip {
  return structuredClone(trip);
}

describe('mergeTripDraft', () => {
  it('无基线时整份采用草稿', () => {
    const current = baseTrip();
    const draft = cloneTrip(current);
    draft.title = '新计划';
    const result = mergeTripDraft({ base: null, current, draft });
    expect(result.merged.title).toBe('新计划');
    expect(result.conflicts).toEqual([]);
    expect(result.identicalToCurrent).toBe(false);
  });

  it('同一行程合并后与当前一致', () => {
    const trip = baseTrip();
    const result = mergeTripDraft({ base: trip, current: trip, draft: cloneTrip(trip) });
    expect(result.identicalToCurrent).toBe(true);
    expect(result.conflicts).toEqual([]);
  });

  it('合并双方互不重叠的字段修改', () => {
    const base = baseTrip();
    const current = cloneTrip(base);
    current.days[0]!.steps[0]!.do = '清晨逛古村';
    const draft = cloneTrip(base);
    draft.days[0]!.note = '带水';
    draft.places.p2!.name = '后山谷地';
    const result = mergeTripDraft({ base, current, draft });
    expect(result.conflicts).toEqual([]);
    expect(result.merged.days[0]!.steps[0]!.do).toBe('清晨逛古村');
    expect(result.merged.days[0]!.note).toBe('带水');
    expect(result.merged.places.p2!.name).toBe('后山谷地');
  });

  it('同一字段双方改成不同内容时产生冲突并按选择解决', () => {
    const base = baseTrip();
    const current = cloneTrip(base);
    current.days[0]!.steps[0]!.do = '当前安排';
    const draft = cloneTrip(base);
    draft.days[0]!.steps[0]!.do = '草稿安排';
    const pending = mergeTripDraft({ base, current, draft });
    expect(pending.conflicts).toHaveLength(1);
    expect(pending.conflicts[0]!.path).toBe('days.1.steps.s1.do');
    expect(pending.merged.days[0]!.steps[0]!.do).toBe('当前安排');
    expect(unresolvedMergeConflicts(pending.conflicts, {})).toHaveLength(1);

    const chosenDraft = mergeTripDraft({
      base,
      current,
      draft,
      resolutions: { 'days.1.steps.s1.do': 'draft' },
    });
    expect(chosenDraft.merged.days[0]!.steps[0]!.do).toBe('草稿安排');
    expect(unresolvedMergeConflicts(chosenDraft.conflicts, { 'days.1.steps.s1.do': 'draft' })).toEqual([]);
  });

  it('双方各自新增的地点都保留，当前侧在前', () => {
    const base = { ...baseTrip(), places: {} };
    const current = cloneTrip(base);
    current.places = { a: { name: '当前新增', type: 'spot' } };
    const draft = cloneTrip(base);
    draft.places = { b: { name: '草稿新增', type: 'spot' } };
    const result = mergeTripDraft({ base, current, draft });
    expect(Object.keys(result.merged.places)).toEqual(['a', 'b']);
    expect(result.conflicts).toEqual([]);
  });

  it('草稿删除节点而当前修改该节点时视为冲突', () => {
    const base = baseTrip();
    const current = cloneTrip(base);
    current.days[0]!.steps[0]!.do = '当前修改';
    const draft = cloneTrip(base);
    draft.days[0]!.steps = draft.days[0]!.steps.filter((step) => step.id !== 's1');
    const result = mergeTripDraft({ base, current, draft });
    expect(result.conflicts.some((conflict) => conflict.path === 'days.1.steps.s1')).toBe(true);
  });

  it('单侧重新排序直接采用，双方不同排序产生冲突', () => {
    const base = baseTrip();
    const current = cloneTrip(base);
    current.days[0]!.steps = [current.days[0]!.steps[1]!, current.days[0]!.steps[0]!];
    const draft = cloneTrip(base);
    draft.days[0]!.steps[0]!.do = '草稿补充说明';
    const oneSided = mergeTripDraft({ base, current, draft });
    expect(oneSided.conflicts).toEqual([]);
    expect(oneSided.merged.days[0]!.steps.map((step) => step.id)).toEqual(['s2', 's1']);
    expect(oneSided.merged.days[0]!.steps[1]!.do).toBe('草稿补充说明');

    const draftReordered = cloneTrip(base);
    draftReordered.days[0]!.steps = [draftReordered.days[0]!.steps[1]!, draftReordered.days[0]!.steps[0]!];
    // 当前只改了 do，草稿只重排：不冲突
    const compatible = mergeTripDraft({
      base,
      current: cloneTrip({ ...base, days: [{ ...base.days[0]!, steps: [{ ...base.days[0]!.steps[0]!, do: '当前改' }, base.days[0]!.steps[1]!] }, base.days[1]!] }),
      draft: draftReordered,
    });
    expect(compatible.conflicts).toEqual([]);
    expect(compatible.merged.days[0]!.steps.map((step) => step.id)).toEqual(['s2', 's1']);
    expect(compatible.merged.days[0]!.steps.find((step) => step.id === 's1')!.do).toBe('当前改');

    const otherCurrent = cloneTrip(base);
    otherCurrent.days[0]!.steps = [
      { ...otherCurrent.days[0]!.steps[1]!, do: '当前改' },
      otherCurrent.days[0]!.steps[0]!,
    ];
    const conflicting = mergeTripDraft({ base, current: otherCurrent, draft: draftReordered });
    // 当前既重排又改字段，草稿重排：顺序仅草稿重排，字段单侧修改
    expect(conflicting.conflicts).toEqual([]);
    expect(conflicting.merged.days[0]!.steps.map((step) => step.id)).toEqual(['s2', 's1']);
  });

  it('双方不同顺序且都重排时产生顺序冲突并支持选择', () => {
    const base: Trip = {
      v: 1,
      title: '顺序',
      places: {
        a: { name: 'A', type: 'spot' },
        b: { name: 'B', type: 'spot' },
        c: { name: 'C', type: 'spot' },
      },
      days: [
        {
          title: 'D1',
          steps: [
            { id: 'a', place: 'a', do: 'A' },
            { id: 'b', place: 'b', do: 'B' },
            { id: 'c', place: 'c', do: 'C' },
          ],
        },
      ],
    };
    const current = cloneTrip(base);
    current.days[0]!.steps = [current.days[0]!.steps[1]!, current.days[0]!.steps[0]!, current.days[0]!.steps[2]!];
    const draft = cloneTrip(base);
    draft.days[0]!.steps = [draft.days[0]!.steps[0]!, draft.days[0]!.steps[2]!, draft.days[0]!.steps[1]!];
    const result = mergeTripDraft({ base, current, draft });
    expect(result.conflicts.map((conflict) => conflict.path)).toEqual(['days.1.steps.$order']);
    expect(result.merged.days[0]!.steps.map((step) => step.id)).toEqual(['b', 'a', 'c']);
    const chosen = mergeTripDraft({
      base,
      current,
      draft,
      resolutions: { 'days.1.steps.$order': 'draft' },
    });
    expect(chosen.merged.days[0]!.steps.map((step) => step.id)).toEqual(['a', 'c', 'b']);
  });

  it('相等比较忽略对象键顺序', () => {
    const a = baseTrip();
    const b = { ...cloneTrip(a), places: { p1: { ...a.places.p1! }, p2: { ...a.places.p2! } } };
    expect(tripValuesEqual(a, b)).toBe(true);
  });
});
