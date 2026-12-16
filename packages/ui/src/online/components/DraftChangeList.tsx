/**
 * 改动清单：按天与分组展示「原值 → 新值」。
 *
 * 数据来自服务端返回的结构化 diff（与基准版本或当前版本比较），不在页面里再算一遍差异。
 */
import type { TripDiff, DiffLine } from '@tripatlas/shared/edit';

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
        <span className="ta-change-line__value">{line.after || '（空）'}</span>
      </li>
    );
  }
  if (line.kind === 'removed') {
    return (
      <li className="ta-change-line ta-change-line--removed" data-testid="change-line">
        <span className="ta-change-line__label">{line.label}</span>
        <span className="ta-change-line__value">{line.before || '（空）'}</span>
      </li>
    );
  }
  return (
    <li className="ta-change-line" data-testid="change-line">
      <span className="ta-change-line__label">{line.label}</span>
      <span className="ta-change-line__value">
        <span className="ta-change-line__before">{line.before || '（空）'}</span>
        <span className="ta-change-line__arrow" aria-hidden="true"> → </span>
        <span className="ta-change-line__after">{line.after || '（空）'}</span>
      </span>
    </li>
  );
}

/** 改动清单。 */
export function DraftChangeList({ diff, activeDay, onSelectDay }: DraftChangeListProps): JSX.Element {
  const changedDays = diff.days.filter((day) => day.changed);
  const total =
    changedDays.reduce((sum, day) => sum + day.lines.length, 0) +
    diff.sections.reduce((sum, section) => sum + section.lines.length, 0);

  if (!diff.has_changes) {
    return (
      <aside className="ta-card ta-review-side" data-testid="draft-change-list">
        <div className="ta-review-side__head">
          <b>改了什么</b>
        </div>
        <p className="ta-muted ta-small">没有检测到与基准版本不同的内容。</p>
      </aside>
    );
  }

  return (
    <aside className="ta-card ta-review-side" data-testid="draft-change-list">
      <div className="ta-review-side__head">
        <b>改了什么</b>
        <span className="ta-muted ta-small" data-testid="draft-change-total">
          {diff.changed_day_nos.length > 0 ? `改了 ${diff.changed_day_nos.length} 天 · ` : ''}
          共 {total} 处变化
        </span>
      </div>

      {changedDays.map((day) => (
        <section
          key={day.day_no}
          className={activeDay === day.day_no ? 'ta-change-group ta-change-group--active' : 'ta-change-group'}
          data-testid={`change-day-group-${day.day_no}`}
        >
          <button
            type="button"
            className="ta-change-group__head"
            data-testid={`change-day-${day.day_no}`}
            onClick={() => onSelectDay(day.day_no)}
          >
            <span>第 {day.day_no} 天</span>
            {day.date ? <span className="ta-muted ta-small">{day.date}</span> : null}
            {day.added ? <span className="ta-chip ta-chip--on">新增</span> : null}
            {day.removed ? <span className="ta-chip">删除</span> : null}
          </button>
          <ul className="ta-change-lines">
            {day.lines.map((line, index) => (
              <ChangeLine key={`${day.day_no}-${index}`} line={line} />
            ))}
          </ul>
        </section>
      ))}

      {diff.sections.map((section) => (
        <section key={section.key} className="ta-change-group" data-testid={`change-section-${section.key}`}>
          <div className="ta-change-group__head ta-change-group__head--static">
            <span>{section.label}</span>
          </div>
          <ul className="ta-change-lines">
            {section.lines.map((line, index) => (
              <ChangeLine key={`${section.key}-${index}`} line={line} />
            ))}
          </ul>
        </section>
      ))}
    </aside>
  );
}

export default DraftChangeList;
