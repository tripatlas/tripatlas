/**
 * 导入分析 & 逐条修复重新校验测试。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TripData } from '../../src/types/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import {
  analyzeImport,
  applyIssueFixes,
  issueKey,
  parseImport,
  resolveImportIssues,
  validateTripData,
  type AutoFixActionId,
  type ImportAnalysis,
  type ImportIssue,
} from '../../src/parser/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'src', '__fixtures__', 'reference-sample.json');

function referenceTrip(): TripData {
  return JSON.parse(readFileSync(FIXTURE, 'utf8')) as TripData;
}

function defaultsFor(analysis: ImportAnalysis): Record<string, AutoFixActionId> {
  const map: Record<string, AutoFixActionId> = {};
  for (const issue of analysis.issues) {
    if (issue.severity !== 'blocking') continue;
    const action = issue.autoFix?.actionId;
    if (action && action !== 'keep_as_is') map[issueKey(issue)] = action;
  }
  return map;
}

describe('analyzeImport：单次分析', () => {
  it('契约包 HTML：返回完整问题（含修复选项）、摘要与来源', () => {
    const html = exportContractPackage(referenceTrip());
    const analysis = analyzeImport(html);
    expect(analysis.source).toBe('inbox_html');
    expect(analysis.format).toBe('contract_html');
    expect(analysis.tier).toBe('needs_confirm');
    expect(analysis.trip?.days).toHaveLength(9);
    expect(analysis.summary?.budget_items).toBe(38);
    const blocking = analysis.issues.filter((issue) => issue.severity === 'blocking');
    expect(blocking).toHaveLength(2);
    expect(blocking.every((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(true);
    expect(blocking[0]?.autoFix?.actionId).toBe('create_placeholder_place');
    expect(blocking[0]?.alternatives?.some((alt) => alt.actionId === 'drop_orphan_rating')).toBe(true);
  });

  it('JSON / 围栏 JSON 归类为 JSON 来源，并保留提取说明', () => {
    const clean = referenceTrip();
    const known = new Set(clean.places.map((place) => place.key));
    clean.ratings = Object.fromEntries(
      Object.entries(clean.ratings).filter(([key, rating]) => known.has(rating.place_key ?? key)),
    );
    const pure = analyzeImport(JSON.stringify({ trip: clean }));
    expect(pure.source).toBe('inbox_json');
    expect(pure.tier).toBe('adoptable');
    expect(pure.notes).toHaveLength(0);

    const fenced = analyzeImport(['说明文字', '```json', JSON.stringify({ trip: clean }), '```'].join('\n'));
    expect(fenced.source).toBe('inbox_json');
    expect(fenced.format).toBe('fenced_json');
    expect(fenced.notes[0]?.code).toBe('JSON_FOUND_IN_FENCE');
    expect(fenced.tier).toBe('adoptable');
  });

  it('自然语言日程：没有契约结果但给出原始行程与说明', () => {
    const analysis = analyzeImport('D1 上午 昆明出发，下午到大理');
    expect(analysis.source).toBe('inbox_text');
    expect(analysis.format).toBe('schedule');
    expect(analysis.parsed).toBeNull();
    expect(analysis.tier).toBe('needs_confirm');
    expect(analysis.trip?.days[0]?.slots.morning).toContain('昆明');
    expect(analysis.notes.some((note) => note.code === 'SCHEDULE_PARTIAL')).toBe(true);
  });

  it('认不出：不再提示下载原文', () => {
    const analysis = analyzeImport('今天天气不错，去吃了碗米线。');
    expect(analysis.tier).toBe('unknown');
    expect(analysis.trip).toBeNull();
    const text = analysis.notes.map((note) => note.message).join(' ');
    expect(text).not.toContain('下载');
  });
});

describe('逐条修复与重新校验', () => {
  it('两条孤儿口碑分别选择「补地点 / 删口碑」：只改各自那一处，阻塞项清零', () => {
    const analysis = analyzeImport(exportContractPackage(referenceTrip()));
    const blocking = analysis.issues.filter((issue) => issue.severity === 'blocking');
    expect(blocking).toHaveLength(2);
    const decisions: Record<string, AutoFixActionId> = {
      [issueKey(blocking[0]!)]: 'create_placeholder_place',
      [issueKey(blocking[1]!)]: 'drop_orphan_rating',
    };
    const resolved = resolveImportIssues(analysis.trip!, analysis.issues, decisions, analysis.validateOptions);
    expect(resolved.issues.filter((issue) => issue.severity === 'blocking')).toHaveLength(0);
    expect(resolved.level).toBe('L1');
    expect(resolved.trip.places).toHaveLength(33);
    expect(Object.keys(resolved.trip.ratings)).toHaveLength(23);
    expect(resolved.summary.places).toBe(33);
    expect(resolved.summary.ratings).toBe(23);
    expect(resolved.phases.length).toBeGreaterThan(0);
  });

  it('同一动作 id 不会误用到别的问题上（逐条动作互不影响）', () => {
    const trip = referenceTrip();
    trip.budget_items[0] = { ...trip.budget_items[0]!, low: -30, high: -50 };
    trip.budget_items[1] = { ...trip.budget_items[1]!, low: -20, high: -40 };
    const issues: ImportIssue[] = validateTripData(trip).filter((issue) => issue.code === 'NUM_NEGATIVE_AMOUNT');
    expect(issues).toHaveLength(2);
    const decisions: Record<string, AutoFixActionId> = {
      [issueKey(issues[0]!)]: 'clamp_to_zero',
      [issueKey(issues[1]!)]: 'abs_amount',
    };
    const fixed = applyIssueFixes(trip, issues, decisions);
    // 第一条负负得正后仍 low>high 会另有问题；这里只验证两条各自执行了不同动作。
    expect(fixed.budget_items[0]!.low).toBe(0);
    expect(fixed.budget_items[0]!.high).toBe(0);
    expect(fixed.budget_items[1]!.low).toBe(20);
    expect(fixed.budget_items[1]!.high).toBe(40);
  });

  it('保留原样（keep_as_is）不消除阻塞项', () => {
    const analysis = analyzeImport(exportContractPackage(referenceTrip()));
    const blocking = analysis.issues.filter((issue) => issue.severity === 'blocking');
    const decisions: Record<string, AutoFixActionId> = {};
    for (const issue of blocking) decisions[issueKey(issue)] = 'keep_as_is';
    const resolved = resolveImportIssues(analysis.trip!, analysis.issues, decisions, analysis.validateOptions);
    expect(resolved.issues.filter((issue) => issue.severity === 'blocking')).toHaveLength(2);
    expect(resolved.level).toBe('L2');
  });

  it('精简 JSON（只有 title + days）仍能识别为 inbox_json，不被形状检查误判成认不出', () => {
    const raw = JSON.stringify({
      title: '精简行程',
      days: [
        {
          day_no: 1,
          title: 'D1 出发',
          place_keys: [],
          slots: { morning: '出发', afternoon: '游览', evening: '' },
        },
      ],
    });
    const analysis = analyzeImport(raw);
    expect(analysis.source).toBe('inbox_json');
    expect(analysis.format).toBe('json');
    expect(analysis.trip).not.toBeNull();
    expect(analysis.trip?.days).toHaveLength(1);
    expect(analysis.tier).not.toBe('unknown');
  });

  it('parseImport 的 fixDecisions 会重新校验并更新级别 / 摘要', () => {
    const html = exportContractPackage(referenceTrip());
    const before = parseImport(html);
    expect(before.level).toBe('L2');
    const decisions = defaultsFor({ issues: before.issues } as ImportAnalysis);
    const fixed = parseImport(html, { fixDecisions: decisions });
    expect(fixed.level).toBe('L1');
    expect(fixed.issues.some((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(false);
    expect(fixed.summary.places).toBe(34);
    expect(fixed.payload?.trip.places).toHaveLength(34);
  });
});
