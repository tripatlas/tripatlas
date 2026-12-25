/**
 * 跨域任务目标页（模板 / 账号 / 设置）顶部的返回来源任务条。
 * ---------------------------------------------------------------
 * - 只在当前路由携带合法 returnTo 任务来源时显示；
 * - 位于页面主滚动容器顶部 sticky，高度/触控 ≥44px；
 * - 点击走统一历史规则：来源条目仍在内存栈中则一次回退到该条目，否则 replace 到来源。
 */
import { useLocation, useNavigate } from 'react-router-dom';
import { Icon } from './Icon.js';
import {
  returnIntentFromState,
  returnSourceLabel,
  returnToSourceEntry,
  sanitizeReturnTo,
} from '../lib/navigation.js';

export function TaskReturnBar(): JSX.Element | null {
  const location = useLocation();
  const navigate = useNavigate();
  const state =
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown })
      : null;
  const returnTo = sanitizeReturnTo(state?.returnTo);
  if (!returnTo) return null;
  const label = `返回${returnSourceLabel(returnTo)}`;
  return (
    <div className="ta-task-return-bar" data-testid="task-return-bar">
      <button
        type="button"
        className="ta-task-return-bar__button"
        onClick={() =>
          returnToSourceEntry(navigate, location, {
            fallback: returnTo,
            intent: returnIntentFromState(location.state),
          })
        }
        data-testid="task-return-button"
      >
        <Icon name="arrow-left" size={18} />
        <span>{label}</span>
      </button>
    </div>
  );
}

export default TaskReturnBar;
