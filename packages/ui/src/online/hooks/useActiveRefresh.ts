/**
 * 保活面板的「激活时刷新」。
 * ---------------------------------------------------------------
 * 工作区分区首次访问挂载后会隐藏保活（保留筛选、滚动、编辑会话等视图状态），
 * 但服务端数据不能跟着停在旧快照上：首次挂载由各面板自己的加载逻辑负责，
 * 之后每次从隐藏切回可见时调用 refresh 重新校验（stale-while-revalidate 的 revalidate 部分）。
 */

import { useEffect, useRef } from 'react';

/**
 * @param active 面板当前是否可见
 * @param refresh 从隐藏切回可见时要执行的刷新
 */
export function useActiveRefresh(active: boolean, refresh: () => void): void {
  const wasInactiveRef = useRef(!active);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!active) {
      wasInactiveRef.current = true;
      return;
    }
    if (wasInactiveRef.current) {
      wasInactiveRef.current = false;
      refreshRef.current();
    }
  }, [active]);
}

export default useActiveRefresh;
