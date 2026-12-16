/**
 * 空状态组件。
 * ---------------------------------------------------------------
 * **每个空态都有主行动**。
 * 空态不是「没有内容」，而是「告诉用户下一步做什么」。
 */

import type { ReactNode } from 'react';
import Button from '@mui/material/Button';

/** 空状态属性。 */
export interface EmptyStateProps {
  /** 标题。 */
  title: string;
  /** 说明文案。 */
  description?: string;
  /** 主行动文案（**空态必须有主行动**）。 */
  actionLabel?: string;
  /** 主行动回调。 */
  onAction?: () => void;
  /** 次要行动文案。 */
  secondaryLabel?: string;
  /** 次要行动回调。 */
  onSecondary?: () => void;
  /** 图标 / 装饰。 */
  icon?: ReactNode;
  /** 紧凑模式。 */
  compact?: boolean;
}

/** 空状态。 */
export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
  icon,
  compact = false,
}: EmptyStateProps): JSX.Element {
  return (
    <div
      data-testid="empty-state"
      style={{
        padding: compact ? '28px 20px' : '56px 24px',
        textAlign: 'center',
        background: 'var(--card)',
        border: '1px dashed var(--line-strong)',
        borderRadius: 'var(--radius-lg)',
      }}
    >
      {icon ? (
        <div
          aria-hidden="true"
          style={{
            width: compact ? 48 : 64,
            height: compact ? 48 : 64,
            margin: '0 auto 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 999,
            background: 'var(--soft)',
            color: 'var(--accent)',
          }}
        >
          {icon}
        </div>
      ) : null}
      <div
        style={{
          fontWeight: 700,
          fontSize: compact ? 15 : 18,
          letterSpacing: '-0.01em',
          color: 'var(--ink)',
          marginBottom: description ? 6 : 18,
        }}
      >
        {title}
      </div>
      {description ? (
        <div
          className="ta-muted"
          style={{
            marginBottom: 20,
            maxWidth: 460,
            margin: '0 auto 20px',
            fontSize: 13.5,
            lineHeight: 1.7,
          }}
        >
          {description}
        </div>
      ) : null}
      {actionLabel || secondaryLabel ? (
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
          {actionLabel ? (
            <Button variant="contained" onClick={onAction} data-testid="empty-state-action">
              {actionLabel}
            </Button>
          ) : null}
          {secondaryLabel ? (
            <Button variant="outlined" onClick={onSecondary} data-testid="empty-state-secondary">
              {secondaryLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default EmptyState;
