/**
 * QA 独立复核 · 参考 fixture 事实与回归基线。
 * ---------------------------------------------------------------
 * 直接对 `src/data/fixtures/reference-sample.json` 的当前契约数据做统计，
 * 再与共享包算法输出对拍，避免测试只复述实现结果。
 */

import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { summarizeBudget } from '@tripatlas/shared/budget';
import { planDayNodes } from '@tripatlas/shared/live';
import { avgOf, perPerson } from '@tripatlas/shared/money';
import { derivePhases, deriveStayBases, findPhaseForDay } from '@tripatlas/shared/phase';
import type { TripData } from '@tripatlas/shared/types';
import rawFixture from '../../src/data/fixtures/reference-sample.json';

const trip = rawFixture as unknown as TripData;

describe('QA · 参考 fixture 数量基线', () => {
  it('9 天 / 32 地点 / 38 交通段 / 38 预算项 / 27 餐食 / 24 口碑', () => {
    expect(trip.days).toHaveLength(9);
    expect(trip.days.map((day) => day.day_no).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    expect(trip.places).toHaveLength(32);
    expect(trip.segments).toHaveLength(38);
    expect(trip.budget_items).toHaveLength(38);
    expect(Object.keys(trip.meals)).toHaveLength(27);
    expect(Object.keys(trip.ratings)).toHaveLength(24);
    expect(Object.keys(trip.place_infos)).toHaveLength(23);
  });

  it('契约版本为当前版本，所有地点都带显式 GCJ-02 坐标标记', () => {
    expect(trip.contract_version).toBe('2.0');
    expect(trip.renderer_version).toBe('1.5');
    for (const place of trip.places) {
      expect(['gcj02', 'wgs84', 'unknown']).toContain(place.crs);
      if (place.lat !== undefined || place.lng !== undefined) {
        expect(place.crs).toBe('gcj02');
      }
    }
  });

  it('口碑中的孤儿条目只有 wuming / laohuai', () => {
    const placeKeys = new Set(trip.places.map((place) => place.key));
    const orphans = Object.keys(trip.ratings)
      .filter((key) => !placeKeys.has(trip.ratings[key]?.place_key ?? key))
      .sort();
    expect(orphans).toEqual(['laohuai', 'wuming']);
  });

  it('预算项 id 唯一且 node_key 命中当天实际节点', () => {
    const ids = trip.budget_items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => typeof id === 'string' && id.trim() !== '')).toBe(true);

    const nodesByDay = new Map<number, Set<string>>();
    for (const day of trip.days) {
      nodesByDay.set(day.day_no, new Set(planDayNodes(trip, day).map((node) => node.key)));
    }
    for (const item of trip.budget_items) {
      expect(item.node_key, `预算项 ${item.id} 缺少 node_key`).toBeTruthy();
      expect(nodesByDay.get(item.day_no)?.has(item.node_key ?? '')).toBe(true);
    }
  });

  it('预算合计：节俭 14180 / 舒适 24520 / 均价 19350 / 人均 6450', () => {
    const low = trip.budget_items.reduce((sum, item) => sum + item.low, 0);
    const high = trip.budget_items.reduce((sum, item) => sum + item.high, 0);
    expect(low).toBe(14180);
    expect(high).toBe(24520);
    expect(avgOf(low, high)).toBe(19350);
    expect(perPerson(avgOf(low, high), 3)).toBe(6450);

    const summary = summarizeBudget(trip.budget_items, 3);
    expect(summary.item_count).toBe(38);
    expect(summary.low).toBe(14180);
    expect(summary.high).toBe(24520);
    expect(summary.avg).toBe(19350);
    expect(summary.per_person).toBe(6450);
    expect(summary.avg_of_items).toBe(summary.avg);
  });

  it('分类别合计与逐条累加一致', () => {
    const manual = new Map<string, { low: number; high: number }>();
    for (const item of trip.budget_items) {
      const bucket = manual.get(item.category) ?? { low: 0, high: 0 };
      bucket.low += item.low;
      bucket.high += item.high;
      manual.set(item.category, bucket);
    }
    expect(manual.get('城际交通')).toEqual({ low: 6600, high: 11000 });
    expect(manual.get('住宿')).toEqual({ low: 3080, high: 6360 });
    expect(manual.get('当地交通')).toEqual({ low: 1320, high: 2030 });
    expect(manual.get('门票')).toEqual({ low: 700, high: 1090 });
    expect(manual.get('餐饮')).toEqual({ low: 2480, high: 4040 });

    const summary = summarizeBudget(trip.budget_items, 3);
    for (const row of summary.by_category) {
      expect(row.low).toBe(manual.get(row.category)?.low);
      expect(row.high).toBe(manual.get(row.category)?.high);
    }
    expect(summary.by_category.reduce((sum, row) => sum + row.low, 0)).toBe(summary.low);
    expect(summary.by_category.reduce((sum, row) => sum + row.high, 0)).toBe(summary.high);
  });
});

describe('QA · 行程日期与阶段推导', () => {
  it('行程日期区间为 2031-05-01 至 2031-05-09', () => {
    expect(trip.meta.date_from).toBe('2031-05-01');
    expect(trip.meta.date_to).toBe('2031-05-09');
    for (const day of trip.days) {
      expect(day.date).toMatch(/^2031-05-/);
    }
  });

  it('3 个阶段：云岭 4 晚 / 白露 3 晚 / 霜溪 1 晚，D5 与 D8 为跨阶段日', () => {
    const bases = deriveStayBases(trip);
    const phases = derivePhases(bases, trip.days);
    expect(phases.map((phase) => phase.name)).toEqual(['云岭 4 晚', '白露 3 晚', '霜溪 1 晚']);
    expect(phases.map((phase) => phase.city)).toEqual(['云岭', '白露', '霜溪']);
    expect(phases.map((phase) => phase.nights ?? 0)).toEqual([4, 3, 1]);

    const d5 = findPhaseForDay(phases, 5);
    expect(d5.cross_phase).toBe(true);
    expect(d5.phase?.name).toBe('云岭 4 晚');
    const d8 = findPhaseForDay(phases, 8);
    expect(d8.cross_phase).toBe(true);
    expect(d8.phase?.name).toBe('白露 3 晚');
  });
});
