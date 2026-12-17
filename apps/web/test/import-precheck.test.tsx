/**
 * 导入前确认面板测试。
 * ---------------------------------------------------------------
 * - 只把阻塞项渲染成单选卡片，提示项只给一行汇总；
 * - 文案不出现错误码与内部术语；
 * - 参考数据：2 条孤儿口碑，4 条公交明细缺失为提示项。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { parseImport, type ImportIssue } from '@tripatlas/core/parser';
import { ImportPrecheckPanel, selectPrecheckIssues } from '../src/components/ImportPrecheckPanel';
import { buildReferenceTrip } from '../src/data/referenceTrip';

/** 构造一条问题。 */
function makeIssue(overrides: Partial<ImportIssue> = {}): ImportIssue {
  return {
    code: 'XREF_ORPHAN_RATING',
    severity: 'blocking',
    category: 'xref',
    message: '口碑「无名渡口」没有对应的地点',
    location: { path: '/trip/ratings/wuming', label: '口碑 · 无名渡口' },
    impact: '该口碑不会出现在任何地点卡片上',
    autoFix: { actionId: 'create_placeholder_place', label: '补建地点' },
    alternatives: [
      { actionId: 'drop_orphan_rating', label: '忽略该条口碑' },
      { actionId: 'keep_as_is', label: '原样导入' },
    ],
    ...overrides,
  };
}

/** 参考数据的解析结果。 */
function parseReference(): ReturnType<typeof parseImport> {
  return parseImport(JSON.stringify({ trip: buildReferenceTrip() }));
}

describe('导入前确认面板', () => {
  it('selectPrecheckIssues 只挑出 blocking 问题', () => {
    const issues: ImportIssue[] = [
      makeIssue({ code: 'XREF_ORPHAN_RATING', severity: 'blocking' }),
      makeIssue({ code: 'CONTENT_TRANSIT_MISSING', severity: 'warn' }),
      makeIssue({ code: 'CONTENT_DIMENSION_MISSING', severity: 'info' }),
    ];
    const selected = selectPrecheckIssues(issues);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.severity).toBe('blocking');
  });

  it('只渲染阻塞项成单选卡片；提示项只给一行数量汇总；不出现错误码', () => {
    const issues: ImportIssue[] = [
      makeIssue(),
      makeIssue({
        location: { path: '/trip/ratings/laohuai', label: '口碑 · 老槐树' },
        message: '口碑「老槐树」没有对应的地点',
      }),
      makeIssue({ code: 'CONTENT_TRANSIT_MISSING', severity: 'warn' }),
      makeIssue({ code: 'CONTENT_DIMENSION_MISSING', severity: 'info' }),
      makeIssue({ code: 'STRUCT_MISSING_FIELD', severity: 'warn' }),
    ];
    const onDecide = vi.fn();
    render(
      <ImportPrecheckPanel
        issues={issues}
        remainingIssues={[issues[0]!]}
        decisions={{ 'XREF_ORPHAN_RATING@/trip/ratings/wuming': 'create_placeholder_place' }}
        onDecide={onDecide}
      />,
    );

    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(items[0]?.getAttribute('data-resolved')).toBe('false');
    expect(items[1]?.getAttribute('data-resolved')).toBe('true');
    expect(screen.getByTestId('precheck-count').textContent).toContain('1 处需确认');
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('3');
    expect(screen.queryByTestId('precheck-confirm')).toBeNull();
    expect(screen.queryByTestId('precheck-cancel')).toBeNull();

    // 点击另一个选项会回调 onDecide
    const drop = items[0]!.querySelector<HTMLInputElement>('[data-testid="precheck-action-drop_orphan_rating"]');
    expect(drop).not.toBeNull();
    fireEvent.click(drop!);
    expect(onDecide).toHaveBeenCalledWith(issues[0], 'drop_orphan_rating');

    const panelText = screen.getByTestId('import-precheck-panel').textContent ?? '';
    for (const word of [
      'XREF_ORPHAN_RATING',
      'CONTENT_TRANSIT_MISSING',
      'CONTENT_DIMENSION_MISSING',
      'STRUCT_MISSING_FIELD',
      'L2',
      'P2',
      '指纹',
    ]) {
      expect(panelText).not.toContain(word);
    }
  });

  it('选择原样保留：标为已保留且不算待确认，仍可改回其他处理方式', () => {
    const issue = makeIssue();
    const onDecide = vi.fn();
    render(
      <ImportPrecheckPanel
        issues={[issue]}
        remainingIssues={[issue]}
        decisions={{ 'XREF_ORPHAN_RATING@/trip/ratings/wuming': 'keep_as_is' }}
        onDecide={onDecide}
      />,
    );
    const item = screen.getByTestId('precheck-item');
    expect(item.getAttribute('data-resolved')).toBe('true');
    expect(item.getAttribute('data-kept')).toBe('true');
    expect(screen.getByTestId('precheck-status').textContent).toBe('已保留');
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
    expect(screen.getByTestId('precheck-kept-note').textContent).toContain('1');
    // 仍能改回推荐修复
    const fix = screen.getByTestId('precheck-action-create_placeholder_place');
    fireEvent.click(fix);
    expect(onDecide).toHaveBeenCalledWith(issue, 'create_placeholder_place');
  });

  it('没有可执行修法的阻塞项标为需改原文，不渲染可选动作', () => {
    const hard = makeIssue({
      code: 'STRUCT_DAYS_EMPTY',
      severity: 'blocking',
      location: { path: '/trip/days', label: '每日安排' },
      message: '行程里没有每日安排',
      autoFix: undefined,
      alternatives: undefined,
    });
    render(
      <ImportPrecheckPanel
        issues={[hard]}
        remainingIssues={[hard]}
        decisions={{}}
        onDecide={() => undefined}
      />,
    );
    expect(screen.getByTestId('precheck-status').textContent).toBe('需改原文');
    expect(screen.getByTestId('precheck-count').textContent).toContain('需改原文');
    expect(screen.getByTestId('precheck-hard-note').textContent).toContain('修改原文后重新导入');
    expect(screen.queryByTestId('precheck-action-ignore_reference')).toBeNull();
  });

  it('默认预选推荐项，并标出「推荐」', () => {
    render(
      <ImportPrecheckPanel
        issues={[makeIssue()]}
        remainingIssues={[]}
        decisions={{ 'XREF_ORPHAN_RATING@/trip/ratings/wuming': 'create_placeholder_place' }}
        onDecide={() => undefined}
      />,
    );
    const radio = screen.getByTestId('precheck-action-create_placeholder_place') as HTMLInputElement;
    expect(radio.checked).toBe(true);
    expect(screen.getByTestId('precheck-item').textContent).toContain('推荐');
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
  });

  it('没有阻塞项时整个面板不渲染', () => {
    const { container } = render(
      <ImportPrecheckPanel
        issues={[makeIssue({ severity: 'warn' })]}
        decisions={{}}
        onDecide={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid="import-precheck-panel"]')).toBeNull();
  });
});

describe('参考数据基线', () => {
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

  it('判定级别为 L2，阻塞项恰好 2 条且都是孤儿口碑', () => {
    expect(result.level).toBe('L2');
    const l2 = selectPrecheckIssues(result.issues);
    expect(l2).toHaveLength(2);
    expect(l2.every((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(true);
    expect(l2.map((issue) => issue.location.place_key).sort()).toEqual(['laohuai', 'wuming']);
  });

  it('4 段无公交明细的交通段是提示项，不进确认卡片', () => {
    const l2 = selectPrecheckIssues(result.issues);
    expect(l2.some((issue) => issue.code === 'CONTENT_TRANSIT_MISSING')).toBe(false);
    const transitIssues = result.issues.filter((issue) => issue.code === 'CONTENT_TRANSIT_MISSING');
    expect(transitIssues).toHaveLength(4);
    expect(transitIssues.every((issue) => issue.severity === 'warn')).toBe(true);
  });

  it('渲染参考数据：2 张卡片，已按推荐处理时显示已全部处理，4 条提示只汇总', () => {
    render(
      <ImportPrecheckPanel
        issues={result.issues}
        remainingIssues={[]}
        decisions={{}}
        onDecide={() => undefined}
      />,
    );
    expect(screen.getAllByTestId('precheck-item')).toHaveLength(2);
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('4');
    const text = screen.getByTestId('import-precheck-panel').textContent ?? '';
    expect(text).toContain('无名渡口');
    expect(text).toContain('老槐树');
    expect(text).not.toContain('XREF_ORPHAN_RATING');
  });
});
