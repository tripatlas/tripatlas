/**
 * 时间轴（按天 / 按阶段）。
 * ---------------------------------------------------------------
 * 形态：`时间轴 [按天|按阶段] ▮▮▮▮▮▮▮▮▮ D1..D9 ● 今天·D3`
 *
 * 【筛选只有一份状态机】点击某一天 → 调用 `onSelectDay` →
 * 由 `useTripShell` 转发给**渲染器自己的 chip**（`applyRendererFilter`），
 * 因此时间轴、行程列表、地图三者的筛选状态天然一致。
 */

import type { ItineraryDay, Phase } from '@tripatlas/core/types';

/** 时间轴属性。 */
export interface TimelineProps {
  /** 行程日。 */
  days: ItineraryDay[];
  /** 阶段（按阶段视图时使用）。 */
  phases: Phase[];
  /** 当前视图模式。 */
  mode: 'day' | 'phase';
  /** 切换视图模式。 */
  onModeChange: (mode: 'day' | 'phase') => void;
  /** 当前选中的天（null = 全部）。 */
  selectedDay: number | null;
  /** 选中某天（null = 全部）。 */
  onSelectDay: (dayNo: number | null) => void;
  /** 「今天」对应的行程日（无则 null）。 */
  todayDayNo?: number | null;
}

/** 时间轴。 */
export function Timeline({
  days,
  phases,
  mode,
  onModeChange,
  selectedDay,
  onSelectDay,
  todayDayNo = null,
}: TimelineProps): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        padding: '9px 0',
      }}
      data-testid="timeline"
    >
      <div role="group" aria-label="时间轴视图模式" style={{ display: 'flex', gap: 4 }}>
        <button
          type="button" className="ta-timeline__chip"
          onClick={() => onModeChange('day')}
          aria-pressed={mode === 'day'}
          style={chipStyle(mode === 'day')}
          data-testid="timeline-mode-day"
        >
          按天
        </button>
        <button
          type="button" className="ta-timeline__chip"
          onClick={() => onModeChange('phase')}
          aria-pressed={mode === 'phase'}
          style={chipStyle(mode === 'phase')}
          data-testid="timeline-mode-phase"
        >
          按阶段
        </button>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 4,
          flexWrap: 'wrap',
          alignItems: 'center',
          flex: 1,
          minWidth: 0,
        }}
      >
        {mode === 'day' ? (
          <>
            <button
              type="button" className="ta-timeline__chip"
              onClick={() => onSelectDay(null)}
              style={chipStyle(selectedDay === null)}
              data-testid="timeline-day-all"
            >
              全部
            </button>
            {days.map((day) => {
              const active = selectedDay === day.day_no;
              const isToday = todayDayNo === day.day_no;
              return (
                <button
                  key={day.day_no}
                  type="button" className="ta-timeline__chip"
                  onClick={() => onSelectDay(active ? null : day.day_no)}
                  style={chipStyle(active)}
                  aria-pressed={active}
                  title={day.title}
                  data-testid={`timeline-day-${day.day_no}`}
                >
                  D{day.day_no}
                  {isToday ? <span style={{ marginLeft: 3, color: 'var(--accent)' }}>●</span> : null}
                </button>
              );
            })}
          </>
        ) : (
          <>
            <button
              type="button" className="ta-timeline__chip"
              onClick={() => onSelectDay(null)}
              style={chipStyle(selectedDay === null)}
              data-testid="timeline-phase-all"
            >
              全部阶段
            </button>
            {phases.map((phase) => {
              const active =
                selectedDay !== null &&
                selectedDay >= phase.start_day_no &&
                selectedDay <= phase.end_day_no;
              return (
                <button
                  key={phase.id}
                  type="button" className="ta-timeline__chip"
                  onClick={() => onSelectDay(active ? null : phase.start_day_no)}
                  style={chipStyle(active)}
                  aria-pressed={active}
                  title={`${phase.name}（D${phase.start_day_no}–D${phase.end_day_no}）`}
                  data-testid={`timeline-phase-${phase.id}`}
                >
                  {phase.name}
                </button>
              );
            })}
          </>
        )}
      </div>

      {todayDayNo !== null ? (
        <span className="ta-muted ta-small" data-testid="timeline-today">
          今天 · D{todayDayNo}
        </span>
      ) : null}
    </div>
  );
}

/** chip 样式。 */
function chipStyle(active: boolean): React.CSSProperties {
  return {
    border: `1px solid ${active ? 'var(--accent)' : 'var(--line-strong)'}`,
    background: active ? 'var(--accent)' : 'var(--card)',
    color: active ? 'var(--card)' : 'var(--body-ink)',
    borderRadius: 999,
    padding: '4px 11px',
    fontSize: 12.5,
    fontWeight: active ? 600 : 500,
    lineHeight: 1.45,
    cursor: 'pointer',
    fontFamily: 'inherit',
    transition: 'background .16s ease, border-color .16s ease, color .16s ease',
  };
}

export default Timeline;
