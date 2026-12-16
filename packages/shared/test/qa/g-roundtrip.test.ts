/**
 * QA · G. 往返无损（上传 HTML 与 App 数据的双向同步（谁是真源） 硬性规定 3 / 平台仓根 README 的「回归基线」章节的「往返无损」、「最小行程往返 diff」条目）
 * ---------------------------------------------------------------
 * 上传 HTML 与 App 数据的双向同步（谁是真源） 原文：「往返无损（round-trip）是可测指标：对 3 套真实 AI 产物做
 * 「导入 → 导出 → 再导入」，两次导入的结构化数据 diff 必须为空。」
 * 平台仓根 README 的「回归基线」章节的「往返无损」条目：`diffTripData(a, b)` = `[]`。
 *
 * 本文件用**参考样例**与**最小行程**两套数据验证，diff 采用结构化深比较，
 * 并显式忽略易变字段（`generated_at` 等时间戳）。
 */
import { describe, expect, it } from 'vitest';

import { exportContractPackage } from '../../src/export/index.js';
import { parseImport } from '../../src/parser/index.js';
import { clone, minimalTrip, referenceTrip } from './helpers.js';

/** 结构化 diff：返回两条数据不一致的字段路径（空数组 = 无损）。 */
function diffTripData(a: unknown, b: unknown, path = '$'): string[] {
  if (Object.is(a, b)) return [];
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [`${path}.length (${a.length} vs ${b.length})`];
    return a.flatMap((item, index) => diffTripData(item, b[index], `${path}[${index}]`));
  }
  if (
    a &&
    b &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const out: string[] = [];
    for (const key of [...keys].sort()) {
      // 忽略易变字段（上传 HTML 与 App 数据的双向同步（谁是真源）：导出即快照，带生成时间戳）
      if (key === 'generated_at') continue;
      out.push(...diffTripData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`));
    }
    return out;
  }
  return [`${path} (${JSON.stringify(a)} vs ${JSON.stringify(b)})`];
}

describe('QA-G · 参考样例往返（上传 HTML 与 App 数据的双向同步（谁是真源） / 平台仓根 README 的「回归基线」章节的「往返无损」条目）', () => {
  const original = referenceTrip();
  const firstExport = exportContractPackage(original);
  const parsed = parseImport(firstExport);
  const reparsed = parsed.payload?.trip;

  it('导出 → 解析 能拿回 TripData', () => {
    expect(reparsed).toBeDefined();
    expect(parsed.level).toBeDefined();
    expect(parsed.channel).toBe('P1');
  });

  it('结构化 diff 为空（平台仓根 README 的「回归基线」章节的「往返无损」条目：diffTripData(a, b) = []）', () => {
    expect(reparsed).toBeDefined();
    expect(diffTripData(clone(original), clone(reparsed))).toEqual([]);
  });

  it('再导出与首次导出逐字节一致', () => {
    expect(exportContractPackage(reparsed!)).toBe(firstExport);
  });

  it('往返不丢失任何内容维度（顶层结构 TripData 顶层结构）', () => {
    const back = reparsed!;
    expect(back.days).toHaveLength(original.days.length);
    expect(back.places).toHaveLength(original.places.length);
    expect(back.segments).toHaveLength(original.segments.length);
    expect(back.budget_items).toHaveLength(original.budget_items.length);
    expect(Object.keys(back.meals)).toHaveLength(Object.keys(original.meals).length);
    expect(Object.keys(back.ratings)).toHaveLength(Object.keys(original.ratings).length);
    expect(Object.keys(back.transit_details)).toHaveLength(
      Object.keys(original.transit_details).length,
    );
    expect(Object.keys(back.place_infos)).toHaveLength(Object.keys(original.place_infos).length);
  });

  it('往返后预算基线不变（平台仓根 README 的「回归基线」章节（预算与费用基线））', () => {
    const low = reparsed!.budget_items.reduce((acc, item) => acc + item.low, 0);
    const high = reparsed!.budget_items.reduce((acc, item) => acc + item.high, 0);
    expect(low).toBe(14180);
    expect(high).toBe(24520);
  });

  it('往返后阶段推导结果不变（平台仓根 README 的「回归基线」章节（内容量基线））', () => {
    const phases = parsed.payload?.phases;
    expect(phases).toBeDefined();
    expect(phases?.map((p) => p.name)).toEqual(['云岭 4 晚', '白露 3 晚', '霜溪 1 晚']);
    expect(phases?.reduce((acc, p) => acc + (p.nights ?? 0), 0)).toBe(8);
  });
});

describe('QA-G · 最小行程往返（平台仓根 README 的「回归基线」章节的「最小行程往返 diff」条目：diff = []）', () => {
  it('1 天 / 1 地点 / 1 预算项的最小行程往返无损', () => {
    const original = minimalTrip();
    const first = exportContractPackage(original);
    const back = parseImport(first).payload?.trip;
    expect(back).toBeDefined();
    expect(diffTripData(clone(original), clone(back))).toEqual([]);
  });
});

describe('QA-G · 往返不依赖"自动应用修复"（上传 HTML 与 App 数据的双向同步（谁是真源） / 解析器口径）', () => {
  it('默认不应用任何自动修复：解析结果保持原样', () => {
    const original = referenceTrip();
    const parsed = parseImport(exportContractPackage(original));
    // 参考数据含 2 条孤儿口碑；若解析器擅自"修复"（丢弃或补建），往返必然失真
    expect(parsed.payload?.trip.ratings['wuming']).toBeDefined();
    expect(parsed.payload?.trip.ratings['laohuai']).toBeDefined();
    expect(parsed.payload?.trip.places.some((p) => p.key === 'wuming')).toBe(false);
  });
});
