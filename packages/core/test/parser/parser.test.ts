/**
 * E. 导入解析器：P1/P2/P3 通道、7 维校验、L0–L3 四级判定。
 */
import { describe, expect, it } from 'vitest';

import { parseImport } from '../../src/parser/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import type { TripData } from '../../src/types/index.js';
import { deepClone, loadReferenceTrip } from '../helpers/fixture.js';

/** 去掉 2 条孤儿口碑（star / liuguo），得到内容完整的干净数据。 */
function withoutOrphanRatings(trip: TripData): TripData {
  const clone = deepClone(trip);
  delete clone.ratings['wuming'];
  delete clone.ratings['laohuai'];
  return clone;
}

/** 为所有缺少公交明细的交通段补上占位明细。 */
function withFullTransit(trip: TripData): TripData {
  const clone = deepClone(trip);
  for (const segment of clone.segments) {
    const ref = `${segment.day_no}|${segment.from_key}>${segment.to_key}`;
    if (!clone.transit_details[ref]) {
      clone.transit_details[ref] = { ref, line: '（补录）', first_last: '（补录）', ticket_channel: '（补录）' };
    }
  }
  return clone;
}

describe('E · 通道检测', () => {
  it('P1：标准单文件 HTML（含数据区标记）', () => {
    const html = exportContractPackage(loadReferenceTrip());
    const result = parseImport(html);
    expect(result.channel).toBe('P1');
    expect(result.recognizable).toBe(true);
  });

  it('P3：纯 JSON', () => {
    const json = JSON.stringify({ trip: loadReferenceTrip() });
    const result = parseImport(json);
    expect(result.channel).toBe('P3');
    expect(result.recognizable).toBe(true);
  });

  it('P2：自由 HTML（无数据区标记）', () => {
    const result = parseImport('<html><body><h1>随便一段行程</h1><p>2/5 出发</p></body></html>');
    expect(result.channel).toBe('P2');
  });
});

describe('E · 四级判定', () => {
  it('L0：内容完整 → 直接导入', () => {
    const trip = withFullTransit(withoutOrphanRatings(loadReferenceTrip()));
    const result = parseImport(exportContractPackage(trip));

    expect(result.level).toBe('L0');
    expect(result.issues.filter((issue) => issue.severity === 'blocking')).toHaveLength(0);
    expect(result.issues.filter((issue) => issue.severity === 'warn')).toHaveLength(0);
    expect(result.payload?.trip).toBeDefined();
    expect(result.summary.days).toBe(9);
    expect(result.summary.places).toBe(32);
    expect(result.summary.segments).toBe(38);
    expect(result.summary.budget_items).toBe(38);
    expect(result.degradation).toBeUndefined();
  });

  it('L1：缺内容维度（4 段城市交通无公交明细）→ 允许导入 + 降级报告', () => {
    const trip = withoutOrphanRatings(loadReferenceTrip());
    const result = parseImport(exportContractPackage(trip));

    expect(result.level).toBe('L1');
    const missing = result.issues.filter((issue) => issue.code === 'CONTENT_TRANSIT_MISSING');
    expect(missing).toHaveLength(4);
    expect(missing.every((issue) => issue.severity === 'warn')).toBe(true);
    expect(result.degradation?.level).toBe('L1');
    // 内容缺失共 23 处（9 无补充信息 + 10 无口碑 + 4 无公交明细；步行与市内短途不要求班线明细）
    expect(result.degradation?.placeholderCount).toBe(23);
    const byDimension = new Map<string, number>();
    for (const item of result.degradation?.items ?? []) {
      byDimension.set(item.dimension, (byDimension.get(item.dimension) ?? 0) + 1);
    }
    expect(byDimension.get('place_infos')).toBe(9);
    expect(byDimension.get('ratings')).toBe(10);
    expect(byDimension.get('transit_details')).toBe(4);
    expect(result.degradation?.message).toContain('23 处内容缺失');
    // 缺维度仍可导入
    expect(result.payload?.trip).toBeDefined();
  });

  it('L2：交叉引用悬空（孤儿口碑）→ 预检问题 + 建议修复动作', () => {
    const result = parseImport(exportContractPackage(loadReferenceTrip()));

    expect(result.level).toBe('L2');
    const orphans = result.issues.filter((issue) => issue.code === 'XREF_ORPHAN_RATING');
    expect(orphans).toHaveLength(2);
    expect(orphans.map((issue) => issue.location.place_key).sort()).toEqual(['laohuai', 'wuming']);
    expect(orphans[0]?.severity).toBe('blocking');
    // 两条必须写死的差异化校验规则 规则一：默认动作 = 自动补建地点
    expect(orphans[0]?.autoFix?.actionId).toBe('create_placeholder_place');
    expect(orphans[0]?.autoFix?.label).toBeTruthy();
    expect(orphans[0]?.impact).toBeTruthy();
    expect(orphans[0]?.location.path).toBeTruthy();
    // 5.11：三个选项（补建地点 / 忽略该条 / 原样导入为游离口碑）
    const actions = new Set<string>([orphans[0]?.autoFix?.actionId ?? '']);
    for (const alt of orphans[0]?.alternatives ?? []) actions.add(alt.actionId);
    expect(actions.size).toBeGreaterThanOrEqual(3);
    // 预检条目要显示地点名与评分，不能只有 key
    expect(orphans[0]?.message).toContain('无名渡口');
    expect(orphans[0]?.message).toContain('4.2');
  });

  it('L2：长途段（air / road）缺公交明细 → 从 L1 升级为 L2', () => {
    const trip = withoutOrphanRatings(loadReferenceTrip());
    const clone = deepClone(trip);
    // 删掉第 1 天航班的公交明细（长途段）
    delete clone.transit_details['1|qc_air>yl_air'];
    const result = parseImport(exportContractPackage(clone));

    expect(result.level).toBe('L2');
    const escalated = result.issues.filter(
      (issue) => issue.code === 'CONTENT_TRANSIT_MISSING_LONGHAUL',
    );
    expect(escalated).toHaveLength(1);
    expect(escalated[0]?.severity).toBe('blocking');
    expect(escalated[0]?.message).toContain('航班');
  });

  it('L3：数据区 JSON 语法错误 → 拒绝 + 3 条下一步', () => {
    const broken = exportContractPackage(loadReferenceTrip()).replace(
      /"contract_version":\s*"[^"]+"/,
      '"contract_version": "2.0",,',
    );
    const result = parseImport(broken);

    expect(result.level).toBe('L3');
    expect(result.recognizable).toBe(false);
    expect(result.rejection?.level).toBe('L3');
    expect(result.rejection?.nextSteps).toHaveLength(3);
    expect(result.payload).toBeUndefined();
  });

  it('L3：完全无法识别的内容 → 拒绝 + 3 条下一步', () => {
    const result = parseImport('这是一段纯文本，没有任何可识别结构。');

    expect(result.level).toBe('L3');
    expect(result.recognizable).toBe(false);
    expect(result.rejection?.nextSteps).toHaveLength(3);
    expect(result.rejection?.reason).toBeTruthy();
  });
});

describe('E · 校验维度与问题模型', () => {
  const trip = loadReferenceTrip();

  it('结构完整性：必填字段缺失 → warn（L1）', () => {
    const broken = deepClone(trip);
    broken.title = '';
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((item) => item.code === 'STRUCT_MISSING_FIELD');
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warn');
    expect(issue?.category).toBe('structure');
  });

  it('数值合法性：节俭价 > 舒适价 → blocking（L2）', () => {
    const broken = deepClone(trip);
    broken.budget_items[0]!.low = 9999;
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((item) => item.code === 'NUM_LOW_GT_HIGH');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('swap_low_high');
  });

  it('日期一致性：行程日落在出发—返回区间之外 → blocking（L2）', () => {
    const broken = deepClone(trip);
    broken.days[0]!.date = '2027-01-01';
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((item) => item.code === 'DATE_OUT_OF_PLAN_RANGE');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('truncate_days');
  });

  it('枚举合法性：地点类型非法 → blocking 并给出最近合法值', () => {
    const broken = deepClone(trip);
    broken.places[0]!.type = 'musuem' as never;
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((item) => item.code === 'ENUM_INVALID_PLACE_TYPE');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('map_enum_nearest');
  });

  it('问题模型字段齐全（code / severity / category / message / location / impact / autoFix）', () => {
    const result = parseImport(exportContractPackage(trip));
    for (const issue of result.issues) {
      expect(typeof issue.code).toBe('string');
      expect(['blocking', 'warn', 'info']).toContain(issue.severity);
      expect([
        'structure',
        'fingerprint',
        'enum',
        'xref',
        'numeric',
        'content',
        'date',
      ]).toContain(issue.category);
      expect(issue.message.length).toBeGreaterThan(0);
      expect(issue.location.path.length).toBeGreaterThan(0);
      expect(issue.location.label.length).toBeGreaterThan(0);
      expect(issue.impact.length).toBeGreaterThan(0);
    }
  });
});

describe('E · 导入只覆盖行程域', () => {
  it('解析产物里没有账单域字段', () => {
    const result = parseImport(exportContractPackage(loadReferenceTrip()));
    const payload = result.payload?.trip as unknown as Record<string, unknown>;
    expect(payload['expenses']).toBeUndefined();
    expect(payload['members']).toBeUndefined();
    expect(payload['share_links']).toBeUndefined();
    expect(Object.keys(payload).sort()).toEqual(
      [
        'budget_items',
        'contract_version',
        'days',
        'meals',
        'meta',
        'overview',
        'place_infos',
        'places',
        'ratings',
        'reminders',
        'renderer_version',
        'segments',
        'stays',
        'subtitle',
        'title',
        'transit_details',
      ].sort(),
    );
  });
});
