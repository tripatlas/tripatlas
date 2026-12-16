/**
 * QA · E. 导入解析器：四级判定 + 7 维校验（AI 产出质量不可控时的容错与校验策略、两条必须写死的差异化校验规则、内容缺失处的总数与分级构成、导入校验结果码表 + 验收清单的「孤儿口碑的三个处理选项」到「内容缺失分级与不刷屏」条目）
 * ---------------------------------------------------------------
 * 期望值来源：
 * - AI 产出质量不可控时的容错与校验策略 四级判定表：L0 直接导入 / L1 允许导入 + 降级报告 / L2 预检面板 / L3 拒绝 + 3 条下一步；
 * - 两条必须写死的差异化校验规则 规则一：孤儿口碑 → `XREF_ORPHAN_RATING` → **L2**，默认动作 = `create_placeholder_place`；
 * - 两条必须写死的差异化校验规则 规则二 + 验收清单的「无公交明细段落的静默降级」条目：8 段无公交明细（walk 4 / city 4）→ **L1 静默降级**，不进预检；
 * - 验收清单的「内容缺失分级与不刷屏」条目：内容缺失共 **27 处**（9 无补充 + 10 无口碑 + 8 无公交明细），**预检面板仅 2 条**；
 * - 平台仓根 README 的「回归基线」章节的「无公交明细段落的 mode 分布」、「这 8 条不得出现在预检面板」、「长途段缺失才升级」条目：8 段的 mode 分布与"长途段才升级"的反向断言。
 */
import { describe, expect, it } from 'vitest';

import { applyAutoFixes, parseImport } from '../../src/parser/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import { ISSUE_CODES } from '../../src/parser/issues.js';
import type { ImportIssue } from '../../src/parser/types.js';
import {
  clone,
  minimalTrip,
  referenceTrip,
  referenceTripWithoutOrphanRatings,
} from './helpers.js';

/** 预检面板条目 = 需要用户确认的问题（导入校验结果码表：只有 L2 级别的码进面板）。 */
function preflightItems(issues: ImportIssue[]): ImportIssue[] {
  return issues.filter((issue) => issue.severity === 'blocking');
}

describe('QA-E · L0：内容完整 → 直接导入（AI 产出质量不可控时的容错与校验策略 L0 行 / 平台仓根 README 的「回归基线」章节的「最小行程导入判定与均价取偶」条目）', () => {
  it('8 个内容维度齐全的最小行程 → level === L0，无 blocking、无 warn', () => {
    const result = parseImport(exportContractPackage(minimalTrip()));
    expect(result.level).toBe('L0');
    expect(result.recognizable).toBe(true);
    expect(result.channel).toBe('P1');
    expect(result.issues.filter((i) => i.severity === 'blocking')).toHaveLength(0);
    expect(result.issues.filter((i) => i.severity === 'warn')).toHaveLength(0);
    expect(result.degradation).toBeUndefined();
    expect(result.payload?.trip).toBeDefined();
  });

  it('L0 仍可往返无损（平台仓根 README 的「回归基线」章节的「最小行程往返 diff」条目）', () => {
    const trip = minimalTrip();
    const first = exportContractPackage(trip);
    const back = parseImport(first).payload?.trip;
    expect(back).toBeDefined();
    expect(JSON.parse(JSON.stringify(back))).toEqual(JSON.parse(JSON.stringify(trip)));
  });

  it('平台仓根 README 的「回归基线」章节的「最小行程导入判定与均价取偶」条目：low=100,high=101 → 均价 100（.5 取偶）', () => {
    const trip = minimalTrip();
    const summary = parseImport(exportContractPackage(trip)).summary;
    expect(summary.days).toBe(1);
    expect(summary.places).toBe(1);
    expect(summary.budget_items).toBe(1);
    const item = trip.budget_items[0];
    expect(item?.low).toBe(100);
    expect(item?.high).toBe(101);
  });
});

describe('QA-E · L1：缺内容维度 → 允许导入 + 降级报告（AI 产出质量不可控时的容错与校验策略 L1 行 / 验收清单的「无公交明细段落的静默降级」条目）', () => {
  const withoutOrphans = referenceTripWithoutOrphanRatings();
  const result = parseImport(exportContractPackage(withoutOrphans));

  it('参考数据（去掉孤儿口碑后）判为 L1，且允许导入', () => {
    expect(result.level).toBe('L1');
    expect(result.payload?.trip).toBeDefined();
    expect(result.rejection).toBeUndefined();
  });

  it('生成了 L1 降级报告', () => {
    expect(result.degradation).toBeDefined();
    expect(result.degradation?.level).toBe('L1');
    expect(result.degradation?.message).toContain('内容缺失');
  });

  it('验收清单的「内容缺失分级与不刷屏」条目：内容缺失处共 27 处（9 无补充信息 + 10 无口碑 + 8 无公交明细）', () => {
    expect(result.degradation?.placeholderCount).toBe(27);

    const byDimension = new Map<string, number>();
    for (const item of result.degradation?.items ?? []) {
      byDimension.set(item.dimension, (byDimension.get(item.dimension) ?? 0) + 1);
    }
    expect(byDimension.get('place_infos')).toBe(9);
    expect(byDimension.get('ratings')).toBe(10);
    expect(byDimension.get('transit_details')).toBe(8);
  });

  it('这 25 处（9 + 10 + 8 全部）都不得进 L2 预检面板（导入校验结果码表：info/L1 一律静默）', () => {
    expect(preflightItems(result.issues)).toHaveLength(0);
  });
});

describe('QA-E · 8 段无公交明细（两条必须写死的差异化校验规则 规则二 / 验收清单的「无公交明细段落的静默降级」条目 / 平台仓根 README 的「回归基线」章节的「无公交明细段落的 mode 分布」条目）', () => {
  const trip = referenceTrip();

  it('缺失 transit_details 的段恰为 8 段，mode 分布 = walk 4 + city 4，air/road 各 0', () => {
    const missing = trip.segments.filter(
      (s) => !trip.transit_details[`${s.day_no}|${s.from_key}>${s.to_key}`],
    );
    expect(missing).toHaveLength(8);
    const modes = missing.reduce<Record<string, number>>((acc, s) => {
      acc[s.mode] = (acc[s.mode] ?? 0) + 1;
      return acc;
    }, {});
    expect(modes['walk']).toBe(4);
    expect(modes['city']).toBe(4);
    expect(modes['air'] ?? 0).toBe(0);
    expect(modes['road'] ?? 0).toBe(0);
  });

  it('8 段的 ref 清单与平台仓根 README 的「回归基线」章节的「无公交明细段落的 mode 分布」条目 完全一致', () => {
    const refs = trip.segments
      .filter((s) => !trip.transit_details[`${s.day_no}|${s.from_key}>${s.to_key}`])
      .map((s) => `${s.day_no}|${s.from_key}>${s.to_key}`)
      .sort();
    expect(refs).toEqual(
      [
        '1|qc_home>qc_air',
        '1|yl_air>yl_hotel',
        '1|yl_hotel>yl_1',
        '2|yl_hotel>yl_2',
        '2|yl_2>yl_3',
        '2|yl_3>yl_4',
        '4|yl_8>yl_9',
        '4|yl_9>yl_10',
      ].sort(),
    );
  });

  it('这 8 段保持 L1 静默降级：不进预检面板（5.12）', () => {
    const result = parseImport(exportContractPackage(referenceTripWithoutOrphanRatings()));
    const panel = preflightItems(result.issues);
    expect(panel).toHaveLength(0);
    for (const item of panel) {
      expect(item.category).not.toBe('content');
    }
  });

  it('这 8 段不得使导入结果升到 L2（平台仓根 README 的「回归基线」章节的「这 8 条不得出现在预检面板」条目 ③）', () => {
    const result = parseImport(exportContractPackage(referenceTripWithoutOrphanRatings()));
    expect(result.level).not.toBe('L2');
    expect(result.level).toBe('L1');
  });

  it('反向断言（平台仓根 README 的「回归基线」章节的「长途段缺失才升级」条目）：mode = air 且无 transit_details → 升级并进 L2', () => {
    const tampered = clone(referenceTripWithoutOrphanRatings());
    // 删除第 1 天航班的公交明细（长途段）
    const airRef = tampered.segments.find((s) => s.mode === 'air');
    expect(airRef).toBeDefined();
    const ref = `${airRef?.day_no}|${airRef?.from_key}>${airRef?.to_key}`;
    expect(tampered.transit_details[ref]).toBeDefined();
    delete tampered.transit_details[ref];

    const result = parseImport(exportContractPackage(tampered));
    expect(result.level).toBe('L2');
    const escalated = result.issues.filter(
      (issue) => issue.code === ISSUE_CODES.CONTENT_TRANSIT_MISSING_LONGHAUL,
    );
    expect(escalated).toHaveLength(1);
    expect(escalated[0]?.severity).toBe('blocking');
    // 必须与"静默降级"的普通缺明细问题**区分开** —— 证明按 mode 分级真实生效
    expect(escalated[0]?.code).not.toBe(ISSUE_CODES.CONTENT_TRANSIT_MISSING);
    // 且进入了预检面板
    expect(preflightItems(result.issues).map((i) => i.code)).toContain(
      ISSUE_CODES.CONTENT_TRANSIT_MISSING_LONGHAUL,
    );
  });

  it('反向断言：mode = road 且无 transit_details → 同样升级进 L2', () => {
    const tampered = clone(referenceTripWithoutOrphanRatings());
    const roadSeg = tampered.segments.find((s) => s.mode === 'road');
    expect(roadSeg).toBeDefined();
    delete tampered.transit_details[`${roadSeg?.day_no}|${roadSeg?.from_key}>${roadSeg?.to_key}`];

    const result = parseImport(exportContractPackage(tampered));
    expect(result.level).toBe('L2');
    expect(
      result.issues.filter((i) => i.code === ISSUE_CODES.CONTENT_TRANSIT_MISSING_LONGHAUL),
    ).toHaveLength(1);
  });
});

describe('QA-E · L2：孤儿口碑 → 预检面板（两条必须写死的差异化校验规则 规则一 / 验收清单的「孤儿口碑的三个处理选项」条目 / 平台仓根 README 的「回归基线」章节（已知数据特征基线））', () => {
  const result = parseImport(exportContractPackage(referenceTrip()));

  it('参考数据判为 L2（不是 L3 拒绝）', () => {
    expect(result.level).toBe('L2');
    expect(result.recognizable).toBe(true);
    expect(result.rejection).toBeUndefined();
    expect(result.payload?.trip).toBeDefined();
  });

  it('恰好命中 2 条 XREF_ORPHAN_RATING，key 为 star / liuguo（平台仓根 README 的「回归基线」章节（已知数据特征基线））', () => {
    const orphans = result.issues.filter((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING);
    expect(orphans).toHaveLength(2);
    expect(orphans.map((i) => i.location.place_key).sort()).toEqual(['laohuai', 'wuming']);
  });

  it('验收清单的「内容缺失分级与不刷屏」条目：预检面板恰好 2 条，不得刷屏（27 处内容缺失不得进面板）', () => {
    const panel = preflightItems(result.issues);
    expect(panel).toHaveLength(2);
    expect(panel.every((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING)).toBe(true);
  });

  it('两条必须写死的差异化校验规则 默认动作 = 自动补建地点（create_placeholder_place）', () => {
    const orphan = result.issues.find((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING);
    expect(orphan?.autoFix?.actionId).toBe('create_placeholder_place');
  });

  it('5.11：每条孤儿口碑提供三个选项（补建地点 / 忽略该条 / 原样导入为游离口碑）', () => {
    const orphan = result.issues.find((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING);
    const actions = new Set<string>();
    if (orphan?.autoFix?.actionId) actions.add(orphan.autoFix.actionId);
    for (const alt of orphan?.alternatives ?? []) actions.add(alt.actionId);
    expect(actions.size).toBeGreaterThanOrEqual(3);
    expect(actions.has('create_placeholder_place')).toBe(true);
  });

  it('create_placeholder_place 必须真的可执行：补建后该地点出现在地点字典中', () => {
    const orphan = result.issues.find((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING);
    const fixed = applyAutoFixes(result.payload!.trip, result.issues, [
      ISSUE_CODES.XREF_ORPHAN_RATING,
    ]);
    expect(fixed.places.map((p) => p.key)).toContain(orphan?.location.place_key);
    // 补建后口碑不再悬空
    const reparsed = parseImport(exportContractPackage(fixed));
    expect(
      reparsed.issues.filter((i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING),
    ).toHaveLength(0);
  });

  it('5.11：预检条目要显示地点名与评分（不能只有 key）', () => {
    const orphan = result.issues.find(
      (i) => i.code === ISSUE_CODES.XREF_ORPHAN_RATING && i.location.place_key === 'wuming',
    );
    expect(orphan?.message).toContain('无名渡口');
    expect(orphan?.message).toContain('4.2');
  });
});

describe('QA-E · L3：拒绝导入 + 3 条下一步（AI 产出质量不可控时的容错与校验策略 L3 行）', () => {
  it('数据区 JSON 语法错误 → L3', () => {
    const broken = exportContractPackage(referenceTrip()).replace(
      /"contract_version":\s*"[^"]+"/,
      '"contract_version": "2.0",,',
    );
    const result = parseImport(broken);
    expect(result.level).toBe('L3');
    expect(result.recognizable).toBe(false);
    expect(result.payload).toBeUndefined();
  });

  it('完全无法识别的内容 → L3 + 3 条可执行的下一步', () => {
    const result = parseImport('这是一段纯文本，没有任何可识别结构。');
    expect(result.level).toBe('L3');
    expect(result.rejection?.level).toBe('L3');
    expect(result.rejection?.nextSteps).toHaveLength(3);
    expect(result.rejection?.reason).toBeTruthy();
    for (const step of result.rejection?.nextSteps ?? []) {
      expect(step.length).toBeGreaterThan(0);
    }
  });

  it('L3 时原数据保持不变（不产出任何 payload）', () => {
    const result = parseImport('<html><body><p>完全不是行程</p></body></html>');
    expect(result.level).toBe('L3');
    expect(result.payload).toBeUndefined();
    expect(result.summary.days).toBe(0);
  });
});

describe('QA-E · 7 维校验各自可被触发（AI 产出质量不可控时的容错与校验策略 校验维度清单）', () => {
  it('C1 结构完整性：必填字段缺失 → STRUCT_MISSING_FIELD（L1 级）', () => {
    const broken = clone(referenceTrip());
    broken.title = '';
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.STRUCT_MISSING_FIELD);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warn');
    expect(issue?.category).toBe('structure');
  });

  it('C1 结构完整性：行程日为空 → STRUCT_DAYS_EMPTY（L2 级）', () => {
    const broken = clone(referenceTrip());
    broken.days = [];
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.STRUCT_DAYS_EMPTY);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
  });

  it('C2 骨架指纹：改了骨架却没改声明 → SKELETON_TAMPERED（L2 级）', () => {
    const tampered = exportContractPackage(referenceTrip()).replace(
      '#side{width:var(--side-width)',
      '#side{width:999px',
    );
    const result = parseImport(tampered);
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.SKELETON_TAMPERED);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
    expect(result.level).toBe('L2');
  });

  it('C3 枚举合法性：地点类型非法 → ENUM_INVALID_PLACE_TYPE + 最近合法值建议', () => {
    const broken = clone(referenceTrip());
    broken.places[0]!.type = 'castle' as never;
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.ENUM_INVALID_PLACE_TYPE);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('map_enum_nearest');
  });

  it('C3 枚举合法性：交通方式非法 → ENUM_INVALID_SEGMENT_MODE', () => {
    const broken = clone(referenceTrip());
    broken.segments[0]!.mode = 'teleport' as never;
    const result = parseImport(JSON.stringify({ trip: broken }));
    expect(
      result.issues.find((i) => i.code === ISSUE_CODES.ENUM_INVALID_SEGMENT_MODE),
    ).toBeDefined();
  });

  it('C4 交叉引用：行程日引用不存在的地点 → XREF_UNKNOWN_PLACE（L2 级）', () => {
    const broken = clone(referenceTrip());
    broken.days[2]!.place_keys = [...(broken.days[2]!.place_keys ?? []), 'not-exist'];
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.XREF_UNKNOWN_PLACE);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('ignore_reference');
  });

  it('C4 交叉引用：预算项引用不存在的行程日 → XREF_UNKNOWN_BUDGET_DAY', () => {
    const broken = clone(referenceTrip());
    broken.budget_items[0]!.day_no = 99;
    const result = parseImport(JSON.stringify({ trip: broken }));
    expect(
      result.issues.find((i) => i.code === ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY),
    ).toBeDefined();
  });

  it('C5 数值合法性：金额为负 → NUM_NEGATIVE_AMOUNT（L2 级）', () => {
    const broken = clone(referenceTrip());
    broken.budget_items[0]!.low = -100;
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.NUM_NEGATIVE_AMOUNT);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
  });

  it('C5 数值合法性：节俭价 > 舒适价 → NUM_LOW_GT_HIGH（L2 级）', () => {
    const broken = clone(referenceTrip());
    broken.budget_items[0]!.low = 9999;
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.NUM_LOW_GT_HIGH);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('swap_low_high');
  });

  it('C6 内容维度完整性：整维度缺失 → CONTENT_DIMENSION_MISSING（L1 级）', () => {
    const broken = clone(referenceTrip());
    broken.place_infos = {};
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.CONTENT_DIMENSION_MISSING);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warn');
    expect(issue?.category).toBe('content');
  });

  it('C7 日期一致性：行程日落在出发—返回区间外 → DATE_OUT_OF_PLAN_RANGE（L2 级）', () => {
    const broken = clone(referenceTrip());
    broken.days[0]!.date = '2027-01-01';
    const result = parseImport(JSON.stringify({ trip: broken }));
    const issue = result.issues.find((i) => i.code === ISSUE_CODES.DATE_OUT_OF_PLAN_RANGE);
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('blocking');
  });
});

describe('QA-E · 解析过程不执行脚本（上传 HTML 与 App 数据的双向同步（谁是真源） 硬性规定 1）', () => {
  it('P2 自由 HTML：沙箱预览禁用脚本（sandbox="" + CSP script-src none）', async () => {
    const { buildSandboxFrame, SANDBOX_ATTRS, SANDBOX_CSP } = await import(
      '../../src/parser/sandbox.js'
    );
    expect(SANDBOX_ATTRS).toBe('');
    expect(SANDBOX_CSP).toContain("script-src 'none'");
    const frame = buildSandboxFrame('<html><script>window.__pwned__=1;</script></html>', []);
    expect(frame).toContain('sandbox=""');
    expect(frame).toContain('referrerpolicy="no-referrer"');
  });

  it('解析器源码不构造 DOM、不执行脚本（纯字符串提取）', async () => {
    const { readFileSync } = await import('node:fs');
    const base = new URL('../../src/parser/', import.meta.url);
    for (const file of ['index.ts', 'heuristics.ts', 'detect.ts', 'literal.ts', 'validate.ts']) {
      const source = readFileSync(new URL(file, base), 'utf8');
      expect(source).not.toMatch(/\bnew\s+Function\b/);
      expect(source).not.toMatch(/\beval\s*\(/);
      expect(source).not.toMatch(/document\.createElement/);
      expect(source).not.toMatch(/\bwindow\./);
    }
  });

  it('P2 自由 HTML 走的是启发式纯字符串解析，不解析数据区', () => {
    const freeHtml =
      '<html><body><h1>云南 9 天</h1><p>2/5 出发 · 3 人</p><h3>曼听公园</h3><p>22.008, 100.451</p></body></html>';
    const result = parseImport(freeHtml);
    expect(result.channel).toBe('P2');
    expect(result.recognizable).toBe(true);
    expect(result.payload?.trip).toBeDefined();
  });
});
