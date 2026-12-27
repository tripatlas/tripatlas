/**
 * 二级页面页头：左侧统一为纯箭头返回按钮，后接标题与可选副标题，右侧可放操作区。
 * 所有带返回的页面共用同一布局与间距，避免各页自行摆放「返回」文字按钮。
 */
import type { ReactNode } from 'react';
import IconButton from '@mui/material/IconButton';
import { Link } from 'react-router-dom';
import { Icon } from './Icon.js';

export interface PageHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** 返回目标路径（使用路由链接）。 */
  backTo?: string;
  /** 返回动作（自定义回退逻辑，与 backTo 二选一）。 */
  onBack?: () => void;
  /** 返回按钮 testid（供测试定位）。 */
  backTestId?: string;
  /** 返回按钮可见/可访问文案（默认「返回」）。 */
  backLabel?: string;
  /** 返回按钮 aria-label（缺省同 backLabel）。 */
  backAriaLabel?: string;
  /** 右侧操作区。 */
  actions?: ReactNode;
  /** 手机端铺满视口宽度、贴齐全局顶栏（用于 AppShell 内容区内的二级页）。 */
  fullBleed?: boolean;
}

export function PageHeader({
  title,
  subtitle,
  backTo,
  onBack,
  backTestId,
  backLabel = '返回',
  backAriaLabel,
  actions,
  fullBleed = false,
}: PageHeaderProps): JSX.Element {
  const backAria = backAriaLabel ?? backLabel;
  return (
    <header className={fullBleed ? 'ta-page-header ta-page-header--bleed' : 'ta-page-header'}>
      {typeof onBack === 'function' ? (
        <IconButton
          className="ta-back-button"
          aria-label={backAria}
          title={backLabel}
          data-testid={backTestId}
          onClick={onBack}
        >
          <Icon name="arrow-left" size={20} />
        </IconButton>
      ) : backTo ? (
        <IconButton
          className="ta-back-button"
          aria-label={backAria}
          title={backLabel}
          data-testid={backTestId}
          component={Link}
          to={backTo}
        >
          <Icon name="arrow-left" size={20} />
        </IconButton>
      ) : null}
      <div className="ta-page-header__titles">
        <h1 className="ta-page-header__title">{title}</h1>
        {subtitle ? <p className="ta-page-header__subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="ta-page-header__actions">{actions}</div> : null}
    </header>
  );
}
