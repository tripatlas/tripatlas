/**
 * H. 旧格式迁移：8 个对象 → 新契约 TripData。
 */
import { describe, expect, it } from 'vitest';

import { migrateLegacyToTripData, extractYear } from '../../src/migrate/index.js';
import { parseImport } from '../../src/parser/index.js';
import { summarizeBudget } from '../../src/budget/index.js';
import { loadLegacyFixture, loadMigratedTrip } from '../helpers/fixture.js';

describe('H · 旧格式 8 对象 → TripData', () => {
  const legacy = loadLegacyFixture();
  const { data, issues } = migrateLegacyToTripData(legacy, { travelers: 3 });

  it('对象数量：P=32 / INFO=23 / RATE=24 / DAYINFO=9 / S=38 / TRANSIT=30 / COST=38', () => {
    expect(Object.keys(legacy.P)).toHaveLength(32);
    expect(Object.keys(legacy.INFO)).toHaveLength(23);
    expect(Object.keys(legacy.RATE)).toHaveLength(24);
    expect(Object.keys(legacy.DAYINFO)).toHaveLength(9);
    expect(legacy.S).toHaveLength(38);
    expect(Object.keys(legacy.TRANSIT)).toHaveLength(30);
    expect(legacy.COST).toHaveLength(38);
  });

  it('行程实体：9 天 / 32 地点 / 38 交通段 / 38 预算项', () => {
    expect(data.days).toHaveLength(9);
    expect(data.places).toHaveLength(32);
    expect(data.segments).toHaveLength(38);
    expect(data.budget_items).toHaveLength(38);
    expect(Object.keys(data.transit_details)).toHaveLength(30);
    expect(Object.keys(data.place_infos)).toHaveLength(23);
  });

  it('餐食：9 天 × 3 餐 = 27 条', () => {
    expect(Object.keys(data.meals)).toHaveLength(27);
    expect(data.days.every((day) => day.meal_ids?.length === 3)).toBe(true);
  });

  it('关键统计与预算基线一致', () => {
    const summary = summarizeBudget(data.budget_items, data.meta.travelers);
    expect(summary.low).toBe(14180);
    expect(summary.high).toBe(24520);
    expect(summary.avg).toBe(19350);
    expect(summary.per_person).toBe(6450);
    expect(data.meta.travelers).toBe(3);
    expect(data.meta.days).toBe(9);
    expect(data.meta.nights).toBe(8);
  });

  it('日期由标题的 M/D + 年份推导（2031-05-01 → 2031-05-09）', () => {
    expect(data.meta.date_from).toBe('2031-05-01');
    expect(data.meta.date_to).toBe('2031-05-09');
    expect(data.days[0]?.date).toBe('2031-05-01');
    expect(data.days[8]?.date).toBe('2031-05-09');
  });

  it('产出 2 条孤儿口碑（star / liuguo），且被导入器判为 L2', () => {
    expect(data.ratings['wuming']).toBeDefined();
    expect(data.ratings['laohuai']).toBeDefined();
    expect(data.ratings['wuming']?.place_key).toBe('wuming');
    expect(data.ratings['laohuai']?.place_key).toBe('laohuai');

    const parsed = parseImport(JSON.stringify({ trip: data }));
    const orphans = parsed.issues.filter((issue) => issue.code === 'XREF_ORPHAN_RATING');
    expect(orphans).toHaveLength(2);
    expect(parsed.level).toBe('L2');
  });

  it('公交明细 key 形如 {day_no}|{from_key}>{to_key}（公交/班线明细 TransitDetail）', () => {
    const keys = Object.keys(data.transit_details);
    expect(keys).toContain('3|yl_7>yl_hotel');
    expect(keys).toContain('9|sx_air>qc_home');
    expect(data.transit_details['3|yl_7>yl_hotel']?.line).toContain('地铁');
  });

  it('地点类型与交通方式是两套枚举，互不混用', () => {
    const placeTypes = new Set(data.places.map((place) => place.type));
    expect([...placeTypes].sort()).toEqual(['air', 'city', 'hotel', 'road', 'spot']);
    const modes = new Set(data.segments.map((segment) => segment.mode));
    expect([...modes].sort()).toEqual(['air', 'city', 'road', 'walk', 'within']);
  });

  it('迁移不产生账单域数据', () => {
    const raw = data as unknown as Record<string, unknown>;
    expect(raw['expenses']).toBeUndefined();
    expect(raw['members']).toBeUndefined();
    expect(raw['share_links']).toBeUndefined();
  });

  it('迁移过程无枚举类问题（参考样例数据本身是合法的）', () => {
    expect(issues.filter((issue) => issue.code.startsWith('ENUM_'))).toHaveLength(0);
  });

  it('每次迁移结果一致（确定性）', () => {
    const again = migrateLegacyToTripData(loadLegacyFixture(), { travelers: 3 }).data;
    expect(JSON.stringify(again)).toBe(JSON.stringify(data));
    expect(JSON.stringify(loadMigratedTrip())).toBe(JSON.stringify(data));
  });

  it('年份提取：2027 参考行程 → 2027', () => {
    expect(extractYear('2027 参考行程')).toBe(2027);
    expect(extractYear(undefined)).toBeUndefined();
  });
});
