import { describe, expect, it } from 'vitest';
import {
  applyTripOps,
  compileTrip,
  effectiveStepSlot,
  isSyntheticSegmentId,
  nextMoveMode,
  nextStepId,
  normalizeTrip,
  opsForAddPlaceToDay,
  opsForCycleSegmentMode,
  opsForMovePlaceToDay,
  opsForRemovePlaceFromDay,
  opsForRemoveSegmentMove,
  opsForReorderPlace,
  opsForReorderPlaceByKey,
  opsForSetSegmentMode,
  opsForTextEdit,
  opsForUpdateSegmentMove,
  TripOpError,
  validateTrip,
  type SegmentMovePatch,
  type Trip,
  type TripOp,
} from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

function golden(): Trip {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
}

function compiled(trip: Trip) {
  return compileTrip(normalizeTrip(trip, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
}

describe('行程语义操作 applyTripOps', () => {
  it('不修改入参，按顺序应用多个操作', () => {
    const base = golden();
    const before = JSON.stringify(base);
    const next = applyTripOps(base, [
      { op: 'setTitle', title: '张家界慢游' },
      { op: 'setDayTitle', day_no: 2, title: '袁家界与杨家界' },
      { op: 'setDayNote', day_no: 2, note: null },
      { op: 'setSummary', summary: ['少换酒店', '预算内'] },
    ]);
    expect(JSON.stringify(base)).toBe(before);
    expect(next.title).toBe('张家界慢游');
    expect(next.days[1]?.title).toBe('袁家界与杨家界');
    expect(next.days[1]?.note).toBeUndefined();
    expect(next.summary).toEqual(['少换酒店', '预算内']);
    expect(validateTrip(next, ZHANGJIAJIE_PLAN).filter((i) => i.severity === 'blocking')).toEqual([]);
  });

  it('setSlotText 把合成文案按「；」拆回同一时段的步骤并去掉编译器附加的规范名', () => {
    const base = golden();
    // 第 1 天下午有 d1-2、d1-3 两个步骤：合成文案应能拆回两步
    const next = applyTripOps(base, [
      { op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '乘大巴到武陵源放行李；步行去标志门踩点' },
    ]);
    const afternoonSteps =
      next.days[0]?.steps.filter((s, i) => effectiveStepSlot(next.days[0]!, i) === 'afternoon') ?? [];
    expect(afternoonSteps.map((s) => s.do)).toEqual(['乘大巴到武陵源放行李', '步行去标志门踩点']);
    const viewAfter = compiled(next).view;
    expect(viewAfter.days[0]?.slots.afternoon).toContain('乘大巴到武陵源放行李');
    expect(viewAfter.days[0]?.slots.afternoon).toContain('步行去标志门踩点');
    // 只有一个步骤的时段（第 1 天上午）：整段文案落到该步骤
    const single = applyTripOps(base, [
      { op: 'setSlotText', day_no: 1, slot: 'morning', text: '清早坐高铁去张家界' },
    ]);
    expect(single.days[0]?.steps[0]?.do).toBe('清早坐高铁去张家界');
    // 空文案把该时段各步骤置为「自由安排」，不破坏结构
    const cleared = applyTripOps(base, [{ op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '' }]);
    expect(cleared.days[0]?.steps.filter((s, i) => effectiveStepSlot(cleared.days[0]!, i) === 'afternoon').every((s) => s.do === '自由安排')).toBe(true);
  });

  it('setSlotText 多步骤时段拒绝段数或空段不匹配，不再静默沿用旧文案', () => {
    const base = golden();
    // 第 1 天下午有 2 个步骤：少一段、尾分号、多一段都必须明确失败，且不修改原行程。
    const before = JSON.stringify(base);
    expect(() =>
      applyTripOps(base, [{ op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '只写一段' }]),
    ).toThrow(TripOpError);
    expect(() =>
      applyTripOps(base, [{ op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '第一段；' }]),
    ).toThrow(TripOpError);
    expect(() =>
      applyTripOps(base, [{ op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '第一段；第二段；第三段' }]),
    ).toThrow(TripOpError);
    expect(JSON.stringify(base)).toBe(before);

    // 两段一一对应时两步都换成新文案，重编译不会残留旧半步或重复。
    const replaced = applyTripOps(base, [
      { op: 'setSlotText', day_no: 1, slot: 'afternoon', text: '新第一段；新第二段' },
    ]);
    const afternoon = replaced.days[0]?.steps.filter((_, i) => effectiveStepSlot(replaced.days[0]!, i) === 'afternoon') ?? [];
    expect(afternoon.map((step) => step.do)).toEqual(['新第一段', '新第二段']);
    const rendered = compiled(replaced).view.days[0]?.slots.afternoon ?? '';
    expect(rendered).toBe('新第一段；新第二段');
    expect(rendered).not.toContain('标志门');

    // 单步骤时段的「；」是正文标点，整段归该步骤。
    const single = applyTripOps(base, [
      { op: 'setSlotText', day_no: 1, slot: 'morning', text: '坐高铁；再打车去酒店' },
    ]);
    expect(single.days[0]?.steps[0]?.do).toBe('坐高铁；再打车去酒店');
  });

  it('setSlotOverview 与 opsForTextEdit 只改时段总览一段描述：可含分号、可留空，不改步骤也不自动补地点', () => {
    const base = golden();
    const before = JSON.stringify(base);
    const beforeSteps = JSON.stringify(base.days[0]?.steps);
    const ops = opsForTextEdit(base, 'day:1:slot:afternoon', '1');
    expect(ops).toEqual([{ op: 'setSlotOverview', day_no: 1, slot: 'afternoon', text: '1' }]);
    const next = applyTripOps(base, ops);
    expect(JSON.stringify(base)).toBe(before);
    expect(JSON.stringify(next.days[0]?.steps)).toBe(beforeSteps);
    expect(next.days[0]?.slot_overviews?.afternoon).toBe('1');

    const view = compiled(next).view;
    expect(view.days[0]?.slots.afternoon).toBe('1');
    expect(view.days[0]?.slots.afternoon).not.toContain('（');
    expect(view.days[0]?.timeline?.some((item) => item.key === 'd1-slot-afternoon')).toBe(true);
    expect(view.days[0]?.timeline?.some((item) => item.kind === 'place')).toBe(true);

    // 自然出现的「；」与括号按原文保留，不拆分、不追加或剥离地点后缀。
    const raw = applyTripOps(base, [
      { op: 'setSlotOverview', day_no: 1, slot: 'morning', text: ' 先退房；再去机场（带护照） ' },
    ]);
    expect(compiled(raw).view.days[0]?.slots.morning).toBe('先退房；再去机场（带护照）');

    // 留空：显式隐藏时段总览，不回落拼接旧步骤文案；地点卡片与步骤正文原样保留。
    const cleared = applyTripOps(next, [
      { op: 'setSlotOverview', day_no: 1, slot: 'afternoon', text: '' },
    ]);
    const clearedView = compiled(cleared).view;
    expect(clearedView.days[0]?.slots.afternoon).toBe('');
    expect(clearedView.days[0]?.timeline?.some((item) => item.key === 'd1-slot-afternoon')).toBe(false);
    expect(clearedView.days[0]?.timeline?.some((item) => item.kind === 'place')).toBe(true);
    expect(validateTrip(cleared, ZHANGJIAJIE_PLAN).filter((item) => item.severity === 'blocking')).toEqual([]);
    expect(cleared.days[0]?.steps[1]?.do).toBe(next.days[0]?.steps[1]?.do);
    expect(cleared.days[0]?.steps[2]?.do).toBe(next.days[0]?.steps[2]?.do);
    expect(cleared.days[0]?.steps[1]?.do).not.toBe(next.days[0]?.slot_overviews?.afternoon);

    // 非法时段明确拒绝。
    expect(() =>
      applyTripOps(base, [
        { op: 'setSlotOverview', day_no: 1, slot: 'night' as never, text: 'x' },
      ]),
    ).toThrow(TripOpError);
  });

  it('setMeal 支持改写文本、保留/删除费用与删除餐食', () => {
    const base = golden();
    const kept = applyTripOps(base, [{ op: 'setMeal', day_no: 1, slot: 'lunch', text: '土家腊肉饭' }]);
    expect(kept.days[0]?.meals?.lunch?.text).toBe('土家腊肉饭');
    expect(kept.days[0]?.meals?.lunch?.cost).toBeDefined();
    const cleared = applyTripOps(base, [
      { op: 'setMeal', day_no: 1, slot: 'lunch', text: '土家腊肉饭', cost: null },
      { op: 'setMeal', day_no: 1, slot: 'dinner', text: '' },
    ]);
    expect(cleared.days[0]?.meals?.lunch?.cost).toBeUndefined();
    expect(cleared.days[0]?.meals?.dinner).toBeUndefined();
  });

  it('setStepMoveMode 切换交通方式并同步默认 how，setStepMove 可清除 move', () => {
    const base = golden();
    const next = applyTripOps(base, [
      { op: 'setStepMoveMode', step_id: 'd1-1', mode: 'bus' },
      { op: 'setStepMove', step_id: 'd4-4', move: null },
    ]);
    expect(next.days[0]?.steps[0]?.move?.mode).toBe('bus');
    expect(next.days[0]?.steps[0]?.move?.how).toBe('大巴');
    expect(next.days[3]?.steps[3]?.move).toBeUndefined();
    // 末日失去返程交通后校验必须阻断
    expect(validateTrip(next, ZHANGJIAJIE_PLAN).some((i) => i.code === 'TRIP_MISSING_RETURN')).toBe(true);
  });

  it('addStep/removeStep/moveStep 维护步骤 id 唯一且链式视图随编译器重算', () => {
    const base = golden();
    const addedId = nextStepId(base, 2);
    const added = applyTripOps(base, [
      { op: 'addStep', day_no: 2, after_step_id: 'd2-2', step: { place: 'shili-gallery', do: '顺路看十里画廊' } },
    ]);
    const day2 = added.days[1]!;
    expect(day2.steps.some((s) => s.id === addedId)).toBe(true);
    expect(day2.steps[day2.steps.findIndex((s) => s.id === 'd2-2') + 1]?.do).toBe('顺路看十里画廊');
    expect(validateTrip(added, ZHANGJIAJIE_PLAN).filter((i) => i.severity === 'blocking')).toEqual([]);
    const removed = applyTripOps(added, [{ op: 'removeStep', step_id: addedId }]);
    expect(removed.days[1]?.steps.some((s) => s.id === addedId)).toBe(false);
    const moved = applyTripOps(base, [{ op: 'moveStep', step_id: 'd2-3', to_day_no: 3, to_index: 0 }]);
    expect(moved.days[2]?.steps[0]?.id).toBe('d2-3');
    expect(moved.days[1]?.steps.some((s) => s.id === 'd2-3')).toBe(false);
    expect(() => applyTripOps(base, [{ op: 'removeStep', step_id: 'missing' }])).toThrow(TripOpError);
    expect(() => applyTripOps(base, [{ op: 'setDayTitle', day_no: 1, title: '  ' }])).toThrow(TripOpError);
  });

  it('updatePlace 支持嵌套补丁与 null 删除，removePlace 拒绝仍被引用的地点', () => {
    const base = golden();
    const next = applyTripOps(base, [
      {
        op: 'updatePlace',
        place_id: 'senlin',
        patch: {
          rating: { verdict: '必去', duration: '全天', evidence: '峰林核心' },
          tips: { dress: '防滑鞋' },
        },
      },
      { op: 'updatePlace', place_id: 'senlin', patch: { tips: { dress: null }, open_note: '东门进' } },
      { op: 'setPlaceName', place_id: 'zjj-city', name: '张家界市区' },
    ]);
    expect(next.places['senlin']?.rating?.verdict).toBe('必去');
    expect(next.places['senlin']?.tips?.dress).toBeUndefined();
    expect(next.places['senlin']?.open_note).toBe('东门进');
    expect(next.places['zjj-city']?.name).toBe('张家界市区');
    expect(() => applyTripOps(base, [{ op: 'removePlace', place_id: 'senlin' }])).toThrow(/仍被/);
    const extra = applyTripOps(base, [
      { op: 'upsertPlace', place_id: 'daguantai', place: { name: '大观台', type: 'spot', city: '张家界' } },
    ]);
    const pruned = applyTripOps(extra, [{ op: 'removePlace', place_id: 'daguantai' }]);
    expect(pruned.places['daguantai']).toBeUndefined();
    // 先移除步骤引用，再移除地点：编译视图同步消失
    const prunedView = applyTripOps(base, [
      ...opsForRemovePlaceFromDay(base, 3, 'shili-gallery'),
      { op: 'removePlace', place_id: 'shili-gallery' },
    ]);
    const after = compiled(prunedView);
    expect(after.view.days[2]?.place_keys).not.toContain('shili-gallery');
  });

  it('setNight 修改住宿晚数与预算，编译后的住宿卡与阶段自动一致', () => {
    const base = golden();
    const next = applyTripOps(base, [
      {
        op: 'setNight',
        day_no: 2,
        night: { area: 'zjj-city', cost: { low: 150, high: 260, basis: 'per_group' }, reason: '第二晚就进市区' },
      },
      {
        op: 'setNight',
        day_no: 3,
        night: { area: 'zjj-city', cost: { low: 150, high: 260, basis: 'per_group' } },
      },
    ]);
    const result = compiled(next);
    expect(result.stays.map((s) => `${s.area}:${s.nights}`)).toEqual(['武陵源区:1', '张家界市区:2']);
    expect(result.phases.map((p) => `${p.start_day_no}-${p.end_day_no}`)).toEqual(['1-2', '2-4']);
    // 给最后一天加住宿会收到校验警告（末日应返程而不是再住一晚），删掉后恢复干净
    const extraNight = applyTripOps(base, [
      { op: 'setNight', day_no: 4, night: { area: 'zjj-city', cost: { low: 1, high: 2 } } },
    ]);
    expect(validateTrip(extraNight, ZHANGJIAJIE_PLAN).some((i) => i.code === 'TRIP_LAST_DAY_NIGHT')).toBe(true);
    expect(
      validateTrip(applyTripOps(extraNight, [{ op: 'setNight', day_no: 4, night: null }]), ZHANGJIAJIE_PLAN).some(
        (i) => i.code === 'TRIP_LAST_DAY_NIGHT',
      ),
    ).toBe(false);
    expect(() => applyTripOps(base, [{ op: 'setNight', day_no: 9, night: null }])).toThrow(TripOpError);
  });
});

describe('行程语义操作 helpers', () => {
  it('nextMoveMode 按固定顺序循环', () => {
    expect(nextMoveMode('air')).toBe('rail');
    expect(nextMoveMode('rail')).toBe('bus');
    expect(nextMoveMode('walk')).toBe('air');
  });

  it('opsForTextEdit 翻译标题/时段/餐食/备注/地点名文本编辑', () => {
    const base = golden();
    const cases: Array<[string, string, string, (trip: Trip) => string | undefined]> = [
      ['day:1:title', '新的第一天', '新的第一天', (t) => t.days[0]?.title],
      ['day:2:note', '带好干粮', '带好干粮', (t) => t.days[1]?.note],
      ['day:2:meal:breakfast', '酒店早餐', '酒店早餐', (t) => t.days[1]?.meals?.breakfast?.text],
      [
        'day:3:slot:morning',
        '早起进园；坐索道上山',
        '早起进园；坐索道上山',
        (t) => t.days[2]?.slot_overviews?.morning,
      ],
      ['day:2:spot:senlin', '森林公园东门', '森林公园东门', (t) => t.places['senlin']?.name],
    ];
    for (const [eid, text, expected, read] of cases) {
      const ops = opsForTextEdit(base, eid, text);
      const next = applyTripOps(base, ops);
      expect(read(next), eid).toContain(expected);
      expect(validateTrip(next, ZHANGJIAJIE_PLAN).filter((i) => i.severity === 'blocking'), eid).toEqual([]);
    }
    expect(() => opsForTextEdit(base, 'seg:d2-2', 'x')).toThrow(TripOpError);
  });

  it('排序、跨天移动、添加与移除地点都产出可执行 ops', () => {
    const base = golden();
    const reordered = applyTripOps(base, opsForReorderPlace(base, 2, 0, 2));
    expect(reordered.days[1]?.steps.map((s) => s.id)).toEqual(['d2-2', 'd2-3', 'd2-1']);
    const moved = applyTripOps(base, opsForMovePlaceToDay(base, 2, 'yangjiajie', 3));
    expect(moved.days[1]?.steps.some((s) => s.place === 'yangjiajie')).toBe(false);
    expect(moved.days[2]?.steps.some((s) => s.place === 'yangjiajie')).toBe(true);
    const added = applyTripOps(
      base,
      opsForAddPlaceToDay(base, 2, { name: '大观台', type: 'spot', city: '张家界', slot: 'afternoon' }),
    );
    const addedId = Object.keys(added.places).find((k) => added.places[k]?.name === '大观台');
    expect(addedId).toBeTruthy();
    expect(added.days[1]?.steps.at(-1)?.place).toBe(addedId);
    expect(added.days[1]?.steps.at(-1)?.slot).toBe('afternoon');
    const removed = applyTripOps(base, [
      ...opsForRemovePlaceFromDay(base, 2, 'yangjiajie'),
      ...opsForRemovePlaceFromDay(base, 4, 'zjj-west'),
    ]);
    expect(removed.days[1]?.steps.some((s) => s.place === 'yangjiajie')).toBe(false);
    expect(removed.days[3]?.steps.some((s) => s.place === 'zjj-west')).toBe(false);
    // 当天只剩一个步骤时拒绝移除
    const single = applyTripOps(base, [
      { op: 'removeStep', step_id: 'd4-1' },
      { op: 'removeStep', step_id: 'd4-2' },
      { op: 'removeStep', step_id: 'd4-3' },
    ]);
    expect(() => opsForRemovePlaceFromDay(single, 4, 'changsha-city')).toThrow(TripOpError);
  });

  it('跨时段拖拽按展示顺序重排并固定隐式时段，连续上拖不会丢地点', () => {
    const makeTrip = (): Trip =>
      ({
        schema_version: 1,
        id: 't',
        title: 't',
        start_date: '2031-05-01',
        end_date: '2031-05-01',
        travelers: 2,
        places: {
          a: { name: 'A', type: 'spot' },
          b: { name: 'B', type: 'spot' },
          c: { name: 'C', type: 'spot' },
          d: { name: 'D', type: 'spot' },
          stay: { name: '住宿', type: 'hotel' },
        },
        days: [
          {
            day_no: 1,
            steps: [
              { id: 's1', place: 'a', do: 'A', slot: 'morning' },
              { id: 's2', place: 'b', do: 'B' },
              { id: 's3', place: 'c', do: 'C', slot: 'evening' },
              { id: 's4', place: 'd', do: 'D', slot: 'evening' },
              { id: 's5', place: 'stay', do: '住宿', slot: 'evening' },
            ],
          },
        ],
      }) as unknown as Trip;
    /** 展示顺序：时段优先，同时段内按步骤顺序（与编译器 timeline 一致）。 */
    const displayOrder = (trip: Trip): string[] => {
      const day = trip.days[0]!;
      return day.steps
        .map((step, index) => ({ place: step.place, index, slot: effectiveStepSlot(day, index) }))
        .sort(
          (x, y) =>
            ({ morning: 0, afternoon: 1, evening: 2 })[x.slot] -
              ({ morning: 0, afternoon: 1, evening: 2 })[y.slot] || x.index - y.index,
        )
        .map((entry) => entry.place);
    };
    // 上午的 A 往下拖到晚上 C 之后：B 原本的隐式「下午」必须被固定，不能被挤成上午。
    const down = applyTripOps(makeTrip(), opsForReorderPlaceByKey(makeTrip(), 1, 'a', 'c'));
    expect(displayOrder(down)).toEqual(['b', 'c', 'a', 'd', 'stay']);
    expect(down.days[0]?.steps.find((step) => step.place === 'b')?.slot).toBe('afternoon');
    // 晚上 D 往上拖到 C 之前：同段内落在 C 前面，不改变时段。
    const up = applyTripOps(makeTrip(), opsForReorderPlaceByKey(makeTrip(), 1, 'd', 'c'));
    expect(displayOrder(up)).toEqual(['a', 'b', 'd', 'c', 'stay']);
    // 连续上拖（每次上移一位）始终保留全部地点，不出现“傣族园没了”。
    let current = makeTrip();
    for (let i = 0; i < 4; i += 1) {
      const order = displayOrder(current);
      const idx = order.indexOf('stay');
      if (idx <= 0) break;
      current = applyTripOps(current, opsForReorderPlaceByKey(current, 1, 'stay', order[idx - 1]!));
      const after = displayOrder(current);
      expect(new Set(after)).toEqual(new Set(['a', 'b', 'c', 'd', 'stay']));
      expect(after.length).toBe(5);
      expect(after.indexOf('stay')).toBe(idx - 1);
    }
  });

  it('添加地点：晚上/未定落在住宿之前且不自动生成交通，上午/下午留在所属时段末尾', () => {
    const makeTrip = (): Trip =>
      ({
        schema_version: 1,
        id: 't',
        title: 't',
        start_date: '2031-05-01',
        end_date: '2031-05-01',
        travelers: 2,
        places: {
          a: { name: 'A', type: 'spot' },
          b: { name: 'B', type: 'spot' },
          c: { name: 'C', type: 'spot' },
          stay: { name: '住宿', type: 'hotel' },
        },
        days: [
          {
            day_no: 1,
            steps: [
              { id: 's1', place: 'a', do: 'A', slot: 'morning' },
              { id: 's2', place: 'b', do: 'B' },
              { id: 's3', place: 'c', do: 'C', slot: 'evening' },
              { id: 's4', place: 'stay', do: '入住', slot: 'evening' },
            ],
          },
        ],
      }) as unknown as Trip;
    const addPlace = (slot: 'morning' | 'afternoon' | 'evening' | undefined, name: string): Trip => {
      const base = makeTrip();
      const input = { name, ...(slot ? { slot } : {}) };
      return applyTripOps(base, opsForAddPlaceToDay(base, 1, input));
    };
    const newIdOf = (trip: Trip, name: string): string =>
      Object.keys(trip.places).find((key) => trip.places[key]?.name === name) ?? '';
    const stayIndex = (trip: Trip): number =>
      trip.days[0]!.steps.findIndex((step) => step.place === 'stay');

    for (const [slot, name] of [
      ['evening', '晚上加一处'],
      [undefined, '未定一处'],
    ] as const) {
      const next = addPlace(slot, name);
      const steps = next.days[0]!.steps;
      const newIndex = steps.findIndex((step) => step.place === newIdOf(next, name));
      expect(newIndex, name).toBeGreaterThan(-1);
      expect(newIndex, name).toBeLessThan(stayIndex(next));
      // 不自动生成交通段（没有 move）。
      expect(steps.some((step) => step.move !== undefined), name).toBe(false);
      // 原本靠位置推断为「下午」的 b 被固定下来，不因插入而漂移。
      expect(steps.find((step) => step.id === 's2')?.slot).toBe('afternoon');
    }

    const afternoon = addPlace('afternoon', '下午加一处');
    const afternoonSteps = afternoon.days[0]!.steps;
    expect(afternoonSteps.at(-1)?.place).toBe(newIdOf(afternoon, '下午加一处'));
    expect(afternoonSteps.at(-1)?.slot).toBe('afternoon');
    expect(afternoonSteps.some((step) => step.move !== undefined)).toBe(false);
  });

  it('opsForCycleSegmentMode 只接受真实步骤 id，合成接驳段拒绝', () => {
    const base = golden();
    const ops = opsForCycleSegmentMode(base, 'd2-2');
    expect(ops[0]?.op).toBe('setStepMoveMode');
    const next = applyTripOps(base, ops);
    expect(next.days[1]?.steps.find((s) => s.id === 'd2-2')?.move?.mode).toBe('boat');
    expect(isSyntheticSegmentId('__stay-2')).toBe(true);
    expect(isSyntheticSegmentId('d2-2')).toBe(false);
    expect(() => opsForCycleSegmentMode(base, '__stay-2')).toThrow(TripOpError);
  });

  it('opsForSetSegmentMode 切换方式时只在默认说明时替换 how，自定义说明保留', () => {
    const base = golden();
    const moveOf = (trip: Trip) => trip.days[1]?.steps.find((s) => s.id === 'd2-2')?.move;
    // d2-2 原本是景区车 + 自定义说明「园内环保车 + 百龙天梯」：切到火车时保留自定义说明。
    expect(moveOf(base)).toMatchObject({ mode: 'shuttle', how: '园内环保车 + 百龙天梯' });
    const toRail = applyTripOps(base, opsForSetSegmentMode(base, 'd2-2', 'rail'));
    expect(moveOf(toRail)).toMatchObject({ mode: 'rail', how: '园内环保车 + 百龙天梯' });
    // how 仍是上一方式的默认名 → 切换时替换成新方式的默认名。
    const defaulted = applyTripOps(base, opsForUpdateSegmentMove(base, 'd2-2', { how: '景区车' }));
    const defaultedToRail = applyTripOps(defaulted, opsForSetSegmentMode(defaulted, 'd2-2', 'rail'));
    expect(moveOf(defaultedToRail)).toMatchObject({ mode: 'rail', how: '火车' });
    // 已是目标方式 / 非法方式 / 合成段。
    expect(opsForSetSegmentMode(base, 'd2-2', 'shuttle')).toEqual([]);
    expect(() => opsForSetSegmentMode(base, 'd2-2', 'rocket' as never)).toThrow(TripOpError);
    expect(() => opsForSetSegmentMode(base, '__stay-2', 'rail')).toThrow(TripOpError);
  });

  it('opsForUpdateSegmentMove 合并字段、清空可选字段并在方式变化时回退默认说明', () => {
    const base = golden();
    const detailed = applyTripOps(
      base,
      opsForUpdateSegmentMove(base, 'd2-2', {
        how: '坐船游湖',
        alert: '末班 18:00',
        line: '游船 2 号线',
        first_last: '首班 08:00',
        ticket_channel: '现场购票',
      }),
    );
    const withDetails = applyTripOps(
      detailed,
      opsForUpdateSegmentMove(detailed, 'd2-2', {
        alert: undefined,
        line: '',
      } as SegmentMovePatch),
    );
    const step = withDetails.days[1]?.steps.find((s) => s.id === 'd2-2');
    expect(step?.move).toMatchObject({
      how: '坐船游湖',
      first_last: '首班 08:00',
      ticket_channel: '现场购票',
    });
    expect(step?.move?.alert).toBeUndefined();
    expect(step?.move?.line).toBeUndefined();

    const byMode = applyTripOps(withDetails, opsForUpdateSegmentMove(withDetails, 'd2-2', { mode: 'rail' }));
    const switched = byMode.days[1]?.steps.find((s) => s.id === 'd2-2');
    expect(switched?.move?.mode).toBe('rail');
    expect(switched?.move?.how).toBe('火车');

    expect(() => opsForUpdateSegmentMove(base, 'd2-2', { how: '   ' })).toThrow(TripOpError);
    expect(() => opsForUpdateSegmentMove(base, '__stay-2', { how: '接驳' })).toThrow(TripOpError);
  });

  it('opsForRemoveSegmentMove 只移除到达交通、保留步骤，重复移除为空操作并拒绝合成段', () => {
    const base = golden();
    expect(compiled(base).view.segments.some((segment) => segment.id === 'd2-2')).toBe(true);

    const removed = applyTripOps(base, opsForRemoveSegmentMove(base, 'd2-2'));
    const step = removed.days[1]?.steps.find((item) => item.id === 'd2-2');
    expect(step).toBeDefined();
    expect(step?.move).toBeUndefined();
    expect(compiled(removed).view.segments.some((segment) => segment.id === 'd2-2')).toBe(false);

    expect(opsForRemoveSegmentMove(removed, 'd2-2')).toEqual([]);
    expect(() => opsForRemoveSegmentMove(base, '__stay-2')).toThrow(TripOpError);
  });

  it('非法 op 载荷在执行时拒绝而不是静默忽略', () => {
    const base = golden();
    const bad = [{ op: 'setStepDo', step_id: 'd1-1', do: '' }] as unknown as TripOp[];
    expect(() => applyTripOps(base, bad)).toThrow(TripOpError);
  });
});

describe('TripOp setReminders 严格校验', () => {
  it('非法提醒分类抛出 TripOpError，合法分类正常写入', () => {
    const base = golden();
    expect(() =>
      applyTripOps(base, [
        { op: 'setReminders', reminders: [{ category: '随便' as never, text: '非法分类' }] },
      ]),
    ).toThrow(TripOpError);
    const next = applyTripOps(base, [
      { op: 'setReminders', reminders: [{ category: '穿衣', text: '穿防滑鞋' }] },
    ]);
    expect(next.reminders).toEqual([{ category: '穿衣', text: '穿防滑鞋' }]);
  });
});
