import { describe, expect, it } from 'vitest';
import {
  applyTripOps,
  buildTripFullEditPrompt,
  buildTripPatchPrompt,
  checkTripInEditScope,
  compileTrip,
  describeTripEditScope,
  normalizeTrip,
  normalizeTripEditScope,
  parseTripOutput,
  parseTripPatchValue,
  sliceTripForEdit,
  TripOpError,
  TripOpScopeError,
  validateTrip,
  type Trip,
  type TripDay,
  type TripOp,
  type TripEditScope,
} from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

function golden(): Trip {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
}

function blocking(trip: Trip) {
  return validateTrip(trip, ZHANGJIAJIE_PLAN).filter((issue) => issue.severity === 'blocking');
}

function makeDay(base: Trip, overrides: Partial<TripDay> = {}): TripDay {
  const source = base.days[1] ?? base.days[0]!;
  return {
    title: overrides.title ?? '慢游新一天',
    steps: overrides.steps ?? [
      { id: 'new-day-1', place: source.steps[0]!.place, do: '慢慢走，不赶点' },
    ],
    ...(overrides.meals !== undefined ? { meals: overrides.meals } : {}),
    ...(overrides.night !== undefined
      ? { night: overrides.night }
      : source.night
        ? { night: JSON.parse(JSON.stringify(source.night)) }
        : {}),
    ...(overrides.note !== undefined ? { note: overrides.note } : {}),
  };
}

describe('TripEditScope 规范化与范围守卫', () => {
  it('规范化：去重升序、过滤非法日号、空列表退化为整份', () => {
    expect(normalizeTripEditScope()).toEqual({ kind: 'all' });
    expect(normalizeTripEditScope({ kind: 'all' })).toEqual({ kind: 'all' });
    expect(
      normalizeTripEditScope({ kind: 'days', day_nos: [3, 1, 3, 0, -2, 2.5, 2] }),
    ).toEqual({ kind: 'days', day_nos: [1, 2, 3] });
    expect(normalizeTripEditScope({ kind: 'days', day_nos: [] })).toEqual({ kind: 'all' });
    expect(describeTripEditScope({ kind: 'days', day_nos: [2, 4] }, 4)).toBe(
      '只修改第 2、4 天（可在所选日期范围内按需重排、合并或拆分天数，具体以你返回的方案为准；其余天与全局字段保持不变）',
    );
    expect(describeTripEditScope({ kind: 'all' }, 4)).toContain('修改整份行程');
  });

  it('按天范围：日级/步骤/全局/地点操作越界抛 TripOpScopeError（带第几条 op）', () => {
    const base = golden();
    const scope: TripEditScope = { kind: 'days', day_nos: [2] };
    const day1Step = base.days[0]!.steps[0]!.id;
    const day2Step = base.days[1]!.steps[0]!.id;
    const day1Place = base.days[0]!.steps[0]!.place;

    const run = (ops: TripOp[]) => applyTripOps(base, ops, { scope });

    expect(() => run([{ op: 'setDayTitle', day_no: 1, title: '越界' }])).toThrow(TripOpScopeError);
    try {
      run([
        { op: 'setDayTitle', day_no: 2, title: '范围内' },
        { op: 'setDayTitle', day_no: 1, title: '越界' },
      ]);
      throw new Error('应当抛出范围错误');
    } catch (error) {
      expect(error).toBeInstanceOf(TripOpScopeError);
      expect((error as Error).message).toContain('第 2 条操作');
      expect((error as Error).message).toContain('第 1 天不在修改范围内');
      expect((error as Error).message).toContain('当前只改第 2 天');
    }

    // 范围内日级操作允许
    const changed = run([{ op: 'setDayTitle', day_no: 2, title: '范围内' }]);
    expect(changed.days[1]?.title).toBe('范围内');

    // 步骤操作按步骤当前所在天判定
    expect(() => run([{ op: 'setStepDo', step_id: day1Step, do: '越界' }])).toThrow(/范围外的第 1 天/);
    expect(run([{ op: 'setStepDo', step_id: day2Step, do: '范围内' }]).days[1]?.steps[0]?.do).toBe(
      '范围内',
    );

    // 跨天移动：源天与目标天都必须在范围内
    expect(() =>
      run([{ op: 'moveStep', step_id: day1Step, to_day_no: 2, to_index: 0 }]),
    ).toThrow(/范围外的第 1 天/);
    expect(() =>
      run([{ op: 'moveStep', step_id: day2Step, to_day_no: 1, to_index: 0 }]),
    ).toThrow(/不能把步骤移到范围外的第 1 天/);
    expect(
      run([{ op: 'moveStep', step_id: day2Step, to_day_no: 2, to_index: 0 }]).days[1]?.steps[0]?.id,
    ).toBe(day2Step);

    // 全局字段与整天重排仅整份可用
    for (const op of [
      { op: 'setTitle', title: '越界' },
      { op: 'setReminders', reminders: [] },
      { op: 'setExtras', extras: [] },
      { op: 'reorderDay', from_day_no: 1, to_day_no: 2 },
    ] as TripOp[]) {
      expect(() => run([op])).toThrow(TripOpScopeError);
    }
    expect(() => run([{ op: 'reorderDay', from_day_no: 1, to_day_no: 2 }])).toThrow(
      /只能重排完全落在所选日期内/,
    );

    // 按天范围也能加减天：只能把所选日期扩成多一天（插在所选日期内或紧邻其后）或从所选日期中删一天
    expect(() =>
      run([{ op: 'addDay', day_no: 4, day: makeDay(base, { title: '插在范围外' }) }]),
    ).toThrow(/第 4 天的插入位置不在修改范围内/);
    expect(() => run([{ op: 'removeDay', day_no: 1 }])).toThrow(/第 1 天不在修改范围内/);
    const expanded = run([
      { op: 'addDay', day_no: 2, day: makeDay(base, { title: '扩出来的新一天' }) },
      { op: 'setDayTitle', day_no: 2, title: '新天可继续编辑' },
      { op: 'setDayTitle', day_no: 3, title: '原第 2 天顺延后仍可编辑' },
    ]);
    expect(expanded.days).toHaveLength(5);
    expect(expanded.days[1]?.title).toBe('新天可继续编辑');
    expect(expanded.days[2]?.title).toBe('原第 2 天顺延后仍可编辑');
    expect(expanded.days[0]?.title).toBe(base.days[0]?.title);
    expect(expanded.days[3]?.title).toBe(base.days[2]?.title);
    expect(() =>
      run([
        { op: 'addDay', day_no: 3, day: makeDay(base, { title: '扩展在所选之后' }) },
        { op: 'setDayTitle', day_no: 1, title: '范围外仍拒绝' },
      ]),
    ).toThrow(/第 1 天不在修改范围内/);

    expect(() =>
      run([
        { op: 'removeDay', day_no: 2 },
        { op: 'setDayTitle', day_no: 2, title: '所选日期删完后不可继续改' },
      ]),
    ).toThrow(/所选日期已从行程中删除/);
    const twoDayScope: TripEditScope = { kind: 'days', day_nos: [2, 3] };
    const merged = applyTripOps(
      base,
      [
        { op: 'removeDay', day_no: 2 },
        { op: 'setDayTitle', day_no: 2, title: '原第 3 天前移后仍可编辑' },
      ],
      { scope: twoDayScope },
    );
    expect(merged.days).toHaveLength(3);
    expect(merged.days[1]?.title).toBe('原第 3 天前移后仍可编辑');
    expect(merged.days[0]?.title).toBe(base.days[0]?.title);

    // 地点被范围外天引用 → 不能改名/删除/覆盖；新地点可建
    expect(() => run([{ op: 'setPlaceName', place_id: day1Place, name: '越界改名' }])).toThrow(
      /被范围外的第 1 天引用/,
    );
    expect(() => run([{ op: 'removePlace', place_id: day1Place }])).toThrow(/范围外的第 1 天引用/);
    const added = run([
      {
        op: 'upsertPlace',
        place_id: 'local-only',
        place: { name: '新地点', type: 'spot' },
      },
      { op: 'setPlaceName', place_id: 'local-only', name: '新地点改名' },
    ]);
    expect(added.places['local-only']?.name).toBe('新地点改名');

    // replaceDay 选中日可用、范围外拒绝
    expect(() =>
      run([{ op: 'replaceDay', day_no: 1, day: makeDay(base) }]),
    ).toThrow(/第 1 天不在修改范围内/);
    const replaced = run([
      { op: 'replaceDay', day_no: 2, day: makeDay(base, { title: '整日替换' }) },
    ]);
    expect(replaced.days[1]?.title).toBe('整日替换');

    // 无 scope 时保持旧行为（全局操作允许）
    expect(applyTripOps(base, [{ op: 'setTitle', title: '无范围' }]).title).toBe('无范围');
  });
});

describe('天级整体操作：replaceDay / addDay / removeDay / reorderDay', () => {
  it('replaceDay：整日替换、释放旧步骤 id、缺省自动分配，重复 id/空天/空标题拒绝', () => {
    const base = golden();
    const oldDay2 = base.days[1]!;
    const otherDayStep = base.days[0]!.steps[0]!.id;
    const place = oldDay2.steps[0]!.place;

    // 显式复用被替换天的旧步骤 id 允许；缺省 id 自动分配
    const replaced = applyTripOps(base, [
      {
        op: 'replaceDay',
        day_no: 2,
        day: {
          title: '袁家界慢走',
          steps: [
            { id: oldDay2.steps[0]!.id, place, do: '复用旧 id' },
            { place, do: '自动分配 id' } as TripDay['steps'][number],
          ],
          ...(oldDay2.night ? { night: JSON.parse(JSON.stringify(oldDay2.night)) } : {}),
        },
      },
    ]);
    expect(replaced.days[1]?.title).toBe('袁家界慢走');
    expect(replaced.days[1]?.steps).toHaveLength(2);
    const generated = replaced.days[1]?.steps[1]?.id ?? '';
    expect(generated).toMatch(/^d2-\d+$/);
    expect(generated).not.toBe(oldDay2.steps[0]!.id);
    expect(blocking(replaced)).toEqual([]);
    // 入参未被修改
    expect(base.days[1]?.title).toBe(oldDay2.title);

    // 与其他天步骤 id 重复 → 拒绝
    expect(() =>
      applyTripOps(base, [
        {
          op: 'replaceDay',
          day_no: 2,
          day: { title: '重复', steps: [{ id: otherDayStep, place, do: '重复 id' }] },
        },
      ]),
    ).toThrow(/步骤 id/);
    // 空标题 / 空步骤 / 缺地点 → 拒绝
    expect(() =>
      applyTripOps(base, [{ op: 'replaceDay', day_no: 2, day: makeDay(base, { title: '' }) }]),
    ).toThrow(TripOpError);
    expect(() =>
      applyTripOps(base, [
        { op: 'replaceDay', day_no: 2, day: makeDay(base, { steps: [], title: '空天' }) },
      ]),
    ).toThrow(/至少|步骤/);
    expect(() =>
      applyTripOps(base, [
        {
          op: 'replaceDay',
          day_no: 2,
          day: { title: '坏地点', steps: [{ id: 'bad-1', place: 'missing', do: '去不存在的地方' }] },
        },
      ]),
    ).toThrow(/地点/);
  });

  it('addDay：按位置插入、后续天顺延、extras.day 同步、自动分配不冲突 id，编译按实际天数重算', () => {
    const base = golden();
    base.extras = [
      { day: 1, label: '出发礼包', low: 10, high: 20 },
      { day: 2, label: '第 2 天加餐', low: 30, high: 40 },
      { day: 4, label: '返程零食', low: 15, high: 25 },
    ];
    const oldTitles = base.days.map((day) => day.title);
    const autoIdDay = makeDay(base, {
      steps: [
        { place: base.days[1]!.steps[0]!.place, do: '慢慢走，不赶点' } as TripDay['steps'][number],
      ],
    });
    const next = applyTripOps(base, [{ op: 'addDay', day_no: 2, day: autoIdDay }]);
    expect(next.days).toHaveLength(5);
    expect(next.days[1]?.title).toBe('慢游新一天');
    expect(next.days.slice(2).map((day) => day.title)).toEqual(oldTitles.slice(1));
    expect(next.extras?.map((extra) => extra.day)).toEqual([1, 3, 5]);
    const newStepId = next.days[1]?.steps[0]?.id ?? '';
    expect(newStepId).toMatch(/^d2-\d+$/);
    expect(blocking(next)).toEqual([]);

    const compiled = compileTrip(normalizeTrip(next, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(compiled.view.days).toHaveLength(5);
    expect(compiled.view.meta.days).toBe(5);
    expect(compiled.view.meta.nights).toBe(4);
    expect(compiled.view.meta.date_to).toBe('2026-12-28');
    expect(compiled.view.meta.date_from).toBe('2026-12-24');

    // 未指定 day_no → 追加到末尾
    const appended = applyTripOps(golden(), [{ op: 'addDay', day: makeDay(golden()) }]);
    expect(appended.days).toHaveLength(5);
    expect(appended.days[4]?.title).toBe('慢游新一天');

    // 越界插入位置 / 重复步骤 id 拒绝
    expect(() =>
      applyTripOps(golden(), [{ op: 'addDay', day_no: 99, day: makeDay(golden()) }]),
    ).toThrow(TripOpError);
    expect(() =>
      applyTripOps(golden(), [
        { op: 'addDay', day_no: 2, day: makeDay(golden(), { steps: [{ id: 'd1-1', place: golden().days[1]!.steps[0]!.place, do: '重复' }] }) },
      ]),
    ).toThrow(/步骤 id/);
  });

  it('removeDay：至少保留 1 天、后续天前移、extras 删除或前移，编译日期与晚数随实际天数', () => {
    const base = golden();
    base.extras = [
      { day: 1, label: 'D1', low: 10, high: 20 },
      { day: 2, label: 'D2', low: 30, high: 40 },
      { day: 3, label: 'D3', low: 30, high: 40 },
      { day: 4, label: 'D4', low: 15, high: 25 },
    ];
    const oldTitles = base.days.map((day) => day.title);
    const next = applyTripOps(base, [{ op: 'removeDay', day_no: 2 }]);
    expect(next.days.map((day) => day.title)).toEqual([oldTitles[0], oldTitles[2], oldTitles[3]]);
    expect(next.extras?.map((extra) => `${extra.day}:${extra.label}`)).toEqual(['1:D1', '2:D3', '3:D4']);
    expect(blocking(next)).toEqual([]);

    const compiled = compileTrip(normalizeTrip(next, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(compiled.view.meta.days).toBe(3);
    expect(compiled.view.meta.nights).toBe(2);
    expect(compiled.view.meta.date_to).toBe('2026-12-26');

    // 只剩一天时不能再删
    const single = applyTripOps(base, [
      { op: 'removeDay', day_no: 1 },
      { op: 'removeDay', day_no: 1 },
      { op: 'removeDay', day_no: 1 },
    ]);
    expect(single.days).toHaveLength(1);
    expect(() => applyTripOps(single, [{ op: 'removeDay', day_no: 1 }])).toThrow(
      /至少需要保留 1 天/,
    );
  });

  it('reorderDay：移动整天并同步映射 extras.day（向前/向后/同日）', () => {
    const base = golden();
    base.extras = [
      { day: 1, label: 'D1', low: 10, high: 20 },
      { day: 2, label: 'D2', low: 30, high: 40 },
      { day: 4, label: 'D4', low: 15, high: 25 },
    ];
    const titles = base.days.map((day) => day.title);

    const forward = applyTripOps(base, [{ op: 'reorderDay', from_day_no: 4, to_day_no: 1 }]);
    expect(forward.days.map((day) => day.title)).toEqual([
      titles[3],
      titles[0],
      titles[1],
      titles[2],
    ]);
    expect(forward.extras?.map((extra) => `${extra.day}:${extra.label}`)).toEqual([
      '2:D1',
      '3:D2',
      '1:D4',
    ]);

    const backward = applyTripOps(base, [{ op: 'reorderDay', from_day_no: 2, to_day_no: 3 }]);
    expect(backward.days.map((day) => day.title)).toEqual([
      titles[0],
      titles[2],
      titles[1],
      titles[3],
    ]);
    expect(backward.extras?.map((extra) => `${extra.day}:${extra.label}`)).toEqual([
      '1:D1',
      '3:D2',
      '4:D4',
    ]);

    const same = applyTripOps(base, [{ op: 'reorderDay', from_day_no: 2, to_day_no: 2 }]);
    expect(same.days.map((day) => day.title)).toEqual(titles);
    expect(() =>
      applyTripOps(base, [{ op: 'reorderDay', from_day_no: 1, to_day_no: 9 }]),
    ).toThrow(/找不到/);
  });
});

describe('天数真源与日期推导（validateTrip / compileTrip / parseTripOutput）', () => {
  it('validateTrip：只有显式 expectedDays 才校验计划目标天数；无日期计划 extras.day 按实际天数', () => {
    const base = golden();
    const short = { ...base, days: base.days.slice(0, 3) };
    expect(validateTrip(short, ZHANGJIAJIE_PLAN).some((i) => i.code === 'TRIP_DAY_COUNT')).toBe(
      false,
    );
    expect(
      validateTrip(short, ZHANGJIAJIE_PLAN, { expectedDays: 4 }).some(
        (i) => i.code === 'TRIP_DAY_COUNT' && i.severity === 'blocking',
      ),
    ).toBe(true);
    expect(
      validateTrip(base, ZHANGJIAJIE_PLAN, { expectedDays: 4 }).some(
        (i) => i.code === 'TRIP_DAY_COUNT',
      ),
    ).toBe(false);

    // 计划没有日期且 days=0：extras.day 不再被误判超出（按 trip 实际 3 天）
    const noDatePlan = { ...ZHANGJIAJIE_PLAN, date_from: undefined, date_to: undefined, days: 0 };
    const withExtras: Trip = {
      ...short,
      extras: [
        { day: 1, label: 'D1', low: 10, high: 20 },
        { day: 3, label: 'D3', low: 10, high: 20 },
      ],
    };
    expect(validateTrip(withExtras, noDatePlan).filter((i) => i.code === 'TRIP_EXTRA_DAY')).toEqual(
      [],
    );
    // 超出实际天数（4 > 3）仍报
    const over: Trip = {
      ...short,
      extras: [{ day: 4, label: 'D4', low: 10, high: 20 }],
    };
    expect(validateTrip(over, ZHANGJIAJIE_PLAN).some((i) => i.code === 'TRIP_EXTRA_DAY')).toBe(
      true,
    );
  });

  it('compileTrip：按 trip.days.length 计算天数/晚数并推导返回日期；无出发日期时沿用计划返回日', () => {
    const base = golden();
    const short: Trip = { ...base, days: base.days.slice(0, 3) };
    const compiledShort = compileTrip(normalizeTrip(short, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(compiledShort.view.meta.days).toBe(3);
    expect(compiledShort.view.meta.nights).toBe(2);
    expect(compiledShort.view.meta.date_from).toBe('2026-12-24');
    expect(compiledShort.view.meta.date_to).toBe('2026-12-26');
    expect(compiledShort.view.days).toHaveLength(3);

    const noStartPlan = { ...ZHANGJIAJIE_PLAN, date_from: undefined };
    const compiledNoStart = compileTrip(normalizeTrip(base, noStartPlan), noStartPlan);
    expect(compiledNoStart.view.meta.days).toBe(4);
    expect(compiledNoStart.view.meta.date_to).toBe('2026-12-27');
  });

  it('parseTripOutput：生成路径显式传 expectedDays 时才因天数不符失败', () => {
    const base = golden();
    const mismatch = parseTripOutput(JSON.stringify(base), {
      plan: ZHANGJIAJIE_PLAN,
      expectedDays: 5,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.failure_kind).toBe('validation');
      expect(mismatch.issues.some((i) => i.code === 'TRIP_DAY_COUNT')).toBe(true);
    }
    const matched = parseTripOutput(JSON.stringify(base), {
      plan: ZHANGJIAJIE_PLAN,
      expectedDays: 4,
    });
    expect(matched.ok).toBe(true);
  });
});

describe('切片、提示词与补丁的修改范围', () => {
  it('sliceTripForEdit：按天范围只送选中天、补齐预算分类明细与 extras；整份送全部天', () => {
    const base = golden();
    base.extras = [{ day: 2, label: '加餐', low: 20, high: 30 }];
    const slice = sliceTripForEdit(base, ZHANGJIAJIE_PLAN, '把那天改慢一点', {
      kind: 'days',
      day_nos: [3],
    });
    expect(slice.scope).toEqual({ kind: 'days', day_nos: [3] });
    expect(slice.related_days).toEqual([3]);
    expect(slice.days).toHaveLength(1);
    expect(slice.days[0]?.title).toBe(base.days[2]?.title);
    expect(slice.extras).toEqual(base.extras);
    expect(slice.budget.by_category.length).toBeGreaterThan(0);
    expect(typeof slice.budget.per_person).toBe('number');
    // 只带选中天引用的地点（不夹带无关天的地点）
    const day3Places = new Set<string>(base.days[2]!.steps.map((step) => step.place));
    if (base.days[2]?.night) {
      day3Places.add(base.days[2].night.area);
      if (base.days[2].night.hotel) day3Places.add(base.days[2].night.hotel);
    }
    expect(Object.keys(slice.places).every((id) => day3Places.has(id))).toBe(true);

    const all = sliceTripForEdit(base, ZHANGJIAJIE_PLAN, '整体重排', { kind: 'all' });
    expect(all.scope).toEqual({ kind: 'all' });
    expect(all.related_days).toEqual([1, 2, 3, 4]);
    expect(all.days).toHaveLength(4);
  });

  it('补丁/整份提示词写入【修改范围】；parseTripPatchValue 越界补丁归为 invalid_op', () => {
    const base = golden();
    const scope: TripEditScope = { kind: 'days', day_nos: [2] };
    const patchPrompt = buildTripPatchPrompt({
      plan: ZHANGJIAJIE_PLAN,
      version_no: 2,
      current_trip: base,
      extra_requirements: '把第 2 天改轻松',
      scope,
    });
    expect(patchPrompt).toContain('【修改范围】');
    expect(patchPrompt).toContain('只修改第 2 天');

    const fullPrompt = buildTripFullEditPrompt({
      plan: ZHANGJIAJIE_PLAN,
      version_no: 2,
      current_trip: base,
      extra_requirements: '把第 1、3 天改轻松',
      scope: { kind: 'days', day_nos: [1, 3] },
    });
    expect(fullPrompt).toContain('【修改范围】');
    expect(fullPrompt).toContain('只修改第 1、3 天');
    expect(fullPrompt).toContain('本次只允许改选中日期（可在选中日期范围内按需重排、合并或拆分天数');
    expect(fullPrompt).toContain('范围外天、标题/决策要点/提醒必须原样保留');

    // 第 1 天越界 → invalid_op + TRIP_SCOPE_VIOLATION + 第几条操作说明
    const out = parseTripPatchValue(
      {
        reply: '越界改第 1 天',
        ops: [
          { op: 'setDayTitle', day_no: 2, title: '先改第 2 天' },
          { op: 'setDayTitle', day_no: 1, title: '再改第 1 天' },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.failure_kind).toBe('invalid_op');
      expect(out.message).toContain('补丁超出修改范围');
      expect(out.message).toContain('第 2 条操作');
      expect(out.issues[0]?.code).toBe('TRIP_SCOPE_VIOLATION');
    }

    // 按天范围不能删范围外的天；但可以把所选一天扩成两天、或删除所选的这一天
    const removeOutside = parseTripPatchValue(
      { ops: [{ op: 'removeDay', day_no: 1 }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(removeOutside.ok).toBe(false);
    if (!removeOutside.ok) {
      expect(removeOutside.failure_kind).toBe('invalid_op');
      expect(removeOutside.message).toContain('补丁超出修改范围');
    }
    const scopedAdd = parseTripPatchValue(
      {
        ops: [
          { op: 'addDay', day_no: 2, day: makeDay(base, { title: '扩出来的第 2 天' }) },
          { op: 'setDayTitle', day_no: 3, title: '原第 2 天顺延' },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(scopedAdd.ok).toBe(true);
    if (scopedAdd.ok) {
      expect(scopedAdd.trip.days).toHaveLength(5);
      expect(scopedAdd.trip.days[1]?.title).toBe('扩出来的第 2 天');
      expect(scopedAdd.trip.days[2]?.title).toBe('原第 2 天顺延');
      expect(scopedAdd.trip.days[0]?.title).toBe(base.days[0]?.title);
      expect(scopedAdd.view.meta.days).toBe(5);
    }
    const scopedRemove = parseTripPatchValue(
      { ops: [{ op: 'removeDay', day_no: 2 }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(scopedRemove.ok).toBe(true);
    if (scopedRemove.ok) {
      expect(scopedRemove.trip.days).toHaveLength(3);
      expect(scopedRemove.trip.days[1]?.title).toBe(base.days[2]?.title);
      expect(scopedRemove.view.meta.days).toBe(3);
    }

    // 只改选中第 2 天 → 通过并重新编译
    const good = parseTripPatchValue(
      {
        reply: '第二天换种节奏',
        ops: [{ op: 'setDayTitle', day_no: 2, title: '第二天慢游' }],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.trip.days[1]?.title).toBe('第二天慢游');
      expect(good.trip.days[0]?.title).toBe(base.days[0]?.title);
      expect(good.view.days).toHaveLength(4);
    }

    // 整份范围可增天并重新计算视图
    const added = parseTripPatchValue(
      { ops: [{ op: 'addDay', day_no: 4, day: makeDay(base, { title: '加一天' }) }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope: { kind: 'all' } },
    );
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.trip.days).toHaveLength(5);
      expect(added.view.meta.days).toBe(5);
      expect(added.view.meta.date_to).toBe('2026-12-28');
    }
  });

  it('范围天数不写死：选中区域可被 AI 拆成更多天或合并为更少天，其余天仍原样保留', () => {
    const base = golden();
    const scope: TripEditScope = { kind: 'days', day_nos: [2] };

    // 例如选“放慢节奏”后，AI 把所选第 2 天从 1 天拆成 3 天（+2 天）→ 接受
    const expanded = JSON.parse(JSON.stringify(base)) as Trip;
    const day2 = base.days[1]!;
    const pieces = ['第 2 天前半', '第 2 天中段', '第 2 天收尾'].map((title) => {
      const copy = JSON.parse(JSON.stringify(day2)) as TripDay;
      copy.title = title;
      copy.steps = copy.steps.map((step, index) => ({ ...step, id: `split-${index + 1}` }));
      return copy;
    });
    expanded.days.splice(1, 1, ...pieces);
    expect(expanded.days).toHaveLength(6);
    expect(checkTripInEditScope(base, expanded, scope)).toEqual([]);

    // 所选第 2 天也可以被整体合并掉（变成 0 天）→ 接受
    const removed = JSON.parse(JSON.stringify(base)) as Trip;
    removed.days.splice(1, 1);
    expect(removed.days).toHaveLength(3);
    expect(checkTripInEditScope(base, removed, scope)).toEqual([]);

    // 但借机改范围外第 1 天仍被拒绝
    const bad = JSON.parse(JSON.stringify(expanded)) as Trip;
    bad.days[0]!.title = '越界改第 1 天';
    expect(checkTripInEditScope(base, bad, scope).map((i) => i.path)).toContain('days');

    // 补丁协议同样支持多次 addDay/removeDay 任意增减所选区域的天数
    const extraDayA = makeDay(base, {
      title: '放慢后的第 2 天',
      steps: [{ id: 'extra-a', place: base.days[1]!.steps[0]!.place, do: '慢慢逛前半段' }],
    });
    const extraDayB = makeDay(base, {
      title: '放慢后的第 3 天',
      steps: [{ id: 'extra-b', place: base.days[1]!.steps[0]!.place, do: '慢慢逛后半段' }],
    });
    const parsed = parseTripPatchValue(
      {
        ops: [
          { op: 'addDay', day_no: 2, day: extraDayA },
          { op: 'addDay', day_no: 3, day: extraDayB },
          { op: 'setDayTitle', day_no: 4, title: '原第 2 天顺延到第 4 天' },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base, scope },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.trip.days).toHaveLength(6);
      expect(parsed.trip.days[3]?.title).toBe('原第 2 天顺延到第 4 天');
      expect(parsed.trip.days[0]?.title).toBe(base.days[0]?.title);
    }
  });

  it('checkTripInEditScope：整份 JSON 校验范围外天/全局字段/总天数/共享地点', () => {
    const base = golden();
    const scope: TripEditScope = { kind: 'days', day_nos: [2] };

    const good = applyTripOps(base, [{ op: 'setDayTitle', day_no: 2, title: '只改第 2 天' }]);
    expect(checkTripInEditScope(base, good, scope)).toEqual([]);

    const titleChanged = { ...good, title: '改了总标题' };
    expect(checkTripInEditScope(base, titleChanged, scope).map((i) => i.path)).toContain('title');

    const day1Changed = JSON.parse(JSON.stringify(good)) as Trip;
    day1Changed.days[0]!.title = '越界改第 1 天';
    expect(checkTripInEditScope(base, day1Changed, scope).map((i) => i.path)).toContain('days[0]');

    const dayRemoved = applyTripOps(good, [{ op: 'removeDay', day_no: 4 }]);
    expect(checkTripInEditScope(base, dayRemoved, scope).some((i) => i.path === 'days')).toBe(true);

    // 所选第 2 天扩成 2 天 / 压缩少 1 天：布局合法且通过校验
    const expanded = applyTripOps(base, [
      { op: 'addDay', day_no: 2, day: makeDay(base, { title: '扩出来的新一天' }) },
    ]);
    expect(checkTripInEditScope(base, expanded, scope)).toEqual([]);
    const compressed = applyTripOps(base, [{ op: 'removeDay', day_no: 2 }]);
    expect(checkTripInEditScope(base, compressed, scope)).toEqual([]);
    // 只选最后一天也能压缩：删掉后允许改写新的最后一天补上返程交通
    const lastDayScope: TripEditScope = { kind: 'days', day_nos: [4] };
    const shorterFromLast = applyTripOps(
      base,
      [
        { op: 'removeDay', day_no: 4 },
        { op: 'setDayTitle', day_no: 3, title: '新的最后一天' },
      ],
      { scope: lastDayScope },
    );
    expect(shorterFromLast.days).toHaveLength(3);
    expect(shorterFromLast.days[2]?.title).toBe('新的最后一天');
    expect(checkTripInEditScope(base, shorterFromLast, lastDayScope)).toEqual([]);
    // 压缩所选一天却顺手改了范围外第 1 天 → 仍拦截
    const compressedBad = JSON.parse(JSON.stringify(compressed)) as Trip;
    compressedBad.days[0]!.title = '顺手越界';
    expect(checkTripInEditScope(base, compressedBad, scope).map((i) => i.path)).toContain('days');
    // 多删一天（超出 ±1）→ 拦截
    const tooShort = applyTripOps(base, [
      { op: 'removeDay', day_no: 2 },
      { op: 'removeDay', day_no: 2 },
    ]);
    expect(checkTripInEditScope(base, tooShort, scope).some((i) => i.path === 'days')).toBe(true);

    const sharedPlaceId = base.days[0]!.steps[0]!.place;
    const sharedChanged = JSON.parse(JSON.stringify(good)) as Trip;
    sharedChanged.places[sharedPlaceId] = {
      ...sharedChanged.places[sharedPlaceId]!,
      name: '被改了名字的共享地点',
    };
    expect(checkTripInEditScope(base, sharedChanged, scope).map((i) => i.path)).toContain(
      `places.${sharedPlaceId}`,
    );

    // 整份范围不拦截
    expect(checkTripInEditScope(base, titleChanged, { kind: 'all' })).toEqual([]);
  });
});
