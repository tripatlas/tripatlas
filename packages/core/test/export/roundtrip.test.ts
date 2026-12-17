/**
 * F. 往返无损（强制回归）：导出 HTML → 解析回 TripData → 再导出 → 结构化 diff 为空。
 * ---------------------------------------------------------------
 * 允许忽略的易变字段：none（本实现的数据区不含时间戳，`generated_at` 只出现在注释里，
 * 且默认不写入）。
 */
import { describe, expect, it } from 'vitest';

import { exportContractPackage } from '../../src/export/index.js';
import { parseImport } from '../../src/parser/index.js';
import { deepClone, loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();

describe('F · 往返无损', () => {
  const firstExport = exportContractPackage(trip);
  const parsed = parseImport(firstExport);
  const reparsedTrip = parsed.payload?.trip;

  it('导出的 HTML 能被解析回 TripData', () => {
    expect(parsed.level).toBeDefined();
    expect(reparsedTrip).toBeDefined();
  });

  it('解析回的数据与原数据结构化 diff 为空', () => {
    expect(reparsedTrip).toBeDefined();
    expect(deepClone(reparsedTrip)).toEqual(deepClone(trip));
  });

  it('再导出与首次导出逐字节一致', () => {
    const secondExport = exportContractPackage(reparsedTrip!);
    expect(secondExport).toBe(firstExport);
  });

  it('往返不丢失任何维度', () => {
    const back = reparsedTrip!;
    expect(back.days).toHaveLength(trip.days.length);
    expect(back.places).toHaveLength(trip.places.length);
    expect(back.segments).toHaveLength(trip.segments.length);
    expect(Object.keys(back.meals)).toHaveLength(Object.keys(trip.meals).length);
    expect(Object.keys(back.ratings)).toHaveLength(Object.keys(trip.ratings).length);
    expect(Object.keys(back.transit_details)).toHaveLength(
      Object.keys(trip.transit_details).length,
    );
    expect(back.budget_items).toHaveLength(trip.budget_items.length);
    expect(back.place_infos).toEqual(trip.place_infos);
  });

  it('往返后金额基线不变', () => {
    const low = back_low(reparsedTrip!);
    expect(low).toBe(14180);
  });
});

/** 往返后的节俭合计（独立实现，避免依赖被测模块）。 */
function back_low(data: { budget_items: Array<{ low: number }> }): number {
  return data.budget_items.reduce((acc, item) => acc + item.low, 0);
}
