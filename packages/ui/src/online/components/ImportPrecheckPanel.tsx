/**
 * 导入前确认面板（只处理会阻止导入的问题）。
 * ---------------------------------------------------------------
 * - 每条问题给出一组「单选项卡片」，默认预选推荐做法；
 * - 选完后由页面实时重算，已处理的问题标为「已处理」；
 * - 文案不出现错误码与内部术语；不影响使用的提示只给一行汇总，不逐条刷屏。
 */

import { issueKey, type AutoFixActionId, type ImportIssue } from '@tripatlas/core/parser';
import {
  friendlyIssueMessage,
  friendlyOptionLabel,
  friendlyOptionNote,
  issueOptions,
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
  /** 修复并重新校验后仍存在的问题；用于标出哪些已处理。 */
  remainingIssues?: readonly ImportIssue[];
  /** 兼容旧调用，已不再渲染底部按钮。 */
  onCancel?: () => void;
  onConfirm?: () => void;
  busy?: boolean;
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

  if (blockingIssues.length === 0) return null;

  const remainingKeys = new Set((remainingIssues ?? []).map((issue) => issueKey(issue)));
  const isResolved = (issue: ImportIssue): boolean =>
    remainingIssues !== undefined && !remainingKeys.has(issueKey(issue));
  const unresolvedCount = blockingIssues.filter((issue) => !isResolved(issue)).length;

  return (
    <section className="ta-import-precheck" data-testid="import-precheck-panel">
      <div className="ta-import-precheck__head">
        <b>导入前确认</b>
        <span
          className={unresolvedCount > 0 ? 'ta-chip ta-chip--warn' : 'ta-chip ta-chip--on'}
          data-testid="precheck-count"
        >
          {unresolvedCount > 0 ? `${unresolvedCount} 处需确认` : '已全部处理'}
        </span>
        {silentCount > 0 ? (
          <span className="ta-small ta-muted" data-testid="precheck-silent-note">
            另有 {silentCount} 条内容提示，不影响导入
          </span>
        ) : null}
      </div>

      <ul className="ta-import-precheck__list">
        {blockingIssues.map((issue, index) => {
          const key = issueKey(issue);
          const options = issueOptions(issue);
          const selected = decisions[key];
          const resolved = isResolved(issue);

          return (
            <li
              key={`${key}#${index}`}
              data-testid="precheck-item"
              data-resolved={resolved ? 'true' : 'false'}
              className={resolved ? 'ta-fix-card ta-fix-card--resolved' : 'ta-fix-card'}
            >
              <div className="ta-fix-card__head">
                <div className="ta-fix-card__title">{friendlyIssueMessage(issue)}</div>
                <span
                  className={resolved ? 'ta-chip ta-chip--on' : 'ta-chip ta-chip--warn'}
                  data-testid="precheck-status"
                >
                  {resolved ? '已处理' : '待确认'}
                </span>
              </div>
              <div className="ta-fix-card__where ta-small ta-muted">
                位置：{sanitizeImportCopy(issue.location.label)}
              </div>

              {options.length > 0 ? (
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
                              (option.fixable ? '按这个方式处理后即可导入。' : '保留原样，稍后可在草稿里确认。')}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <p className="ta-small ta-muted" style={{ margin: '8px 0 0' }}>
                  这项暂时没法自动处理，可以先保存草稿，稍后再确认。
                </p>
              )}

            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default ImportPrecheckPanel;
