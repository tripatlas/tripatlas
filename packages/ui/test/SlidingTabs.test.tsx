// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SlidingTabList, useTabSlide } from '../src/online/index.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Harness(): JSX.Element {
  const [active, setActive] = useState('one');
  const panelClass = useTabSlide(active, ['one', 'two', 'three']);
  return (
    <div>
      <SlidingTabList activeKey={active} role="tablist" aria-label="测试页签">
        {['one', 'two', 'three'].map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active === key}
            onClick={() => setActive(key)}
          >
            {key}
          </button>
        ))}
      </SlidingTabList>
      <div data-testid="panel" className={panelClass}>
        {active}
      </div>
    </div>
  );
}

describe('SlidingTabList / useTabSlide', () => {
  it('渲染不可交互的指示器，零矩形环境下也能就绪且不报错', () => {
    render(<Harness />);
    const list = screen.getByRole('tablist', { name: '测试页签' });
    expect(list.getAttribute('data-ready')).toBe('true');
    const indicator = list.querySelector('.ta-sliding-tab-indicator');
    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute('aria-hidden')).toBe('true');
  });

  it('切换页签时显示滑动指示器并在动画结束后收起', () => {
    vi.useFakeTimers();
    render(<Harness />);
    const list = screen.getByRole('tablist', { name: '测试页签' });
    expect(list.getAttribute('data-sliding')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'two' }));
    expect(list.getAttribute('data-sliding')).toBe('true');
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(list.getAttribute('data-sliding')).toBeNull();
  });

  it('内容面板按页签顺序获得方向性滑入 class，且不重挂载', () => {
    const { rerender } = render(<Harness />);
    const panel = screen.getByTestId('panel');
    expect(panel.className).toBe('ta-tab-panel');
    fireEvent.click(screen.getByRole('tab', { name: 'two' }));
    expect(screen.getByTestId('panel')).toBe(panel);
    expect(panel.className).toContain('ta-tab-panel--forward');
    expect(panel.className).toContain('ta-tab-panel--turn-1');
    fireEvent.click(screen.getByRole('tab', { name: 'one' }));
    expect(screen.getByTestId('panel')).toBe(panel);
    expect(panel.className).toContain('ta-tab-panel--backward');
    expect(panel.className).toContain('ta-tab-panel--turn-0');
    rerender(<Harness />);
  });
});
