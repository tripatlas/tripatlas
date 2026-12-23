/**
 * M2 · 投影层（`renderer/projection.ts`）纯函数用例。
 * ---------------------------------------------------------------
 * 覆盖：`parseEid`（7 种合法 + 非法）、`describeEid`（标签 / 文本 / 可编辑性）、
 * `applyTextEdit`（不可变 + 清空规则）、`listEditableEids`（顺序与覆盖）。
 */
import { describe, expect, it } from 'vitest';

import {
  applyTextEdit,
  describeEid,
  EID_ATTRIBUTE,
  expectedDayNodes,
  listEditableEids,
  parseEid,
} from '../../src/renderer/index.js';
import { deepClone, loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();
/** 第 1 天数据（用于断言文本与原始值对齐）。 */
const day1 = trip.days[0]!;
/** 第 1 天午餐餐食文本。 */
const lunchText = trip.meals['m-d1-lunch']!.text;
/** 第 1 天第一个交通段 id。 */
const segmentId = trip.segments.find((segment) => segment.day_no === 1)!.id;

describe('M2 · parseEid', () => {
  it('属性名固定为 data-eid', () => {
    expect(EID_ATTRIBUTE).toBe('data-eid');
  });

  it('7 种合法锚点都能解析（含字段齐备）', () => {
    expect(parseEid('day:3')).toEqual({ kind: 'day', day_no: 3 });
    expect(parseEid('day:3:title')).toEqual({ kind: 'day-title', day_no: 3 });
    expect(parseEid('day:3:slot:morning')).toEqual({ kind: 'slot', day_no: 3, slot_key: 'morning' });
    expect(parseEid('day:3:meal:lunch')).toEqual({ kind: 'meal', day_no: 3, meal_slot: 'lunch' });
    expect(parseEid('day:3:note')).toEqual({ kind: 'note', day_no: 3 });
    expect(parseEid('day:3:spot:yl_1')).toEqual({ kind: 'spot', day_no: 3, place_key: 'yl_1' });
    expect(parseEid(`seg:${segmentId}`)).toEqual({ kind: 'segment', segment_id: segmentId });
  });

  it('非法 / 未知锚点返回 null（不抛错）', () => {
    for (const eid of [
      '',
      'day:',
      'day:0',
      'seg:',
      'foo:1',
      'day:abc',
      'day:-1',
      'day:3:slot:noon',
      'day:3:meal:brunch',
      'day:3:spot:',
      'day:3:unknown',
      'day:3:slot:morning:extra',
    ]) {
      expect(parseEid(eid), `eid=${JSON.stringify(eid)}`).toBeNull();
    }
  });

  it('spot 的 place_key 允许包含冒号（整体保留）', () => {
    expect(parseEid('day:2:spot:a:b:c')).toEqual({ kind: 'spot', day_no: 2, place_key: 'a:b:c' });
  });
});

describe('M2 · describeEid', () => {
  it('当日标题：中文标签 + 当前文本 + 可文字级编辑', () => {
    const desc = describeEid(trip, 'day:1:title');
    expect(desc).not.toBeNull();
    expect(desc!.label).toBe('第 1 天 · 标题');
    expect(desc!.text).toBe(day1.title);
    expect(desc!.editable).toBe(true);
  });

  it('时段正文：标签「第 1 天 · 上午」，文本与 fixture 一致', () => {
    const desc = describeEid(trip, 'day:1:slot:morning');
    expect(desc!.label).toBe('第 1 天 · 上午');
    expect(desc!.text).toBe(day1.slots.morning);
    expect(desc!.editable).toBe(true);
  });

  it('餐食：标签「第 1 天 · 午餐」，文本取该餐记录', () => {
    const desc = describeEid(trip, 'day:1:meal:lunch');
    expect(desc!.label).toBe('第 1 天 · 午餐');
    expect(desc!.text).toBe(lunchText);
    expect(desc!.editable).toBe(true);
  });

  it('当天备注：标签「第 1 天 · 备注」', () => {
    const desc = describeEid(trip, 'day:1:note');
    expect(desc!.label).toBe('第 1 天 · 备注');
    expect(desc!.text).toBe(day1.note);
  });

  it('看点：标签含地点名，走结构/属性级（editable=false）', () => {
    const desc = describeEid(trip, 'day:1:spot:yl_1');
    expect(desc!.label).toBe('第 1 天 · 看点 · 望云台');
    expect(desc!.text).toBe('望云台');
    expect(desc!.editable).toBe(false);
  });

  it('交通段：标签「交通 · 起点 → 终点」，editable=false', () => {
    const desc = describeEid(trip, `seg:${segmentId}`);
    expect(desc!.label).toContain('交通 · ');
    expect(desc!.label).toContain('→');
    expect(desc!.text).toContain('→');
    expect(desc!.editable).toBe(false);
  });

  it('日容器「第 1 天」editable=false', () => {
    const desc = describeEid(trip, 'day:1');
    expect(desc!.label).toBe('第 1 天');
    expect(desc!.editable).toBe(false);
  });

  it('非法锚点 / 不存在实体返回 null', () => {
    expect(describeEid(trip, '')).toBeNull();
    expect(describeEid(trip, 'foo:1')).toBeNull();
    expect(describeEid(trip, 'day:999')).toBeNull();
    expect(describeEid(trip, 'day:1:spot:not_exist')).toBeNull();
    expect(describeEid(trip, 'seg:not_exist')).toBeNull();
  });
});

describe('M2 · applyTextEdit（不可变 + 清空规则）', () => {
  it('改当日标题：返回新对象、原对象未被修改', () => {
    const before = deepClone(trip);
    const next = applyTextEdit(trip, 'day:1:title', '改过的标题');
    expect(next.days[0]!.title).toBe('改过的标题');
    // 原对象未被修改（不可变）
    expect(trip).toEqual(before);
    expect(next).not.toBe(trip);
  });

  it('改时段正文：值正确且不可变', () => {
    const before = deepClone(trip);
    const next = applyTextEdit(trip, 'day:1:slot:morning', '新的上午安排');
    expect(next.days[0]!.slots.morning).toBe('新的上午安排');
    expect(trip).toEqual(before);
  });

  it('改餐食：值正确且不可变', () => {
    const before = deepClone(trip);
    const next = applyTextEdit(trip, 'day:1:meal:lunch', '新午餐');
    expect(next.meals['m-d1-lunch']!.text).toBe('新午餐');
    expect(trip).toEqual(before);
  });

  it('改地点名称：改的是地点字典，editable 以外仍支持（不可变）', () => {
    const before = deepClone(trip);
    const next = applyTextEdit(trip, 'day:1:spot:yl_1', '望云台（改名）');
    expect(next.places.find((place) => place.key === 'yl_1')!.name).toBe('望云台（改名）');
    expect(trip).toEqual(before);
  });

  it('时段正文允许清空', () => {
    const next = applyTextEdit(trip, 'day:1:slot:afternoon', '');
    expect(next.days[0]!.slots.afternoon).toBe('');
  });

  it('备注允许清空', () => {
    const next = applyTextEdit(trip, 'day:1:note', '');
    expect(next.days[0]!.note).toBe('');
  });

  it('清空当日标题抛错（中文）', () => {
    expect(() => applyTextEdit(trip, 'day:1:title', '')).toThrow(/不能为空/);
    expect(() => applyTextEdit(trip, 'day:1:title', '   ')).toThrow(/不能为空/);
  });

  it('清空地点名称抛错（中文）', () => {
    expect(() => applyTextEdit(trip, 'day:1:spot:yl_1', '')).toThrow(/不能为空/);
  });

  it('对结构级锚点（day / seg）做文字级编辑抛错', () => {
    expect(() => applyTextEdit(trip, 'day:1', 'x')).toThrow(/不支持文字级编辑/);
    expect(() => applyTextEdit(trip, `seg:${segmentId}`, 'x')).toThrow(/不支持文字级编辑/);
  });

  it('非法锚点抛错', () => {
    expect(() => applyTextEdit(trip, '', 'x')).toThrow(/无法识别的锚点/);
    expect(() => applyTextEdit(trip, 'foo:1', 'x')).toThrow(/无法识别的锚点/);
  });
});

describe('M2 · listEditableEids', () => {
  const descriptors = listEditableEids(trip);

  it('首两项是「第 1 天」与「第 1 天标题」，逐天非递减', () => {
    expect(descriptors[0]).toEqual({ kind: 'day', day_no: 1 });
    expect(descriptors[1]).toEqual({ kind: 'day-title', day_no: 1 });
    // 天容器数量与数据一致
    const dayKinds = descriptors.filter((item) => item.kind === 'day');
    expect(dayKinds).toHaveLength(trip.days.length);
  });

  it('覆盖当日标题 / 时段 / 餐食 / 备注 / 看点 / 交通段', () => {
    const kinds = new Set(descriptors.map((item) => item.kind));
    for (const kind of ['day', 'day-title', 'slot', 'meal', 'note', 'segment']) {
      expect(kinds.has(kind as typeof descriptors[number]['kind']), kind).toBe(true);
    }
    // 第 1 天看点（yl_1 存在）应被列出
    const hasSpot1 = descriptors.some(
      (item) => item.kind === 'spot' && item.day_no === 1 && item.place_key === 'yl_1',
    );
    expect(hasSpot1).toBe(true);
  });

  it('确定性：同一数据两次调用结果相同', () => {
    expect(listEditableEids(trip)).toEqual(descriptors);
  });
});

describe('M2 · expectedDayNodes（卡片内节点顺序的唯一真源）', () => {
  it('与 fixture 第 1 天一致：标题 → 备注 → 早/上午/午/下午/晚/晚上', () => {
    const nodes = expectedDayNodes(trip, 1);
    expect(nodes[0]).toEqual({ kind: 'day-title', day_no: 1 });
    expect(nodes[1]).toEqual({ kind: 'note', day_no: 1 });
    expect(nodes.at(-1)).not.toEqual({ kind: 'note', day_no: 1 });
    // 中间是 <li> 序列（先 meal 后 slot，上午→下午→晚上）。
    expect(nodes.slice(2)).toEqual([
      { kind: 'meal', day_no: 1, meal_slot: 'breakfast' },
      { kind: 'slot', day_no: 1, slot_key: 'morning' },
      { kind: 'meal', day_no: 1, meal_slot: 'lunch' },
      { kind: 'slot', day_no: 1, slot_key: 'afternoon' },
      { kind: 'meal', day_no: 1, meal_slot: 'dinner' },
      { kind: 'slot', day_no: 1, slot_key: 'evening' },
    ]);
  });

  it('跳格：只有上午 + 午餐 → [标题, 上午slot, 午餐meal]', () => {
    const custom = deepClone(trip);
    const day = custom.days[0]!;
    day.slots = { morning: day.slots.morning, afternoon: '', evening: '' };
    day.note = undefined;
    day.meal_ids = ['m-d1-lunch'];
    expect(expectedDayNodes(custom, 1)).toEqual([
      { kind: 'day-title', day_no: 1 },
      { kind: 'slot', day_no: 1, slot_key: 'morning' },
      { kind: 'meal', day_no: 1, meal_slot: 'lunch' },
    ]);
  });

  it('找不到该天返回空数组', () => {
    expect(expectedDayNodes(trip, 999)).toEqual([]);
  });
});
