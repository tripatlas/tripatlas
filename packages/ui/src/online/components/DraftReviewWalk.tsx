import Button from '@mui/material/Button';
import { useLayoutEffect, useRef, useState } from 'react';
import type { DiffTargets, TripDiff } from '@tripatlas/core/edit';

interface Props {
  diff: TripDiff;
  inDetails: boolean;
  onInspect: (day: number | null, key: string, targets?: DiffTargets) => void;
  onReturn: () => void;
}

export function DraftReviewWalk({ diff, inDetails, onInspect, onReturn }: Props): JSX.Element | null {
  const entries = [
    ...diff.days.flatMap(day => day.lines.map((line, i) => ({
      key: `day:${day.day_no}:${i}`, day: day.day_no, group: `第 ${day.day_no} 天`, line,
    }))),
    ...diff.sections.flatMap(section => section.lines.map((line, i) => ({
      key: `section:${section.key}:${i}`, day: null, group: section.label, line,
    }))),
  ];
  const [started, setStarted] = useState(false);
  const [day, setDay] = useState('');
  const [index, setIndex] = useState(0);
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const [inspecting, setInspecting] = useState(false);
  const nav = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const range = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (started) range.current?.focus();
  }, [started]);
  useLayoutEffect(() => {
    if (inspecting || restore.current) {
      const control = nav.current;
      control?.focus();
      // 宿主在同一次布局更新中恢复滚动位置，随后让键盘焦点避开固定栏。
      if (control) requestAnimationFrame(() => {
        if (document.activeElement === control) control.scrollIntoView?.({ block: 'center', behavior: 'instant' });
      });
    }
    if (!inDetails) {
      restore.current = false;
      setInspecting(false);
    }
  }, [inspecting, inDetails]);
  const filtered = entries.filter(entry => !day || entry.day === Number(day));
  const current = filtered[index];
  if (!current) return null;
  if (inDetails) return inspecting ? (
    <Button type="button" variant="outlined" size="small" ref={nav} onClick={onReturn}>返回第 {index + 1} 处变化</Button>
  ) : null;
  if (!started) return (
    <Button type="button" variant="outlined" size="small" onClick={() => setStarted(true)}>逐处审阅</Button>
  );
  const last = index === filtered.length - 1;
  const complete = last && filtered.every(entry => seen.has(entry.key));
  return (
    <section className="ta-change-group" aria-label="逐处审阅">
      <div className="ta-review-walk">
        <label>审阅范围 <select ref={range} value={day} onChange={event => { setDay(event.target.value); setIndex(0); }}>
          <option value="">全部变化</option>
          {diff.changed_day_nos.map(no => <option key={no} value={no}>第 {no} 天</option>)}
        </select></label>
        <small>{entries.filter(e => e.line.label === '新增地点').length} 处新增地点 · {entries.filter(e => e.line.label === '移除地点').length} 处移除地点 · {entries.filter(e => e.line.label === '地点顺序').length} 处顺序调整 · {entries.filter(e => (e.line.targets?.after ?? e.line.targets?.before)?.kind === 'segment').length} 处交通变化</small>
        <div aria-live="polite">
          <p>第 {index + 1} / {filtered.length} 处 · 已看 {filtered.filter(e => seen.has(e.key)).length} 处</p>
          <strong>{current.group} · {current.line.label}</strong>
          {current.line.before && <p>原来：{current.line.before}</p>}
          {current.line.after && <p>草稿：{current.line.after}</p>}
        </div>
        <div className="ta-review-walk__actions">
          {(current.day !== null || current.line.targets) && <Button type="button" variant="outlined" size="small" ref={nav} onClick={() => {
            restore.current = true;
            setInspecting(true);
            onInspect(current.day, current.key, current.line.targets);
          }}>{current.day !== null ? '查看这一天' : '查看位置'}</Button>}
          <Button type="button" variant="outlined" size="small" disabled={!index} onClick={() => setIndex(index - 1)}>上一处</Button>
          <Button type="button" variant="outlined" size="small" disabled={complete} onClick={() => {
            setSeen(previous => new Set(previous).add(current.key));
            if (!last) setIndex(index + 1);
          }}>{complete ? '已看完' : last ? '标记最后一处已看' : '下一处'}</Button>
        </div>
      </div>
    </section>
  );
}
