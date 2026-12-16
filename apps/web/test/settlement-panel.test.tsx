/**
 * 结算面板测试。
 * ---------------------------------------------------------------
 * 结算数值全部来自 `@tripatlas/shared/split` 的 `settle`，
 * 本测试只验证**展示口径**与**participant 只看自己**的可见性规则。
 */

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { settle, splitEqual } from '@tripatlas/shared/split';
import type { Member } from '@tripatlas/shared/types';
import { SettlementPanel } from '../src/components/SettlementPanel';



/** 成员。 */
const MEMBERS: Member[] = [
  {
    id: 'a',
    user_id: 'u_a',
    plan_id: 'p',
    display_name: '张三',
    role: 'owner',
    contact: 'none',
    joined_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
  },
  {
    id: 'b',
    user_id: 'u_b',
    plan_id: 'p',
    display_name: '李四',
    role: 'admin',
    contact: 'none',
    joined_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
  },
];

/** 构造结算：张三垫付 300，李四垫付 100，两人均分 400 → 各应付 200。 */
function buildSettlement(): ReturnType<typeof settle> {
  const shares = splitEqual(40000, ['a', 'b'], ['a', 'b']);
  return settle(shares, { a: 30000, b: 10000 });
}

describe('SettlementPanel', () => {
  it('展示净额表与最少转账清单', () => {
    const settlement = buildSettlement();
    render(<SettlementPanel settlement={settlement} members={MEMBERS} />);
    const text = screen.getByTestId('settlement-panel').textContent ?? '';
    expect(text).toContain('张三');
    expect(text).toContain('李四');
    expect(text).toContain('应收');
    expect(text).toContain('应付');
    expect(text).toContain('1 笔结清');
  });

  it('selfOnly（participant）时只显示自己，且不显示全局转账清单', () => {
    const settlement = buildSettlement();
    render(
      <SettlementPanel
        settlement={settlement}
        members={MEMBERS}
        selfOnly
        currentMemberId="a"
      />,
    );
    const text = screen.getByTestId('settlement-panel').textContent ?? '';
    expect(text).toContain('张三');
    expect(text).not.toContain('李四');
    expect(text).not.toContain('笔结清');
  });

  it('所有人已结清时提示无需转账', () => {
    const shares = splitEqual(20000, ['a', 'b'], ['a', 'b']);
    const settlement = settle(shares, { a: 20000, b: 20000 });
    render(<SettlementPanel settlement={settlement} members={MEMBERS} />);
    expect(screen.getByTestId('settlement-panel').textContent).toContain('已结清');
  });
});
