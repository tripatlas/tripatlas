/**
 * 导入前确认面板（只处理会阻止导入的问题）。
 * ---------------------------------------------------------------
 * - 每条问题给出一组「单选项卡片」，默认预选推荐做法；
 * - 选完后由页面实时重算，已处理的问题标为「已处理」；
 * - 允许“原样保留”的问题（如孤儿口碑）选择后标为「已保留」，不算未处理；
 * - 没有可执行修法的硬性阻断项标为「需改原文」，不再显示无效选项；
 * - 文案不出现错误码与内部术语；不影响使用的提示只给一行汇总。
 */

import { issueKey, type AutoFixActionId, type ImportIssue } from '@tripatlas/core/parser';
import {
  actionableOptions,
  friendlyIssueMessage,
  friendlyOptionLabel,
  friendlyOptionNote,
  sanitizeImportCopy,
  uniqueBlockingIssues,
} from '../lib/importIssueCopy.js';

export { issueKey };

/** 筛出需要用户确认的问题（阻塞项）。 */
export function selectPrecheckIssues(issues: readonly ImportIssue[]): ImportIssue[] {
  return issues.filter((issue) => issue.severity === 'blocking');
}

/** 导入预检面板属性。 */
export interface ImportPrecheckPanelProps {
  /** 修复前的全部问题（含提示项）。 */
  issues: readonly ImportIssue[];
  /** 用户对每条问题的选择（键为 `issueKey`）。 */
  decisions: Record<string, AutoFixActionId>;
  /** 选择变更回调。 */
  onDecide: (issue: ImportIssue, actionId: AutoFixActionId) => void;
  /** 修复并重新校验后仍存在的问题；用于标出哪些已处理 / 已保留 / 需改原文。 */
  remainingIssues?: readonly ImportIssue[];
  /** 兼容旧调用，已不再渲染底部按钮。 */
  onCancel?: () => void;
  onConfirm?: () => void;
  busy?: boolean;
}

type CardState = 'resolved' | 'kept' | 'unresolved' | 'hard';

interface PrecheckCard {
  issue: ImportIssue;
  state: CardState;
  fromOriginal: boolean;
}

/** 导入前确认面板。 */
export function ImportPrecheckPanel({
  issues,
  decisions,
  onDecide,
  remainingIssues,
}: ImportPrecheckPanelProps): JSX.Element | null {
  const blockingIssues = uniqueBlockingIssues(issues);
  const silentCount = issues.filter((issue) => issue.severity !== 'blocking').length;
  const remainingBlocking = uniqueBlockingIssues(remainingIssues ?? []);

  if (blockingIssues.length === 0 && remainingBlocking.length === 0) return null;

  const remainingByKey = new Map(remainingBlocking.map((issue) => [issueKey(issue), issue]));
  const originalByKey = new Map(blockingIssues.map((issue) => [issueKey(issue), issue]));
  const cards: PrecheckCard[] = [];

  for (const issue of blockingIssues) {
    const key = issueKey(issue);
    const remaining = remainingByKey.get(key);
    const options = actionableOptions(issue);
    const selected = decisions[key];
    const resolved = remainingIssues !== undefined && !remaining;
    const kept =
      !resolved &&
      Boolean(remaining) &&
      selected === 'keep_as_is' &&
      options.some((option) => option.actionId === 'keep_as_is');
    const hard = !resolved && !kept && remainingIssues !== undefined && options.length === 0;
    const state: CardState = resolved ? 'resolved' : kept ? 'kept' : hard ? 'hard' : 'unresolved';
    cards.push({ issue, state, fromOriginal: true });
  }

  // 修复后新冒出来的阻塞项（原问题列表里没有）：在此无法再应用修复动作，按硬性阻断处理。
  for (const remaining of remainingBlocking) {
    const key = issueKey(remaining);
    if (originalByKey.has(key)) continue;
    cards.push({ issue: remaining, state: 'hard', fromOriginal: false });
  }

  const pendingCards = cards.filter((card) => card.state === 'unresolved' || card.state === 'hard');
  const hardCount = cards.filter((card) => card.state === 'hard').length;
  const actionableCount = cards.filter((card) => card.state === 'unresolved').length;
  const keptCount = cards.filter((card) => card.state === 'kept').length;

  const countText =
    pendingCards.length === 0
      ? '已全部处理'
      : hardCount > 0 && actionableCount === 0
        ? `${hardCount} 处需改原文`
        : `${pendingCards.length} 处需确认`;

  return (
    <section className="ta-import-precheck" data-testid="import-precheck-panel">
      <div className="ta-import-precheck__head">
        <b>导入前确认</b>
        <span
          className={pendingCards.length > 0 ? 'ta-chip ta-chip--warn' : 'ta-chip ta-chip--on'}
          data-testid="precheck-count"
        >
          {countText}
        </span>
        {keptCount > 0 ? (
          <span className="ta-small ta-muted" data-testid="precheck-kept-note">
            已选择原样保留 {keptCount} 项
          </span>
        ) : null}
        {silentCount > 0 ? (
          <span className="ta-small ta-muted" data-testid="precheck-silent-note">
            另有 {silentCount} 条内容提示，不影响导入
          </span>
        ) : null}
      </div>

      <ul className="ta-import-precheck__list">
        {cards.map(({ issue, state, fromOriginal }, index) => {
          const key = issueKey(issue);
          const options = fromOriginal ? actionableOptions(issue) : [];
          const selected = decisions[key];
          const ok = state === 'resolved' || state === 'kept';

          const statusLabel =
            state === 'resolved'
              ? '已处理'
              : state === 'kept'
                ? '已保留'
                : state === 'hard'
                  ? '需改原文'
                  : '待确认';

          return (
            <li
              key={`${key}#${index}`}
              data-testid="precheck-item"
              data-resolved={ok ? 'true' : 'false'}
              data-kept={state === 'kept' ? 'true' : undefined}
              data-state={state}
              className={ok ? 'ta-fix-card ta-fix-card--resolved' : 'ta-fix-card'}
            >
              <div className="ta-fix-card__head">
                <div className="ta-fix-card__title">{friendlyIssueMessage(issue)}</div>
                <span
                  className={ok ? 'ta-chip ta-chip--on' : 'ta-chip ta-chip--warn'}
                  data-testid="precheck-status"
                >
                  {statusLabel}
                </span>
              </div>
              <div className="ta-fix-card__where ta-small ta-muted">
                位置：{sanitizeImportCopy(issue.location.label)}
              </div>

              {state === 'kept' ? (
                <p className="ta-small ta-muted" style={{ margin: '8px 0 0' }} data-testid="precheck-kept-note-item">
                  已选择原样保留：这条内容会随行程一起保留，确认导入时会再次列出。想改成其他处理方式可以在下面改回。
                </p>
              ) : null}

              {options.length > 0 && state !== 'hard' ? (
                <div className="ta-fix-options" role="radiogroup" aria-label={friendlyIssueMessage(issue)}>
                  {options.map((option) => {
                    const active = selected === option.actionId;
                    return (
                      <label
                        key={option.actionId}
                        className={active ? 'ta-fix-option ta-fix-option--on' : 'ta-fix-option'}
                      >
                        <input
                          type="radio"
                          name={`fix-${key}`}
                          checked={active}
                          onChange={() => onDecide(issue, option.actionId)}
                          data-testid={`precheck-action-${option.actionId}`}
                        />
                        <span className="ta-fix-option__body">
                          <span className="ta-fix-option__label">
                            {friendlyOptionLabel(issue, option.actionId)}
                            {option.recommended && option.fixable ? (
                              <span className="ta-chip ta-chip--on ta-fix-option__tag">推荐</span>
                            ) : null}
                          </span>
                          <span className="ta-small ta-muted">
                            {friendlyOptionNote(issue, option.actionId) ??
                              (option.actionId === 'keep_as_is'
                                ? '会按原样保留这条内容，确认导入时会明确列出。'
                                : '按这个方式处理后即可导入。')}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : state === 'hard' || options.length === 0 ? (
                <p className="ta-small ta-muted" style={{ margin: '8px 0 0' }} data-testid="precheck-hard-note">
                  这项没法在导入时自动处理，请修改原文后重新导入。
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default ImportPrecheckPanel;
