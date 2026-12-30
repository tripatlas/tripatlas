import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { buildDraftReview, diffTrips } from '@tripatlas/core/edit';
import { DraftReviewWalk } from '../../../packages/ui/src/online/components/DraftReviewWalk';
import { initialReviewSession, moveReview, reviewPosition } from '../../../packages/ui/src/online/components/draftReviewSession';

const days = Array.from({ length: 9 }, (_, i) => ({
  day_no: i + 1, title: '', place_keys: i === 2 ? ['east'] : i === 8 ? ['west'] : [],
}));
const before = { days, places: [{ key: 'east', name: '望云台' }, { key: 'west', name: '望云台' }] };
const after = structuredClone(before);
after.days[2]!.place_keys = [];
after.days[8]!.place_keys.push('east');
after.days[8]!.title = '山顶日落';
const model = buildDraftReview(before, after, diffTrips(before, after));

it('重排按条目标识定位，当前条目消失则回到范围内第一处，空范围不产生虚假进度', () => {
  const state = moveReview(initialReviewSession, model, 'next');
  const reversed = { ...model, entries: [...model.entries].reverse() };
  expect(reviewPosition(state, reversed).current?.id).toBe(model.entries[1]!.id);
  const remaining = { ...model, entries: model.entries.slice(0, 1) };
  expect(reviewPosition(state, remaining).current?.id).toBe(model.entries[0]!.id);
  expect(moveReview(state, { ...model, entries: [] }, 'next').seen.size).toBe(1);
});
function Review({ basis }: { basis: string }) {
  const [detail, setDetail] = useState(false);
  const [started, onStart] = useState(false);
  return <DraftReviewWalk key={basis} model={model} started={started} onStart={onStart} inDetails={detail}
    onInspect={() => setDetail(true)} onReturn={() => setDetail(false)} />;
}

it('九天行程按天与条目区分同名地点，返回详情后保留进度，更换基准后重新开始', () => {
  const ui = render(<Review basis="current" />);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('逐处审阅');
  click('下一处');
  expect(screen.getByText('第 2 / 2 处 · 已看 1 处')).toBeTruthy();
  click('查看这一天');
  click('返回第 2 处变化');
  expect(document.activeElement?.textContent).toBe('查看这一天');
  click('上一处');
  click('下一处');
  click('标记最后一处已看');
  expect(screen.getByText('第 2 / 2 处 · 已看 2 处')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '9' } });
  expect(screen.getByText('第 1 / 2 处 · 已看 2 处')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '3' } });
  expect(screen.getByText('第 1 / 1 处 · 已看 1 处')).toBeTruthy();
  ui.rerender(<Review basis="creation" />);
  expect(screen.getByText('第 1 / 2 处 · 已看 0 处')).toBeTruthy();
});
