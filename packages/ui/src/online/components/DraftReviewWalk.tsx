import Button from '@mui/material/Button';
import { createPortal } from 'react-dom';
import { useLayoutEffect, useRef, useState } from 'react';
import type { DiffTargets, DraftReviewModel } from '@tripatlas/core/edit';

interface Props {
  entryHost?: HTMLElement | null;
  model: DraftReviewModel;
  started: boolean;
  onStart: (value: boolean) => void;
  inDetails: boolean;
  onInspect: (day: number | null, key: string, targets?: DiffTargets) => void;
  onReturn: () => void;
}

export function DraftReviewWalk({ model, started, onStart, inDetails, onInspect, onReturn, entryHost }: Props): JSX.Element | null {
  const [day, setDay] = useState('');
  const [index, setIndex] = useState(0);
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const [inspecting, setInspecting] = useState(false);
  const nav = useRef<HTMLButtonElement>(null);
  const range = useRef<HTMLSelectElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const previousStarted = useRef(started);
  useLayoutEffect(() => {
    if (started) range.current?.focus();
    else if (previousStarted.current) start.current?.focus();
    previousStarted.current = started;
  }, [started]);
  useLayoutEffect(() => {
    if (!inspecting) return;
    const control = nav.current;
    control?.focus({ preventScroll: inDetails });
    // The parent restores its scroll offset during layout, before this frame.
    if (control && !inDetails) requestAnimationFrame(() => {
      if (document.activeElement === control) control.scrollIntoView?.({ block: 'center', behavior: 'instant' });
    });
    if (!inDetails) setInspecting(false);
  }, [inspecting, inDetails]);

  const filtered = model.entries.filter(entry => !day || entry.days.includes(Number(day)));
  const current = filtered[index];
  if (!current) return null;
  if (inDetails) return inspecting ? (
    <div className="ta-review-walk__return">
      <Button type="button" variant="outlined" size="small" ref={nav} onClick={onReturn}>返回第 {index + 1} 处变化</Button>
    </div>
  ) : null;
  if (!started) {
    const entry = <Button type="button" variant="contained" size="small" ref={start} onClick={() => onStart(true)}>逐处审阅</Button>;
    return entryHost ? createPortal(entry, entryHost) : entry;
  }
  const last = index === filtered.length - 1;
  const complete = last && filtered.every(entry => seen.has(entry.id));
  const selectedDay = Number(day) || current.days.at(-1) || null;
  // On the source date open the original day, not the (default) destination.
  const targets = current.kind === 'move' && selectedDay === current.days[0]
    ? { before: current.targets?.before } : current.targets;
  const canInspect = Boolean(current.targets || selectedDay);
  return (
    <section className="ta-change-group" aria-label="逐处审阅">
      <div className="ta-review-walk">
        <div className="ta-review-walk__header">
          <label>审阅范围 <select ref={range} value={day} onChange={event => { setDay(event.target.value); setIndex(0); }}>
            <option value="">全部变化</option>
            {model.days.map(no => <option key={no} value={no}>第 {no} 天 {model.dates.get(no)}</option>)}
          </select></label>
          <Button type="button" size="small" onClick={() => onStart(false)}>返回清单</Button>
        </div>
        <small>影响 {model.days.length} 天{model.days.length > 0 && `（${model.days.map(no => model.dates.get(no) || `第 ${no} 天`).join('、')}）`} · 新增 {model.added} 个地点 · 移除 {model.removed} 个地点 · 跨天移动 {model.moved} 个地点 · {model.reordered} 天调整顺序 · {model.transport} 处交通变化</small>
        <div className="ta-review-walk__change" aria-live="polite" aria-atomic="true">
          <p>第 {index + 1} / {filtered.length} 处 · 已看 {filtered.filter(e => seen.has(e.id)).length} 处</p>
          <strong>{current.days.length === 1 ? `第 ${current.days[0]} 天 · ` : ''}{current.title}</strong>
          {current.before && <p>原来：{current.before}</p>}
          {current.after && <p>草稿：{current.after}</p>}
          {current.note && <p className="ta-review-walk__note">{current.note}</p>}
        </div>
        <div className="ta-review-walk__actions">
          {canInspect && <Button type="button" variant="outlined" size="small" ref={nav} onClick={() => {
            setInspecting(true);
            onInspect(selectedDay, current.id, targets);
          }}>{selectedDay !== null ? '查看这一天' : '查看位置'}</Button>}
          <Button type="button" variant="outlined" size="small" disabled={!index} onClick={() => setIndex(index - 1)}>上一处</Button>
          <Button type="button" variant="contained" size="small" aria-disabled={complete} onClick={() => {
            if (complete) return;
            setSeen(previous => new Set(previous).add(current.id));
            if (!last) setIndex(index + 1);
          }}>{complete ? '已看完' : last ? '标记最后一处已看' : '下一处'}</Button>
        </div>
      </div>
    </section>
  );
}
