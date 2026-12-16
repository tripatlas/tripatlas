/**
 * 导入预检分级测试（红线 3：L1 静默项不得刷屏）。
 * ---------------------------------------------------------------
 * 参考数据实测基线：
 * - 27 处内容缺失 = 9（无补充信息）+ 10（无口碑）+ 8（无公交明细）；
 * - **只有 2 条**孤儿口碑（`XREF_ORPHAN_RATING`）进 L2 预检；
 * - 其余 25 处一律 L1 静默占位，**不得刷屏**。
 */

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import { parseImport, type ImportIssue } from '@tripatlas/shared/parser';
import { ImportPrecheckPanel, selectPrecheckIssues } from '../src/components/ImportPrecheckPanel';
import rawLegacy from '../src/data/fixtures/reference-sample.json';



/** 构造一条问题。 */
function makeIssue(overrides: Partial<ImportIssue>): ImportIssue {
  return {
    code: 'XREF_ORPHAN_RATING',
    severity: 'blocking',
    category: 'xref',
    message: '口碑记录的 place_key 不在地点字典中',
    location: { path: '/trip/ratings/wuming', label: '口碑 star' },
    impact: '该口碑不会显示在地点卡片上',
    autoFix: { actionId: 'create_placeholder_place', label: '自动补建地点' },
    alternatives: [{ actionId: 'keep_as_is', label: '原样导入' }],
    ...overrides,
  };
}

/** 参考数据的解析结果（迁移 → 通道解析）。 */
function parseReference(): ReturnType<typeof parseImport> {
  const trip = migrateLegacy(rawLegacy as never, {
    travelers: 3,
    title: '合成样例',
    year: 2031,
  });
  return parseImport(JSON.stringify({ trip }));
}

describe('导入预检分级', () => {
  it('预检面板只挑出 L2（blocking）问题', () => {
    const issues: ImportIssue[] = [
      makeIssue({ code: 'XREF_ORPHAN_RATING', severity: 'blocking' }),
      makeIssue({ code: 'CONTENT_TRANSIT_MISSING', severity: 'warn' }),
      makeIssue({ code: 'CONTENT_DIMENSION_MISSING', severity: 'info' }),
    ];
    const selected = selectPrecheckIssues(issues);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.severity).toBe('blocking');
  });

  it('UI 上 L1 项不出现，只显示 L2 项并给出一行静默汇总', () => {
    const issues: ImportIssue[] = [
      makeIssue({ code: 'XREF_ORPHAN_RATING', severity: 'blocking' }),
      makeIssue({ code: 'XREF_ORPHAN_RATING', severity: 'blocking' }),
      makeIssue({ code: 'CONTENT_TRANSIT_MISSING', severity: 'warn' }),
      makeIssue({ code: 'CONTENT_DIMENSION_MISSING', severity: 'info' }),
      makeIssue({ code: 'STRUCT_MISSING_FIELD', severity: 'warn' }),
    ];
    render(
      <ImportPrecheckPanel
        issues={issues}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );

    // 恰好 2 条 L2 项
    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(screen.getByTestId('precheck-count').textContent).toContain('2');

    // 3 条 L1 项只给一行汇总，不逐条罗列
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('3');

    // L1 的错误码不得出现在面板里
    expect(document.body.textContent).not.toContain('CONTENT_TRANSIT_MISSING');
    expect(document.body.textContent).not.toContain('CONTENT_DIMENSION_MISSING');
  });

  it('没有 L2 问题时整个面板不渲染', () => {
    const { container } = render(
      <ImportPrecheckPanel
        issues={[makeIssue({ severity: 'warn' })]}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid="import-precheck-panel"]')).toBeNull();
  });
});

describe('参考数据实测基线', () => {
  const result = parseReference();

  it('参考行程的数量基线正确（9 天 / 32 地点 / 38 段 / 38 预算 / 27 餐食 / 24 口碑）', () => {
    expect(result.summary.days).toBe(9);
    expect(result.summary.places).toBe(32);
    expect(result.summary.segments).toBe(38);
    expect(result.summary.budget_items).toBe(38);
    expect(result.summary.meals).toBe(27);
    expect(result.summary.ratings).toBe(24);
    expect(result.summary.phases).toBe(3);
  });

  it('判定级别为 L2', () => {
    expect(result.level).toBe('L2');
  });

  it('预检面板恰好 2 条 —— 且都是孤儿口碑', () => {
    const l2 = selectPrecheckIssues(result.issues);
    expect(l2).toHaveLength(2);
    expect(l2.every((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(true);
    expect(l2.map((issue) => issue.location.place_key).sort()).toEqual(['laohuai', 'wuming']);
  });

  it('8 段无公交明细的交通段保持 L1 静默，不进预检面板', () => {
    const l2 = selectPrecheckIssues(result.issues);
    // 预检面板里不得出现任何一条公交明细缺失项
    expect(l2.some((issue) => issue.code === 'CONTENT_TRANSIT_MISSING')).toBe(false);
    // 它们存在，但级别是 warn（L1）
    const transitIssues = result.issues.filter(
      (issue) => issue.code === 'CONTENT_TRANSIT_MISSING',
    );
    expect(transitIssues).toHaveLength(8);
    expect(transitIssues.every((issue) => issue.severity === 'warn')).toBe(true);
    // 全部是 walk / city（无 air / road），因此**一条都不升级 L2**
    const modes = transitIssues.map((issue) => issue.location.path);
    expect(modes).toHaveLength(8);
  });

  it('渲染面板时条目数仍然恰好是 2（不刷屏）', () => {
    render(
      <ImportPrecheckPanel
        issues={result.issues}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(screen.getAllByTestId('precheck-item')).toHaveLength(2);
    expect(screen.getByTestId('precheck-count').textContent).toContain('2');
    // 8 条 L1 静默项只体现为一行汇总
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('8');
  });
});
