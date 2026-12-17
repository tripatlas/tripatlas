/**
 * 改动清单：按天与分组展示「原值 → 新值」。
 * 数据来自服务端返回的结构化 diff，不在页面里再算一遍差异。
 */
import { useState } from 'react';
import type { TripDiff, DiffLine } from '@tripatlas/core/edit';
import { Icon } from './Icon.js';

/** 改动清单属性。 */
export interface DraftChangeListProps {
  diff: TripDiff;
  activeDay: number | null;
  onSelectDay: (dayNo: number) => void;
}

/** 一行变化。 */
function ChangeLine({ line }: { line: DiffLine }): JSX.Element {
  if (line.kind === 'added') {
    return (
      <li className="ta-change-line ta-change-line--added" data-testid="change-line">
        <span className="ta-change-line__label">{line.label}</span>
        <span className="ta-change-line__value">
          <span className="ta-change-line__mark ta-change-line__mark--added">新增</span>
          <span className="ta-change-line__after">{line.after || '（空）'}</span>
        </span>
      </li>
    );
  }
  if (line.kind === 'removed') {
    return (
      <li className="ta-change-line ta-change-line--removed" data-testid="change-line">
        <span className="ta-change-line__label">{line.label}</span>
        <span className="ta-change-line__value">
          <span className="ta-change-line__mark ta-change-line__mark--removed">删除</span>
          <span className="ta-change-line__before">{line.before || '（空）'}</span>
        </span>
      </li>
    );
  }
  return (
    <li className="ta-change-line ta-change-line--modified" data-testid="change-line">
      <span className="ta-change-line__label">{line.label}</span>
      <span className="ta-change-line__value ta-change-line__value--pair">
        <span className="ta-change-line__before">{line.before || '（空）'}</span>
        <span className="ta-change-line__arrow" aria-hidden="true">
          →
        </span>
        <span className="ta-change-line__after">{line.after || '（空）'}</span>
      </span>
    </li>
  );
}

/** 分组右侧的展开 / 收起箭头按钮。 */
function ToggleButton({
  expanded,
  label,
  testId,
  onClick,
}: {
  expanded: boolean;
  label: string;
  testId: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      className="ta-change-group__toggle"
      aria-expanded={expanded}
      aria-label={label}
      data-testid={testId}
      onClick={onClick}
    >
      <Icon name="chevron-right" size={18} className="ta-change-group__chevron" />
    </button>
  );
}

/** 改动清单。 */
export function DraftChangeList({ diff, activeDay, onSelectDay }: DraftChangeListProps): JSX.Element | null {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const changedDays = diff.days.filter((day) => day.changed);
  const total =
    changedDays.reduce((sum, day) => sum + day.lines.length, 0) +
    diff.sections.reduce((sum, section) => sum + section.lines.length, 0);

  const toggle = (id: string): void => setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));

  if (!diff.has_changes) return null;

  return (
    <section className="ta-review-changes" data-testid="draft-change-list">
      <div className="ta-review-changes__head">
        <span className="ta-review-changes__count" data-testid="draft-change-total">
          {changedDays.length > 0 ? `改了 ${changedDays.length} 天 · ` : ''}
          共 {total} 处变化
        </span>
      </div>

      {changedDays.map((day) => {
        const id = `day-${day.day_no}`;
        const isCollapsed = Boolean(collapsed[id]);
        const dayTotal =
          day.lines.length +
          (day.added ? 1 : 0) +
          (day.removed ? 1 : 0);
        return (
          <section
            key={day.day_no}
            className={activeDay === day.day_no ? 'ta-change-group ta-change-group--active' : 'ta-change-group'}
            data-testid={`change-day-group-${day.day_no}`}
          >
            <div className="ta-change-group__bar">
              <button
                type="button"
                className="ta-change-group__head"
                data-testid={`change-day-${day.day_no}`}
                onClick={() => onSelectDay(day.day_no)}
              >
                <span className="ta-change-group__title">第 {day.day_no} 天</span>
                {day.date ? <span className="ta-change-group__date">{day.date}</span> : null}
                <span className="ta-change-group__badges">
                  {day.added ? <span className="ta-change-badge ta-change-badge--added">新增</span> : null}
                  {day.removed ? <span className="ta-change-badge ta-change-badge--removed">删除</span> : null}
                  <span className="ta-change-badge ta-change-badge--count">{dayTotal} 处</span>
                </span>
                <span className="ta-change-group__go">
                  <span>看行程</span>
                  <Icon name="chevron-right" size={14} />
                </span>
              </button>
              <ToggleButton
                expanded={!isCollapsed}
                label={isCollapsed ? `展开第 ${day.day_no} 天的改动` : `收起第 ${day.day_no} 天的改动`}
                testId={`change-toggle-day-${day.day_no}`}
                onClick={() => toggle(id)}
              />
            </div>
            {isCollapsed ? null : (
              <ul className="ta-change-lines">
                {day.lines.map((line, index) => (
                  <ChangeLine key={`${day.day_no}-${index}`} line={line} />
                ))}
              </ul>
            )}
          </section>
        );
      })}

      {diff.sections.map((section) => {
        const id = `section-${section.key}`;
        const isCollapsed = Boolean(collapsed[id]);
        return (
          <section
            key={section.key}
            className="ta-change-group"
            data-testid={`change-section-${section.key}`}
          >
            <div className="ta-change-group__bar">
              <div className="ta-change-group__head ta-change-group__head--static">
                <span className="ta-change-group__title">{section.label}</span>
                <span className="ta-change-group__badges">
                  <span className="ta-change-badge ta-change-badge--count">{section.lines.length} 处</span>
                </span>
              </div>
              <ToggleButton
                expanded={!isCollapsed}
                label={isCollapsed ? `展开${section.label}的改动` : `收起${section.label}的改动`}
                testId={`change-toggle-section-${section.key}`}
                onClick={() => toggle(id)}
              />
            </div>
            {isCollapsed ? null : (
              <ul className="ta-change-lines">
                {section.lines.map((line, index) => (
                  <ChangeLine key={`${section.key}-${index}`} line={line} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </section>
  );
}

export default DraftChangeList;
