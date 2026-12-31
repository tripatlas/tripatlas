// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useExpenseFeedback } from '../src/online/components/ExpenseFeedback.js';

const scope = {};
function Panel({ drawer = false }: { drawer?: boolean }): JSX.Element {
  const feedback = useExpenseFeedback(scope, false, false);
  return (
    <main className="ta-plan-body">
      <div className={drawer ? 'ta-expense-drawer' : 'trip-render-host'}>
        <div data-sk={drawer ? undefined : 'side'} className={drawer ? 'ta-expense-form__body' : undefined}>
          {!drawer && <header data-sk="sidehead" />}
          <button onClick={() => feedback.show('meal', '已记')}>保存</button>
          <ul><li {...feedback.row('meal')}>午餐</li></ul>
        </div>
      </div>
    </main>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  { title: '完整可见', y: 140, height: 50, delta: 0 },
  { title: '被吸顶栏部分遮挡', y: 119, height: 50, delta: -21 },
  { title: '超高行覆盖整个可视区', y: 90, height: 550, delta: 0 },
  { title: '抽屉底栏遮住末尾', y: 480, height: 50, delta: 30, drawer: true },
  { title: '抽屉上方屏外且减少动态', y: 10, height: 50, delta: -90, drawer: true, reduced: true },
  { title: '软键盘压缩可视区域', y: 340, height: 50, delta: 40, drawer: true, keyboard: true },
])('快记反馈：$title，只按需滚动当前内容区且保留焦点', ({ y, height, delta, drawer, reduced, keyboard }) => {
  vi.stubGlobal('matchMedia', () => ({ matches: !!reduced }));
  vi.stubGlobal('visualViewport', { offsetTop: 0, height: keyboard ? 350 : 700 });
  render(<Panel drawer={drawer} />);
  const submit = screen.getByRole('button');
  const body = submit.parentElement!;
  const row = screen.getByRole('listitem');
  const background = screen.getByRole('main');
  Object.defineProperties(body, { clientHeight: { value: 400 }, scrollHeight: { value: 1300 } });
  body.getBoundingClientRect = () => new DOMRect(0, 100, 320, 400);
  if (!drawer) body.querySelector('header')!.getBoundingClientRect = () => new DOMRect(0, 100, 320, 40);
  row.getBoundingClientRect = () => new DOMRect(0, y, 320, height);
  body.scrollBy = vi.fn();
  background.scrollBy = vi.fn();
  row.scrollIntoView = vi.fn();
  submit.focus();
  fireEvent.click(submit);
  expect(row.hasAttribute('data-expense-highlight')).toBe(true);
  expect(body.scrollBy).toHaveBeenCalledTimes(delta ? 1 : 0);
  if (delta) expect(body.scrollBy).toHaveBeenCalledWith({ top: delta, behavior: reduced ? 'instant' : 'smooth' });
  expect(background.scrollBy).not.toHaveBeenCalled();
  expect(row.scrollIntoView).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(submit);
});
