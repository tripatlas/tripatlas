/**
 * 空状态组件测试（每个空态都有主行动）。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EmptyState } from '../src/components/EmptyState';



describe('EmptyState', () => {
  it('渲染标题与说明', () => {
    render(<EmptyState title="还没有旅行计划" description="创建一个计划开始吧" />);
    expect(screen.getByTestId('empty-state').textContent).toContain('还没有旅行计划');
    expect(screen.getByTestId('empty-state').textContent).toContain('创建一个计划开始吧');
  });

  it('主行动可点击并触发回调', () => {
    const onAction = vi.fn();
    render(<EmptyState title="还没有账单" actionLabel="＋ 记一笔" onAction={onAction} />);
    const button = screen.getByTestId('empty-state-action');
    expect(button.textContent).toContain('记一笔');
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('次要行动可点击并触发回调', () => {
    const onSecondary = vi.fn();
    render(
      <EmptyState
        title="还没有行程"
        actionLabel="导入行程"
        onAction={() => undefined}
        secondaryLabel="模板生成"
        onSecondary={onSecondary}
      />,
    );
    fireEvent.click(screen.getByTestId('empty-state-secondary'));
    expect(onSecondary).toHaveBeenCalledTimes(1);
  });

  it('没有行动文案时不渲染行动按钮', () => {
    render(<EmptyState title="只有标题" />);
    expect(screen.queryByTestId('empty-state-action')).toBeNull();
    expect(screen.queryByTestId('empty-state-secondary')).toBeNull();
  });

  it('紧凑模式同样保留主行动', () => {
    render(<EmptyState compact title="紧凑空态" actionLabel="去处理" onAction={() => undefined} />);
    expect(screen.getByTestId('empty-state-action')).toBeTruthy();
  });
});
