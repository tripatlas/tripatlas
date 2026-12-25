/**
 * 改动清单：按天与分组展示「原值 → 新值」，并可跳到完整行程中的具体位置。
 * 数据来自服务端返回的结构化 diff，不在页面里再算一遍差异。
 */
import type { DiffLine, DiffTargets, TripDiff } from '@tripatlas/core/edit';
import { Icon } from './Icon.js';

/** 改动清单属性。 */
export interface DraftChangeListProps {
  diff: TripDiff;
  activeDay: number | null;
  /** 各分组收起状态（由宿主保存，切到逐日对比再回来不丢）。 */
  collapsed: Record<string, boolean>;
  /** 切换某个分组的收起状态（键为 `day-N` / `section-KEY`）。 */
  onToggleCollapsed: (id: string) => void;
  /** 上次从清单定位的条目键（`day:N:index|head` / `section:KEY:index|head`），回来时高亮。 */
  locatedKey?: string | null;
  /** 定位到某一天（天分组标题：进入逐日对比并定位该天）。 */
  onSelectDay: (dayNo: number, locatedKey: string) => void;
  /** 定位到具体位置（交通段、地点详情、预算项、住宿、提醒等）。 */
  onJump?: (targets: DiffTargets, locatedKey: string) => void;
}

/** 第一个可用的定位目标；优先改后，只有被移除的内容才落在改前。 */
function firstTargets(lines: readonly DiffLine[]): DiffTargets | null {
  for (const line of lines) {
    if (!line.targets) continue;
    if (line.targets.before || line.targets.after) return line.targets;
  }
  return null;
}

/** 一行变化。 */
function ChangeLine({
  line,
  jump,
  jumpTestId,
  located,
  onJump,
}: {
  line: DiffLine;
  jump: boolean;
  jumpTestId: string;
  located: boolean;
  onJump?: (targets: DiffTargets) => void;
}): JSX.Element {
  const value =
    line.kind === 'added' ? (
      <span className="ta-change-line__value">
        <span className="ta-change-line__mark ta-change-line__mark--added">新增</span>
        <span className="ta-change-line__after">{line.after || '（空）'}</span>
      </span>
    ) : line.kind === 'removed' ? (
      <span className="ta-change-line__value">
        <span className="ta-change-line__mark ta-change-line__mark--removed">删除</span>
        <span className="ta-change-line__before">{line.before || '（空）'}</span>
      </span>
    ) : (
      <span className="ta-change-line__value ta-change-line__value--pair">
        <span className="ta-change-line__before">{line.before || '（空）'}</span>
        <span className="ta-change-line__arrow" aria-hidden="true">
          →
        </span>
        <span className="ta-change-line__after">{line.after || '（空）'}</span>
      </span>
    );
  return (
    <li
      className={`ta-change-line ta-change-line--${line.kind}${located ? ' ta-change-line--located' : ''}`}
      data-testid="change-line"
      {...(located ? { 'data-located': 'true', 'aria-current': 'location' as const } : {})}
    >
      <span className="ta-change-line__label">{line.label}</span>
      {value}
      {jump && line.targets && onJump ? (
        <button
          type="button"
          className="ta-change-line__jump"
          data-testid={jumpTestId}
          aria-label={`在完整行程中定位：${line.label}`}
          onClick={() => onJump(line.targets!)}
        >
          <Icon name="map-pin" size={13} />
          <span>定位</span>
        </button>
      ) : null}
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

/** 「看行程」提示（分组标题右侧）。 */
function GoHint(): JSX.Element {
  return (
    <span className="ta-change-group__go">
      <span>看行程</span>
      <Icon name="chevron-right" size={14} />
    </span>
  );
}

/** 改动清单。 */
export function DraftChangeList({
  diff,
  activeDay,
  collapsed,
  onToggleCollapsed,
  locatedKey = null,
  onSelectDay,
  onJump,
}: DraftChangeListProps): JSX.Element | null {
  const changedDays = diff.days.filter((day) => day.changed);
  const total =
    changedDays.reduce((sum, day) => sum + day.lines.length, 0) +
    diff.sections.reduce((sum, section) => sum + section.lines.length, 0);

  if (!diff.has_changes) return null;

  return (
    <section className="ta-review-changes" data-testid="draft-change-list">
      <div className="ta-review-changes__head">
        <span className="ta-review-changes__count" data-testid="draft-change-total">
          {changedDays.length > 0 ? `改了 ${changedDays.length} 天 · ` : ''}
          共 {total} 处变化
        </span>
        {onJump ? <span className="ta-review-changes__hint">点「看行程 / 定位」直接跳到对应位置</span> : null}
      </div>

      {changedDays.map((day) => {
        const id = `day-${day.day_no}`;
        const isCollapsed = Boolean(collapsed[id]);
        const dayTotal = day.lines.length + (day.added ? 1 : 0) + (day.removed ? 1 : 0);
        const groupLocated = locatedKey?.startsWith(`day:${day.day_no}:`) ?? false;
        const groupClasses = ['ta-change-group'];
        if (activeDay === day.day_no) groupClasses.push('ta-change-group--active');
        if (groupLocated) groupClasses.push('ta-change-group--located');
        return (
          <section
            key={day.day_no}
            className={groupClasses.join(' ')}
            data-testid={`change-day-group-${day.day_no}`}
          >
            <div className="ta-change-group__bar">
              <button
                type="button"
                className="ta-change-group__head"
                data-testid={`change-day-${day.day_no}`}
                onClick={() => onSelectDay(day.day_no, `day:${day.day_no}:head`)}
              >
                <span className="ta-change-group__title">第 {day.day_no} 天</span>
                {day.date ? <span className="ta-change-group__date">{day.date}</span> : null}
                <span className="ta-change-group__badges">
                  {day.added ? <span className="ta-change-badge ta-change-badge--added">新增</span> : null}
                  {day.removed ? <span className="ta-change-badge ta-change-badge--removed">删除</span> : null}
                  <span className="ta-change-badge ta-change-badge--count">{dayTotal} 处</span>
                </span>
                <GoHint />
              </button>
              <ToggleButton
                expanded={!isCollapsed}
                label={isCollapsed ? `展开第 ${day.day_no} 天的改动` : `收起第 ${day.day_no} 天的改动`}
                testId={`change-toggle-day-${day.day_no}`}
                onClick={() => onToggleCollapsed(id)}
              />
            </div>
            {isCollapsed ? null : (
              <ul className="ta-change-lines">
                {day.lines.map((line, index) => {
                  const located = locatedKey === `day:${day.day_no}:${index}`;
                  return (
                    <ChangeLine
                      key={`${day.day_no}-${index}`}
                      line={line}
                      jump
                      jumpTestId={`change-jump-day-${day.day_no}-${index}`}
                      located={located}
                      onJump={
                        onJump
                          ? (targets) => onJump(targets, `day:${day.day_no}:${index}`)
                          : undefined
                      }
                    />
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}

      {diff.sections.map((section) => {
        const id = `section-${section.key}`;
        const isCollapsed = Boolean(collapsed[id]);
        const sectionTargets = onJump ? firstTargets(section.lines) : null;
        const sectionLocated = locatedKey?.startsWith(`section:${section.key}:`) ?? false;
        return (
          <section
            key={section.key}
            className={sectionLocated ? 'ta-change-group ta-change-group--located' : 'ta-change-group'}
            data-testid={`change-section-${section.key}`}
          >
            <div className="ta-change-group__bar">
              {sectionTargets && onJump ? (
                <button
                  type="button"
                  className="ta-change-group__head"
                  data-testid={`change-section-jump-${section.key}`}
                  onClick={() => onJump(sectionTargets, `section:${section.key}:head`)}
                >
                  <span className="ta-change-group__title">{section.label}</span>
                  <span className="ta-change-group__badges">
                    <span className="ta-change-badge ta-change-badge--count">{section.lines.length} 处</span>
                  </span>
                  <GoHint />
                </button>
              ) : (
                <div className="ta-change-group__head ta-change-group__head--static">
                  <span className="ta-change-group__title">{section.label}</span>
                  <span className="ta-change-group__badges">
                    <span className="ta-change-badge ta-change-badge--count">{section.lines.length} 处</span>
                  </span>
                </div>
              )}
              <ToggleButton
                expanded={!isCollapsed}
                label={isCollapsed ? `展开${section.label}的改动` : `收起${section.label}的改动`}
                testId={`change-toggle-section-${section.key}`}
                onClick={() => onToggleCollapsed(id)}
              />
            </div>
            {isCollapsed ? null : (
              <ul className="ta-change-lines">
                {section.lines.map((line, index) => {
                  const located = locatedKey === `section:${section.key}:${index}`;
                  return (
                    <ChangeLine
                      key={`${section.key}-${index}`}
                      line={line}
                      jump
                      jumpTestId={`change-jump-section-${section.key}-${index}`}
                      located={located}
                      onJump={
                        onJump
                          ? (targets) => onJump(targets, `section:${section.key}:${index}`)
                          : undefined
                      }
                    />
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
    </section>
  );
}

export default DraftChangeList;
