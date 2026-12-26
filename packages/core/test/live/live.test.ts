/**
 * 行程执行投影（`buildLiveNodes` / `inferCurrentNodeKey`）。
 * ---------------------------------------------------------------
 * 重点守两件事：
 * 1. **节点顺序 = 编译期时间轴顺序**。`planDayNodes` 只投影 `day.timeline`，
 *    不再从三段正文猜测归属；没有时间轴就不产出节点。
 * 2. **交通节点的候选方式按交通方式收窄**（去机场要能看到地铁 / 打车）。
 */

import { describe, expect, it } from 'vitest';
import {
  buildLiveNodes,
  defaultLiveLocation,
  groupLiveNodes,
  inferCurrentNodeKey,
  liveLocationKey,
  liveSessionId,
  locateNode,
  parseLiveLocation,
  planDayNodes,
  pickCurrentNodeKey,
  readLiveLocation,
  slotOfHour,
  writeLiveLocation,
  type LiveStorage,
} from '../../src/live/index.js';
import type { TripData } from '../../src/types/index.js';

/** 构造一份最小行程：一天、三餐、三段安排、两段交通、两个景点。 */
function makeTrip(): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '样例',
    meta: {
      date_from: '2027-02-05',
      date_to: '2027-02-05',
      days: 1,
      nights: 0,
      travelers: 2,
      origin: '星城',
      destinations: ['云岭'],
    },
    // TripOverview 要求 kpis / route / decisions 三件套（没有 summary / highlights）
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2027-02-05',
        title: '2/5 星城 → 云岭',
        place_keys: ['p_mane', 'p_temple', 'p_night'],
        slots: {
          morning: '星城映象小区出发赴星城黄花国际机场，打车 30 分钟；也可地铁 2 号线直达。上午先去曼听御花园，步行串联云岭总佛寺。',
          afternoon: '落地云岭嘎洒国际机场，打车到云岭·听松客栈放行李。',
          evening: '晚上逛星光夜市吃傣味。',
        },
        meal_ids: ['m1', 'm2', 'm3'],
        timeline: [
          { key: 'd1-meal-breakfast', kind: 'meal', slot: 'breakfast', ref: 'meal:breakfast' },
          { key: 'd1-slot-morning', kind: 'slot', slot: 'morning', ref: 'slot:morning' },
          { key: 'd1-seg-s1', kind: 'segment', slot: 'morning', ref: 'segment:s1' },
          { key: 'd1-spot-p_mane', kind: 'place', slot: 'morning', ref: 'place:p_mane' },
          { key: 'd1-spot-p_temple', kind: 'place', slot: 'morning', ref: 'place:p_temple' },
          { key: 'd1-meal-lunch', kind: 'meal', slot: 'lunch', ref: 'meal:lunch' },
          { key: 'd1-slot-afternoon', kind: 'slot', slot: 'afternoon', ref: 'slot:afternoon' },
          { key: 'd1-seg-s2', kind: 'segment', slot: 'afternoon', ref: 'segment:s2' },
          { key: 'd1-seg-s3', kind: 'segment', slot: 'afternoon', ref: 'segment:s3' },
          { key: 'd1-meal-dinner', kind: 'meal', slot: 'dinner', ref: 'meal:dinner' },
          { key: 'd1-slot-evening', kind: 'slot', slot: 'evening', ref: 'slot:evening' },
          { key: 'd1-spot-p_night', kind: 'place', slot: 'evening', ref: 'place:p_night' },
        ],
        note: '除夕出门早',
      },
    ],
    places: [
      { key: 'p_home', name: '星城映象小区', type: 'city' },
      { key: 'p_csx', name: '星城黄花国际机场 T1/T2', type: 'airport' },
      { key: 'p_airport', name: '云岭嘎洒国际机场', type: 'airport' },
      { key: 'p_hotel', name: '云岭·听松客栈（住宿）', type: 'hotel' },
      { key: 'p_mane', name: '曼听御花园', type: 'spot' },
      { key: 'p_temple', name: '云岭总佛寺', type: 'spot' },
      { key: 'p_night', name: '星光夜市', type: 'spot' },
    ],
    place_infos: {},
    ratings: { p_mane: { place_key: 'p_mane', score: '4.5–5.0', verdict: '必去' } },
    meals: {
      m1: { id: 'm1', day_no: 1, slot: 'breakfast', text: '在家简单吃' },
      m2: { id: 'm2', day_no: 1, slot: 'lunch', text: '机场解决' },
      m3: { id: 'm3', day_no: 1, slot: 'dinner', text: '夜市傣味' },
    },
    segments: [
      {
        id: 's1',
        day_no: 1,
        mode: 'city',
        from_key: 'p_home',
        to_key: 'p_csx',
        how: '打车',
      },
      {
        id: 's2',
        day_no: 1,
        mode: 'air',
        from_key: 'p_csx',
        to_key: 'p_airport',
      },
      {
        id: 's3',
        day_no: 1,
        mode: 'within',
        from_key: 'p_airport',
        to_key: 'p_hotel',
      },
    ],
    transit_details: {},
    budget_items: [],
  } as TripData;
}

describe('buildLiveNodes · 节点顺序', () => {
  it('按当天时间顺序排列：早餐 → 上午 →（交通）→ 午餐 → 下午 →（交通）→ 晚餐 → 晚上', () => {
    const nodes = buildLiveNodes(makeTrip());
    const slots = nodes.map((node) => node.slot ?? 'tail');
    // 空时段不渲染；有内容的时段严格按时间线顺序（同段内按原始顺序）。
    expect(slots).toEqual([
      'breakfast',
      'morning',
      'morning',
      'morning',
      'morning',
      'lunch',
      'afternoon',
      'afternoon',
      'afternoon',
      'dinner',
      'evening',
      'evening',
    ]);
    const keys = nodes.map((node) => node.key);
    // 上午时段正文在最前，随后才是插进上午的交通段与景点
    expect(keys[1]).toBe('d1-slot-morning');
    expect(keys.slice(2, 4)).toEqual(['d1-seg-s1', 'd1-spot-p_mane']);
    expect(keys[4]).toBe('d1-spot-p_temple');
    // 午餐永远排在上午的交通之后
    expect(keys.indexOf('d1-meal-lunch')).toBe(5);
    // 下午：正文 + 航班（到站） + 「落地嘎洒机场 → 听松客栈」
    expect(keys.slice(6, 9)).toEqual(['d1-slot-afternoon', 'd1-seg-s2', 'd1-seg-s3']);
  });

  it('时间轴顺序为唯一来源：正文改了提及位置也不影响节点顺序与归属', () => {
    const trip = makeTrip();
    trip.days[0]!.slots = {
      morning: '下午先去机场附近随便逛逛。',
      afternoon: '晚上在夜市吃傣味。',
      evening: '上午酒店休息。',
    };
    const nodes = buildLiveNodes(trip);
    expect(nodes.map((node) => node.key)).toEqual(trip.days[0]!.timeline!.map((item) => item.key));
    expect(nodes.find((node) => node.key === 'd1-seg-s2')?.slot).toBe('afternoon');
    expect(nodes.find((node) => node.key === 'd1-seg-s3')?.slot).toBe('afternoon');
    expect(nodes.find((node) => node.key === 'd1-spot-p_night')?.slot).toBe('evening');
  });

  it('时段正文（lead）与挂在其下的补充项（sub）可区分', () => {
    const nodes = buildLiveNodes(makeTrip());
    const lead = nodes.filter((node) => node.position === 'lead').map((node) => node.kind);
    expect(lead).toEqual(['meal', 'slot', 'meal', 'slot', 'meal', 'slot']);
    const subs = nodes.filter((node) => node.position === 'sub');
    expect(subs.every((node) => node.kind === 'segment' || node.kind === 'spot')).toBe(true);
    // 结构引用供就地编辑回指数据
    expect(nodes.find((node) => node.key === 'd1-seg-s1')?.ref).toBe('segment:s1');
    expect(nodes.find((node) => node.key === 'd1-spot-p_mane')?.ref).toBe('place:p_mane');
  });

  it('正文行首的显式时刻被记下（同段内按它排序）', () => {
    const trip = makeTrip();
    trip.days[0]!.slots.morning = '09:30 星城映象小区出发赴星城黄花国际机场 ｜ 曼听御花园。';
    const morning = buildLiveNodes(trip).find((node) => node.key === 'd1-slot-morning');
    expect(morning?.at).toBe('09:30');
  });

  it('没有时间轴的旧数据不从正文猜时段，直接返回空节点序列', () => {
    const trip = makeTrip();
    delete trip.days[0]!.timeline;
    expect(planDayNodes(trip, trip.days[0]!)).toEqual([]);
    expect(buildLiveNodes(trip)).toEqual([]);
  });

  it('景点按时间轴投影，不堆到当天末尾', () => {
    const nodes = buildLiveNodes(makeTrip());
    const mane = nodes.find((node) => node.key === 'd1-spot-p_mane');
    const temple = nodes.find((node) => node.key === 'd1-spot-p_temple');
    const night = nodes.find((node) => node.key === 'd1-spot-p_night');
    expect(mane?.slot).toBe('morning');
    expect(temple?.slot).toBe('morning');
    expect(night?.slot).toBe('evening');
    // 顺序：上午的景点必须排在午餐之前
    const lunchIndex = nodes.findIndex((node) => node.key === 'd1-meal-lunch');
    expect(nodes.indexOf(mane!)).toBeLessThan(lunchIndex);
  });

  it('地点节点保留真实 place_type，并按类型映射标签与默认记账分类', () => {
    const trip = makeTrip();
    trip.places.push(
      { key: 'p_station', name: '云岭站', type: 'city', place_type: 'station' },
      { key: 'p_airport', name: '云岭机场', type: 'air', place_type: 'airport' },
      { key: 'p_food', name: '傣味餐厅', type: 'food', place_type: 'food' },
      { key: 'p_hotel2', name: '望云客栈', type: 'hotel', place_type: 'hotel' },
      { key: 'p_area', name: '景洪片区', type: 'city', place_type: 'area' },
      { key: 'p_city', name: '云岭', type: 'city', place_type: 'city' },
    );
    trip.days[0]!.timeline!.push(
      { key: 'd1-spot-p_station', kind: 'place', slot: 'afternoon', ref: 'place:p_station' },
      { key: 'd1-spot-p_airport', kind: 'place', slot: 'afternoon', ref: 'place:p_airport' },
      { key: 'd1-spot-p_food', kind: 'place', slot: 'dinner', ref: 'place:p_food' },
      { key: 'd1-spot-p_hotel2', kind: 'place', slot: 'evening', ref: 'place:p_hotel2' },
      { key: 'd1-spot-p_area', kind: 'place', slot: 'evening', ref: 'place:p_area' },
      { key: 'd1-spot-p_city', kind: 'place', slot: 'evening', ref: 'place:p_city' },
    );
    const nodes = buildLiveNodes(trip);
    const byKey = new Map(nodes.map((node) => [node.key, node]));
    expect(byKey.get('d1-spot-p_station')).toMatchObject({
      label: '车站',
      category: '当地交通',
      place_type: 'station',
    });
    expect(byKey.get('d1-spot-p_airport')).toMatchObject({
      label: '机场',
      category: '当地交通',
      place_type: 'airport',
    });
    expect(byKey.get('d1-spot-p_food')).toMatchObject({
      label: '餐饮',
      category: '餐饮',
      place_type: 'food',
    });
    expect(byKey.get('d1-spot-p_hotel2')).toMatchObject({
      label: '住宿',
      category: '住宿',
      place_type: 'hotel',
    });
    const area = byKey.get('d1-spot-p_area');
    expect(area?.label).toBe('片区');
    expect(area?.place_type).toBe('area');
    expect(area?.category).toBeUndefined();
    const city = byKey.get('d1-spot-p_city');
    expect(city?.label).toBe('片区');
    expect(city?.place_type).toBe('city');
    expect(city?.category).toBeUndefined();
  });

  it('交通节点带候选出行方式，去机场能看到地铁 / 打车', () => {
    const nodes = buildLiveNodes(makeTrip());
    const toAirport = nodes.find((node) => node.key === 'd1-seg-s1');
    expect(toAirport?.modes).toContain('地铁');
    expect(toAirport?.modes).toContain('打车');
    expect(toAirport?.modes).toContain('其他');
    // 飞机段的候选里不应该出现「地铁」—— 那是「怎么到机场」的事，不是这一程
    const flight = nodes.find((node) => node.key === 'd1-seg-s2');
    expect(flight?.modes).not.toContain('地铁');
    expect(flight?.modes).toContain('飞机');
  });

  it('景点带明细（评分 / 取舍）', () => {
    const nodes = buildLiveNodes(makeTrip());
    const mane = nodes.find((node) => node.key === 'd1-spot-p_mane');
    expect(mane?.detail?.join(' ')).toContain('4.5–5.0');
    expect(mane?.detail?.join(' ')).toContain('必去');
  });

  it('时间轴里没有 slot 的项落到当天末尾「当天其他」，不丢节点', () => {
    const trip = makeTrip();
    trip.places.push({ key: 'p_unknown', name: '某未提及的地方', type: 'spot' });
    trip.days[0]!.timeline!.push({
      key: 'd1-spot-p_unknown',
      kind: 'place',
      ref: 'place:p_unknown',
    });
    const nodes = buildLiveNodes(trip);
    const unknown = nodes.find((node) => node.key === 'd1-spot-p_unknown');
    expect(unknown).toBeTruthy();
    expect(unknown?.slot).toBeUndefined();
    expect(nodes[nodes.length - 1]?.key).toBe('d1-spot-p_unknown');
  });
});

describe('inferCurrentNodeKey · 按小时定位', () => {
  it('时段映射覆盖一天', () => {
    expect(slotOfHour(7)).toBe('breakfast');
    expect(slotOfHour(10)).toBe('morning');
    expect(slotOfHour(13)).toBe('lunch');
    expect(slotOfHour(16)).toBe('afternoon');
    expect(slotOfHour(19)).toBe('dinner');
    expect(slotOfHour(22)).toBe('evening');
  });

  it('行程当天 16:00 定位到下午那一段', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    const key = inferCurrentNodeKey(trip, nodes, new Date('2027-02-05T16:00:00'));
    expect(key).toBe('d1-slot-afternoon');
  });

  it('不在行程日期内时退回第 1 天', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    const key = inferCurrentNodeKey(trip, nodes, new Date('2030-01-01T10:00:00'));
    expect(nodes.find((node) => node.key === key)?.day_no).toBe(1);
  });
});

describe('planDayNodes / groupLiveNodes · 单天投影与分组', () => {
  it('planDayNodes 只产出当天的节点，且与 buildLiveNodes 的单天切片一致', () => {
    const trip = makeTrip();
    const day = trip.days[0]!;
    expect(planDayNodes(trip, day).map((node) => node.key)).toEqual(
      buildLiveNodes(trip).map((node) => node.key),
    );
  });

  it('分组：空时段不出现，无 slot 的节点进「当天其他」并排在最后', () => {
    const trip = makeTrip();
    trip.meals['m1']!.text = '在家吃'; // 早餐仍在
    const nodes = planDayNodes(trip, trip.days[0]!);
    const groups = groupLiveNodes(nodes, 1);
    expect(groups.map((group) => group.label)).toEqual([
      '早餐',
      '上午',
      '午餐',
      '下午',
      '晚餐',
      '晚上',
    ]);
    // 构造一个没有 slot 的时间轴项 → 只能进「当天其他」
    trip.places.push({ key: 'p_x', name: '某未提及的地方', type: 'spot' });
    trip.days[0]!.timeline!.push({ key: 'd1-spot-p_x', kind: 'place', ref: 'place:p_x' });
    const withTail = groupLiveNodes(planDayNodes(trip, trip.days[0]!), 1);
    expect(withTail[withTail.length - 1]?.label).toBe('当天其他');
    expect(withTail[withTail.length - 1]?.slot).toBeUndefined();
    // 每个分组只含该时段（或均为无时段）的节点，保持时间轴顺序
    for (const group of withTail) {
      if (group.slot === undefined) continue;
      expect(group.nodes.every((node) => node.slot === group.slot)).toBe(true);
    }
  });

  it('分组按连续相同 slot 归组，不按固定枚举重排（显式跨桶顺序保持）', () => {
    const trip = makeTrip();
    trip.days[0]!.timeline = [
      { key: 'd1-meal-breakfast', kind: 'meal', slot: 'breakfast', ref: 'meal:breakfast' },
      { key: 'd1-slot-morning', kind: 'slot', slot: 'morning', ref: 'slot:morning' },
      { key: 'd1-spot-p_mane', kind: 'place', slot: 'morning', ref: 'place:p_mane' },
      { key: 'd1-slot-afternoon', kind: 'slot', slot: 'afternoon', ref: 'slot:afternoon' },
      { key: 'd1-spot-p_temple', kind: 'place', slot: 'afternoon', ref: 'place:p_temple' },
      { key: 'd1-slot-morning-late', kind: 'slot', slot: 'morning', ref: 'slot:morning' },
    ];
    const groups = groupLiveNodes(planDayNodes(trip, trip.days[0]!), 1);
    expect(groups.map((group) => [group.slot, group.nodes.length])).toEqual([
      ['breakfast', 1],
      ['morning', 2],
      ['afternoon', 2],
      ['morning', 1],
    ]);
  });
});

describe('locateNode / 定位三级区间', () => {
  it('key 命中时定位到那个节点', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    const hit = locateNode(nodes, { day_no: 1, slot: 'morning', key: 'd1-spot-p_mane' });
    expect(hit?.key).toBe('d1-spot-p_mane');
  });

  it('只给时段时落到该时段第一个节点；只给天时落到当天第一个时段正文', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    expect(locateNode(nodes, { day_no: 1, slot: 'lunch' })?.key).toBe('d1-meal-lunch');
    expect(locateNode(nodes, { day_no: 1 })?.key).toBe('d1-meal-breakfast');
  });

  it('定位不跨天：那天没有节点时返回 null，不回落其他天', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    expect(locateNode(nodes, { day_no: 9 })).toBeNull();
    expect(locateNode(nodes, { day_no: 9, slot: 'morning' })).toBeNull();
    // 未给定位时仍回落到序列第一个节点
    expect(locateNode(nodes, null)?.day_no).toBe(1);
  });

  it('pickCurrentNodeKey 优先用定位，定位为空时按此刻时间推断', () => {
    const trip = makeTrip();
    const nodes = buildLiveNodes(trip);
    expect(pickCurrentNodeKey(trip, nodes, { day_no: 1, slot: 'dinner' })?.startsWith('d1')).toBe(true);
    const inferred = pickCurrentNodeKey(trip, nodes, null, new Date('2027-02-05T16:00:00'));
    expect(inferred).toBe(inferCurrentNodeKey(trip, nodes, new Date('2027-02-05T16:00:00')));
  });

  it('默认定位 = 今天 + 此刻时段', () => {
    const trip = makeTrip();
    const location = defaultLiveLocation(trip, new Date('2027-02-05T16:00:00'));
    expect(location).toEqual({ day_no: 1, slot: 'afternoon' });
  });

  it('定位 JSON 的解析与键名（换人即失效）', () => {
    expect(parseLiveLocation('{"day_no":2,"slot":"lunch"}')).toEqual({ day_no: 2, slot: 'lunch' });
    expect(parseLiveLocation('{"day_no":0}')).toBeNull();
    expect(parseLiveLocation('{"day_no":1,"slot":"nope"}')).toEqual({ day_no: 1 });
    expect(liveLocationKey('s1', 'u1', 'p1')).toBe('tripatlas.live.loc.s1.u1.p1');
  });

  it('定位读写强制使用宿主注入的存储端口', () => {
    const values = new Map<string, string>();
    const storage: LiveStorage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    };
    const key = liveLocationKey('s1', 'u1', 'p1');
    writeLiveLocation(key, { day_no: 2, slot: 'lunch', key: 'n-1' }, storage);
    expect(readLiveLocation(key, storage)).toEqual({ day_no: 2, slot: 'lunch', key: 'n-1' });
    expect(readLiveLocation(key, { getItem: () => { throw new Error('denied'); } })).toBeNull();
    expect(readLiveLocation(key, undefined as unknown as LiveStorage)).toBeNull();

    const failing: LiveStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => writeLiveLocation(key, { day_no: 1 }, failing)).not.toThrow();
    expect(readLiveLocation(key, { getItem: () => values.get(key)! })).not.toBeNull();
  });

  it('会话 id 仅经注入存储创建与复用，不访问全局 localStorage', () => {
    const values = new Map<string, string>();
    const storage: LiveStorage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    };
    const first = liveSessionId(storage);
    expect(first.length).toBeGreaterThan(1);
    expect(liveSessionId(storage)).toBe(first);
    expect(values.get('tripatlas.live.session')).toBe(first);
    expect(liveSessionId({ getItem: () => null })).toBe('');
    expect(liveSessionId(undefined as unknown as LiveStorage)).toBe('');
  });
});
