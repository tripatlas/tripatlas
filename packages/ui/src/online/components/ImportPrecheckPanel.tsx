/**
 * 导入预检面板（**只显示 L2 级问题**）。
 * ---------------------------------------------------------------
 * 【红线 · L1 静默项不得刷屏】
 * 导入结果码的级别决定「要不要问用户」：「`info / L1` 的码**一律静默**，不进入预检面板；
 * 只有 `L2` 级别的码进面板」。
 *
 * 参考数据实测基线：
 * 27 处内容缺失中**只有 2 条**（`XREF_ORPHAN_RATING` 孤儿口碑）进入面板，
 * 其余 25 处（无补充信息 9 + 无口碑 10 + 无公交明细 8）**一律静默占位**。
 *
 * 本组件在**渲染层**再次过滤 `severity === 'blocking'`，
 * 即使上游误传了 L1 也不会刷屏（双保险）。
 */

import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import type { AutoFixActionId, ImportIssue } from '@tripatlas/shared/parser';

/**
 * 筛出需要用户确认的问题（**仅 L2 = blocking**）。
 *
 * @param issues 全部问题
 * @returns L2 问题列表
 */
export function selectPrecheckIssues(issues: readonly ImportIssue[]): ImportIssue[] {
  return issues.filter((issue) => issue.severity === 'blocking');
}

/**
 * 生成问题的唯一键（同一码可能出现在不同位置）。
 *
 * @param issue 问题
 * @returns 唯一键
 */
export function issueKey(issue: ImportIssue): string {
  return `${issue.code}@${issue.location.path}`;
}

/** 导入预检面板属性。 */
export interface ImportPrecheckPanelProps {
  /** 全部问题（含 L1）。 */
  issues: readonly ImportIssue[];
  /** 用户对每条问题的选择（键为 `issueKey`）。 */
  decisions: Record<string, AutoFixActionId>;
  /** 选择变更回调。 */
  onDecide: (issue: ImportIssue, actionId: AutoFixActionId) => void;
  /** 取消导入。 */
  onCancel: () => void;
  /** 确认导入。 */
  onConfirm: () => void;
  /** 提交中。 */
  busy?: boolean;
}

/** 导入预检面板。 */
export function ImportPrecheckPanel({
  issues,
  decisions,
  onDecide,
  onCancel,
  onConfirm,
  busy = false,
}: ImportPrecheckPanelProps): JSX.Element | null {
  const l2Issues = selectPrecheckIssues(issues);
  const silentCount = issues.length - l2Issues.length;

  if (l2Issues.length === 0) return null;

  return (
    <section
      data-testid="import-precheck-panel"
      style={{
        marginTop: 16,
        border: '1px solid var(--warn-ink)',
        background: 'var(--warn)',
        borderRadius: 'var(--radius)',
        padding: 14,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 10,
          flexWrap: 'wrap',
        }}
      >
        <b style={{ color: 'var(--warn-ink)' }}>导入预检</b>
        <Chip
          size="small"
          label={`${l2Issues.length} 处需确认`}
          color="warning"
          variant="outlined"
          data-testid="precheck-count"
        />
        {silentCount > 0 ? (
          <span className="ta-small" style={{ color: 'var(--warn-ink)' }} data-testid="precheck-silent-note">
            另有 {silentCount} 处内容缺失已用占位填充（不逐条列出）
          </span>
        ) : null}
      </div>

      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 10 }}>
        {l2Issues.map((issue, index) => {
          const key = issueKey(issue);
          const selected = decisions[key];
          const options: Array<{ actionId: AutoFixActionId; label: string }> = [
            ...(issue.autoFix
              ? [{ actionId: issue.autoFix.actionId, label: issue.autoFix.label }]
              : []),
            ...(issue.alternatives ?? []),
          ];
          return (
            <li
              key={`${key}#${index}`}
              data-testid="precheck-item"
              style={{
                background: 'var(--card)',
                border: '1px solid var(--line)',
                borderRadius: 'var(--radius-sm)',
                padding: 10,
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13 }}>{issue.message}</div>
              <div className="ta-small ta-muted" style={{ marginTop: 2 }}>
                定位：{issue.location.label}
                {issue.code ? ` · ${issue.code}` : ''}
              </div>
              <div className="ta-small" style={{ marginTop: 4 }}>
                影响：{issue.impact}
              </div>
              {issue.autoFix?.note ? (
                <div className="ta-small ta-muted" style={{ marginTop: 2 }}>
                  {issue.autoFix.note}
                </div>
              ) : null}
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                {options.map((option) => (
                  <Button
                    key={option.actionId}
                    size="small"
                    variant={selected === option.actionId ? 'contained' : 'outlined'}
                    onClick={() => onDecide(issue, option.actionId)}
                    data-testid={`precheck-action-${option.actionId}`}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>

      <div style={{ display: 'flex', gap: 8, marginTop: 12, justifyContent: 'flex-end' }}>
        <Button variant="outlined" onClick={onCancel} data-testid="precheck-cancel">
          取消
        </Button>
        <Button
          variant="contained"
          onClick={onConfirm}
          disabled={busy}
          data-testid="precheck-confirm"
        >
          仍要导入
        </Button>
      </div>
    </section>
  );
}

export default ImportPrecheckPanel;
