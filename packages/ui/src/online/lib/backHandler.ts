/**
 * 集中式返回控制器：共享 UI 与宿主（Web/Android）共用同一套层级顺序与单飞逻辑。
 * ---------------------------------------------------------------
 * 固定顺序：① 软键盘 → ② BackHandlerPort 模态层 LIFO → ③ 地图浮层历史 →
 * ④ 路由 resolver（专注子页/任务页/工作区）→ ⑤ 历史回退 → ⑥ 退出应用。
 * 地图本身不注册模态层，仍走 OverlayHistoryPort；模态层仅由 BackDialog/BackMenu 等包装注册。
 */
import type {
  BackHandlerPort,
  BackRouteResolver,
  OverlayHistoryPort,
} from '@tripatlas/core/contracts/host';

export interface BackHandlerControllerOptions {
  getHistoryIdx: () => number;
  go: (delta: number) => void;
  overlayHistory?: OverlayHistoryPort;
  exitApp?: () => void;
  isKeyboardOpen?: () => boolean;
  closeKeyboard?: () => void;
  /** 等待地图/路由历史回退后的 popstate 稳定窗口（毫秒，增长与退出动作）。 */
  settleMs?: number;
}

export interface BackHandlerController extends BackHandlerPort {
  /** 当前打开的模态层数量（测试/调试用）。 */
  openLayerCount(): number;
  /** 当前最上层模态层 id（测试/调试用）。 */
  topLayerId(): string | null;
}

interface LayerEntry {
  id: string;
  close: () => void;
  token: symbol;
}

export function createBackHandlerController(
  options: BackHandlerControllerOptions,
): BackHandlerController {
  const layers: LayerEntry[] = [];
  let routeResolver: BackRouteResolver | null = null;
  let inFlight: Promise<void> | null = null;
  const settleMs = options.settleMs ?? 220;

  function waitForSettle(): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        unsubscribe?.();
        clearTimeout(timer);
        resolve();
      };
      unsubscribe = options.overlayHistory?.subscribe(finish) ?? null;
      const timer = setTimeout(finish, settleMs);
    });
  }

  function pushLayer(id: string, close: () => void): () => void {
    const token = Symbol(id);
    const existingIndex = layers.findIndex((layer) => layer.id === id);
    if (existingIndex >= 0) layers.splice(existingIndex, 1);
    layers.push({ id, close, token });
    return () => {
      const index = layers.findIndex((layer) => layer.token === token);
      if (index >= 0) layers.splice(index, 1);
    };
  }

  async function runBack(): Promise<void> {
    // ① 软键盘打开：只收键盘，不导航。
    if (options.isKeyboardOpen?.()) {
      options.closeKeyboard?.();
      return;
    }
    // ② 模态层 LIFO：一次只消费一层，等待关闭动作完成。
    const layer = layers[layers.length - 1];
    if (layer) {
      try {
        await Promise.resolve(layer.close());
      } catch {
        // 关闭回调异常不应阻断返回链路。
      }
      return;
    }
    // ③ 地图全屏浮层：走原生浮层历史，不调用路由 resolver。
    if (options.overlayHistory?.isPushed()) {
      const wait = waitForSettle();
      options.overlayHistory.back();
      await wait;
      return;
    }
    // ④ 路由 resolver：专注子页/任务页/工作区的统一返回决策。
    if (routeResolver) {
      try {
        const handled = await routeResolver();
        if (handled) return;
      } catch {
        // 守卫异常时继续走宿主兜底，避免返回键完全无响应。
      }
    }
    // ⑤ 全局页存在可回退历史。
    const idx = options.getHistoryIdx();
    if (idx > 0) {
      const wait = waitForSettle();
      options.go(-1);
      await wait;
      return;
    }
    // ⑥ 根路由退出。
    options.exitApp?.();
  }

  function dispatchBack(): Promise<void> {
    if (inFlight) return inFlight;
    const pending = runBack().finally(() => {
      if (inFlight === pending) inFlight = null;
    });
    inFlight = pending;
    return pending;
  }

  return {
    pushLayer,
    setRouteResolver(resolver: BackRouteResolver | null) {
      routeResolver = resolver;
    },
    dispatchBack,
    historyIdx: options.getHistoryIdx,
    go: options.go,
    openLayerCount: () => layers.length,
    topLayerId: () => layers[layers.length - 1]?.id ?? null,
  };
}
