// @vitest-environment jsdom
/**
 * 计划工作区核心纯逻辑：分享复用、返回/条目栈、宿主 Back 单飞、草稿角标。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavigateFunction } from 'react-router-dom';

import {
  createBackHandlerController,
  type BackHandlerController,
} from '../src/online/lib/backHandler.js';
type OverlayHistoryPort = {
  isPushed(): boolean;
  push(): void;
  back(): void;
  subscribe(listener: () => void): () => void;
};
import {
  buildReturnState,
  clearStoredIntentForLocation,
  completeTo,
  consumePendingReturnIntent,
  getRouteStackSnapshot,
  navigateBackSafe,
  navigateBackToTargetOrHistory,
  navigateReplaceKeepingReturn,
  navigateWithReturn,
  returnIntentFromState,
  returnSourceLabel,
  sanitizeReturnTo,
} from '../src/online/lib/navigation.js';
import {
  bypassNextNavigationOnce,
  consumeNavigationBypassOnce,
  registerNavigationGuard,
  resetNavigationGuardForTests,
} from '../src/online/lib/navigationGuard.js';
import {
  actionablePendingCount,
  isActionablePending,
  nearestPendingExpiry,
} from '../src/online/lib/draftBadge.js';
import {
  getPlanUiState,
  getPlatformAiFormState,
  getTemplateFormState,
  peekReturnIntent,
  resetPlanUiStoreForTests,
  resetRouteStack,
  setReturnIntent,
  syncRouteStackEntry,
} from '../src/online/lib/planUiStore.js';
import {
  COPY_BUDGET_SHARE_EXPLANATION,
  COPY_BUDGET_SHARE_LABEL,
  isReusableBudgetShareLink,
  pickReusableBudgetShareLink,
} from '../src/online/lib/shareCopy.js';
import { getHostPort, setHostPort } from '../src/online/host.js';

const ACTIVE_VERSION = 'iv_active';
const NOW = Date.parse('2031-05-01T00:00:00.000Z');

function validShare(overrides: Record<string, unknown> = {}): never {
  return {
    id: 'sl_1',
    plan_id: 'p1',
    token: 'tok_1',
    include_budget: true,
    show_members: false,
    include_notes: true,
    has_password: false,
    view_count: 0,
    revoked: false,
    created_at: '2031-04-01T00:00:00.000Z',
    created_by: 'owner',
    mode: 'frozen',
    frozen_version_id: ACTIVE_VERSION,
    expires_at: null,
    max_views: 0,
    show_map: true,
    ...overrides,
  } as never;
}

describe('分享复用条件', () => {
  it('只有同时满足含预算、固定当前生效版本、无密码、未撤销、未过期、未满额才复用', () => {
    expect(COPY_BUDGET_SHARE_LABEL).toBe('复制分享链接');
    expect(COPY_BUDGET_SHARE_LABEL).not.toContain('含预算');
    expect(COPY_BUDGET_SHARE_EXPLANATION).toContain('固定当前生效版本');
    expect(COPY_BUDGET_SHARE_EXPLANATION).not.toContain('含预算');
    expect(isReusableBudgetShareLink(validShare(), ACTIVE_VERSION, NOW)).toBe(true);
    expect(isReusableBudgetShareLink(validShare({ include_budget: false }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ mode: 'live' }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ frozen_version_id: 'iv_old' }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ revoked: true }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ token: '' }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ has_password: true }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(
      isReusableBudgetShareLink(
        validShare({ expires_at: '2031-04-30T23:59:59.000Z' }),
        ACTIVE_VERSION,
        NOW,
      ),
    ).toBe(false);
    expect(
      isReusableBudgetShareLink(validShare({ expires_at: 'not-a-date' }), ACTIVE_VERSION, NOW),
    ).toBe(false);
    expect(
      isReusableBudgetShareLink(
        validShare({ expires_at: '2031-05-02T00:00:00.000Z' }),
        ACTIVE_VERSION,
        NOW,
      ),
    ).toBe(true);
    expect(isReusableBudgetShareLink(validShare({ max_views: 3, view_count: 3 }), ACTIVE_VERSION, NOW)).toBe(false);
    expect(isReusableBudgetShareLink(validShare({ max_views: 3, view_count: 2 }), ACTIVE_VERSION, NOW)).toBe(true);
    expect(isReusableBudgetShareLink(validShare({ max_views: 0, view_count: 99 }), ACTIVE_VERSION, NOW)).toBe(true);
    expect(isReusableBudgetShareLink(validShare(), null, NOW)).toBe(false);
  });

  it('从列表中挑选第一条可复用链接', () => {
    const links = [
      validShare({ token: 'old', frozen_version_id: 'iv_old' }),
      validShare({ token: 'ok1' }),
      validShare({ token: 'ok2' }),
    ];
    expect(pickReusableBudgetShareLink(links as never, ACTIVE_VERSION, NOW)?.token).toBe('ok1');
    expect(pickReusableBudgetShareLink([validShare({ has_password: true })] as never, ACTIVE_VERSION, NOW)).toBeNull();
  });
});

describe('草稿角标计算', () => {
  it('只统计 pending 且未过期的草稿并找到最近到期时间', () => {
    const rows = [
      { status: 'pending', expires_at: '2031-05-01T00:05:00.000Z' },
      { status: 'pending', expires_at: '2031-05-01T00:03:00.000Z' },
      { status: 'pending', expires_at: '2031-04-30T23:59:00.000Z' },
      { status: 'pending', expires_at: '2031-05-01T00:02:00.000Z', expired: true },
      { status: 'adopted', expires_at: '2031-05-01T01:00:00.000Z' },
      { status: 'pending', expires_at: '2031-04-30T23:00:00.000Z' },
    ];
    expect(isActionablePending(rows[0] as never, NOW)).toBe(true);
    expect(isActionablePending(rows[2] as never, NOW)).toBe(false);
    expect(isActionablePending(rows[3] as never, NOW)).toBe(false);
    expect(isActionablePending(rows[4] as never, NOW)).toBe(false);
    expect(isActionablePending(rows[5] as never, NOW)).toBe(false);
    expect(actionablePendingCount(rows as never, NOW)).toBe(2);
    expect(nearestPendingExpiry(rows as never, NOW)).toBe(Date.parse('2031-05-01T00:03:00.000Z'));
    expect(nearestPendingExpiry([rows[2]] as never, NOW)).toBeNull();
  });
});

describe('共享导航纯决策与条目栈', () => {
  const originalHost = getHostPort();
  let historyIdx = 0;
  let go: (delta: number) => void;
  let navigate: ReturnType<typeof vi.fn>;

  function installHost(): void {
    go = vi.fn((delta: number) => {
      historyIdx += delta;
    });
    setHostPort({
      ...originalHost,
      backHandler: {
        pushLayer: () => () => undefined,
        setRouteResolver: () => undefined,
        dispatchBack: async () => undefined,
        historyIdx: () => historyIdx,
        go: (delta) => go(delta),
      },
    });
  }

  beforeEach(() => {
    resetPlanUiStoreForTests();
    resetNavigationGuardForTests();
    historyIdx = 0;
    installHost();
    navigate = vi.fn();
  });

  afterEach(() => {
    setHostPort(originalHost);
    resetPlanUiStoreForTests();
    resetNavigationGuardForTests();
    vi.restoreAllMocks();
  });

  it('校验站内 returnTo、来源标签与一次性意图状态', () => {
    expect(sanitizeReturnTo('/plans/p1/itinerary?day=2#top')).toBe('/plans/p1/itinerary?day=2#top');
    expect(sanitizeReturnTo('//evil.example')).toBeNull();
    expect(sanitizeReturnTo('/\\evil')).toBeNull();
    expect(sanitizeReturnTo('https://evil.example')).toBeNull();
    expect(returnSourceLabel('/plans/p1/drafts/d1')).toBe('草稿工作台');
    expect(returnSourceLabel('/plans/p1/itinerary')).toBe('行程');
    expect(returnSourceLabel('/plans')).toBe('我的计划');
    expect(returnSourceLabel('/templates')).toBe('生成行程');
    expect(returnIntentFromState({ reopenAi: 'mcp', reopenArchives: true, archivesShowAuto: true, undoPlanId: 'p1' })).toEqual({
      reopenAi: 'mcp',
      reopenArchives: true,
      archivesShowAuto: true,
      undoPlanId: 'p1',
    });
  });

  it('进入任务页携带 returnTo/returnKey，替换时继承已有返回信息', () => {
    const location = { pathname: '/plans/p1/drafts/d1', search: '', key: 'k-d1' };
    navigateWithReturn(navigate as unknown as NavigateFunction, location, '/plans/p1/drafts/d2');
    expect(navigate).toHaveBeenCalledWith('/plans/p1/drafts/d2', {
      state: { returnTo: '/plans/p1/drafts/d1', returnKey: 'k-d1' },
    });

    navigate.mockClear();
    navigateReplaceKeepingReturn(
      navigate as unknown as NavigateFunction,
      {
        pathname: '/plans/p1/drafts/d2',
        key: 'k-d2',
        state: {
          returnTo: '/plans/p1/drafts',
          returnKey: 'k-list',
          reopenAi: 'config',
          itineraryNotice: { text: 'hi' },
        },
      },
      '/plans/p1/drafts/d3',
    );
    expect(navigate).toHaveBeenCalledWith('/plans/p1/drafts/d3', {
      replace: true,
      state: {
        returnTo: '/plans/p1/drafts',
        returnKey: 'k-list',
        reopenAi: 'config',
        itineraryNotice: { text: 'hi' },
      },
    });
  });

  it('条目栈 PUSH / 同路径 REPLACE（换 key）/ POP 与重载重置', () => {
    resetRouteStack(4, { key: 'a', path: '/plans' });
    expect(getRouteStackSnapshot().entries).toEqual([{ key: 'a', path: '/plans' }]);

    const push = syncRouteStackEntry(5, { key: 'b', path: '/plans/p1/itinerary' });
    expect(push.pushed).toBe(true);
    expect(push.previous?.key).toBe('a');
    expect(getRouteStackSnapshot().entries.map((e) => e.key)).toEqual(['a', 'b']);

    // 同 idx 不同路径 → REPLACE，key 换成新 key，不增加条目。
    syncRouteStackEntry(5, { key: 'c', path: '/plans/p1/profile' });
    expect(getRouteStackSnapshot().entries.map((e) => e.key)).toEqual(['a', 'c']);

    // idx 回退 → POP。
    syncRouteStackEntry(4, { key: 'a', path: '/plans' });
    expect(getRouteStackSnapshot().entries.map((e) => e.key)).toEqual(['a']);

    // 重载后 idx>0：重置基线但保留当前条目。
    syncRouteStackEntry(7, { key: 'reload', path: '/plans/p1/expenses' }, true);
    expect(getRouteStackSnapshot().entries).toEqual([{ key: 'reload', path: '/plans/p1/expenses' }]);
  });

  it('navigateBackSafe 仅在紧邻上一条目匹配来源时回退，否则 replace 且不产生重复', () => {
    historyIdx = 1;
    resetRouteStack(0, { key: 'src', path: '/plans' });
    syncRouteStackEntry(1, { key: 'cur', path: '/plans/p1/profile' });
    navigateBackSafe(
      navigate as unknown as NavigateFunction,
      { pathname: '/plans/p1/profile', key: 'cur', state: { returnTo: '/plans', returnKey: 'src' } },
      { fallback: '/plans/p1/itinerary', intent: { reopenAi: 'config' } },
    );
    expect(navigate).toHaveBeenCalledWith(-1);
    expect(peekReturnIntent('src')).toMatchObject({ targetKey: 'src', reopenAi: 'config' });

    navigate.mockClear();
    resetPlanUiStoreForTests();
    historyIdx = 0;
    navigateBackSafe(
      navigate as unknown as NavigateFunction,
      { pathname: '/plans/p1/profile', key: 'cur', state: { returnTo: '/plans' } },
      { fallback: '/plans/p1/itinerary', intent: { undoPlanId: 'p1' } },
    );
    expect(navigate).toHaveBeenCalledWith('/plans', {
      replace: true,
      state: { undoPlanId: 'p1' },
    });
  });

  it('navigateBackToTargetOrHistory 优先回退到目标紧邻条目，否则按历史回退，无历史可退时 replace 到目标', () => {
    // 上一条就是目标：回退并写意图。
    historyIdx = 1;
    resetRouteStack(0, { key: 'list', path: '/plans' });
    syncRouteStackEntry(1, { key: 'tpl', path: '/templates?plan=p1' });
    navigateBackToTargetOrHistory(
      navigate as unknown as NavigateFunction,
      { pathname: '/templates', key: 'tpl' },
      '/plans',
      { intent: { undoPlanId: 'p1' } },
    );
    expect(navigate).toHaveBeenCalledWith(-1);
    expect(peekReturnIntent('list')).toMatchObject({ undoPlanId: 'p1' });

    // 上一条是其他应用内页面：按历史回退，不丢弃来源页面。
    navigate.mockClear();
    resetPlanUiStoreForTests();
    historyIdx = 2;
    resetRouteStack(0, { key: 'list', path: '/plans' });
    syncRouteStackEntry(1, { key: 'detail', path: '/plans/p1/itinerary' });
    syncRouteStackEntry(2, { key: 'tpl', path: '/templates?plan=p1' });
    navigateBackToTargetOrHistory(
      navigate as unknown as NavigateFunction,
      { pathname: '/templates', key: 'tpl' },
      '/plans',
    );
    expect(navigate).toHaveBeenCalledWith(-1);
    expect(peekReturnIntent('list')).toBeNull();

    // 无历史可退：replace 到目标。
    navigate.mockClear();
    historyIdx = 0;
    resetRouteStack(0, { key: 'tpl', path: '/templates' });
    navigateBackToTargetOrHistory(
      navigate as unknown as NavigateFunction,
      { pathname: '/templates', key: 'tpl' },
      '/plans',
    );
    expect(navigate).toHaveBeenCalledWith('/plans', { replace: true });
  });

  it('completeTo 找到页面栈中的目标时 go(-N)，找不到时 replace', () => {
    historyIdx = 2;
    resetRouteStack(0, { key: 'list', path: '/plans' });
    syncRouteStackEntry(1, { key: 'profile', path: '/plans/p1/profile' });
    syncRouteStackEntry(2, { key: 'itinerary', path: '/plans/p1/itinerary' });
    const result = completeTo(
      navigate as unknown as NavigateFunction,
      { pathname: '/plans/p1/itinerary', key: 'itinerary' },
      '/plans',
      { intent: { undoPlanId: 'p1' } },
    );
    expect(result).toBe('popped');
    expect(go).toHaveBeenCalledWith(-2);
    expect(peekReturnIntent('list')).toMatchObject({ undoPlanId: 'p1' });
    expect(navigate).not.toHaveBeenCalled();

    resetPlanUiStoreForTests();
    navigate.mockClear();
    const replaced = completeTo(
      navigate as unknown as NavigateFunction,
      { pathname: '/plans/p1/import', key: 'imp' },
      '/plans/p1/itinerary',
      { extraState: { itineraryNotice: { text: '已导入' } } },
    );
    expect(replaced).toBe('replaced');
    expect(navigate).toHaveBeenCalledWith('/plans/p1/itinerary', {
      replace: true,
      state: { itineraryNotice: { text: '已导入' } },
    });
  });

  it('守卫 bypass 仅在有活跃守卫时记录一次并单次消费', () => {
    bypassNextNavigationOnce();
    expect(consumeNavigationBypassOnce()).toBe(false);
    const unregister = registerNavigationGuard();
    bypassNextNavigationOnce();
    expect(consumeNavigationBypassOnce()).toBe(true);
    expect(consumeNavigationBypassOnce()).toBe(false);
    unregister();
  });

  it('buildReturnState 与 clearStoredIntentForLocation 保留当前路径 key', () => {
    expect(buildReturnState({ pathname: '/account', search: '?focus=ai', key: 'k1' }, { x: 1 })).toEqual({
      returnTo: '/account?focus=ai',
      returnKey: 'k1',
      x: 1,
    });
    clearStoredIntentForLocation({ pathname: '/plans', key: 'k1' });
    expect(getPlanUiState('local-owner', 'p1')).toEqual({});
    expect(getTemplateFormState('local-owner')).toEqual({});
    expect(getPlatformAiFormState('local-owner')).toEqual({});
  });

  it('consumePendingReturnIntent 消费 store 意图后延迟删除，route state 意图不写入 store', async () => {
    resetPlanUiStoreForTests();
    const location = { pathname: '/plans/p1/itinerary', key: 'target-1' };
    setReturnIntent({ targetKey: 'target-1', reopenArchives: true, reopenAi: 'config' });
    const first = consumePendingReturnIntent(location);
    expect(first).toMatchObject({
      targetKey: 'target-1',
      fromStore: true,
      intent: { reopenArchives: true, reopenAi: 'config' },
    });
    // StrictMode 双跑或同一宏任务内重复读取仍能拿到同一份意图。
    expect(consumePendingReturnIntent(location)).toMatchObject({ fromStore: true });
    expect(peekReturnIntent('target-1')).toMatchObject({ reopenAi: 'config' });
    await Promise.resolve();
    expect(peekReturnIntent('target-1')).toBeNull();

    const fromState = consumePendingReturnIntent({
      pathname: '/plans/p1/itinerary',
      key: 'target-2',
      state: { reopenAi: 'mcp' },
    });
    expect(fromState).toMatchObject({ fromStore: false, intent: { reopenAi: 'mcp' } });
    expect(peekReturnIntent('target-2')).toBeNull();
  });

  it('消费后同一路由 key 新写入的意图不会被延迟删除误删', async () => {
    resetPlanUiStoreForTests();
    const location = { pathname: '/plans/p1/itinerary', key: 'same-key' };
    setReturnIntent({ targetKey: 'same-key', reopenAi: 'config' });
    expect(consumePendingReturnIntent(location)?.intent.reopenAi).toBe('config');
    setReturnIntent({ targetKey: 'same-key', reopenAi: 'drawer' });
    await Promise.resolve();
    expect(peekReturnIntent('same-key')).toMatchObject({ reopenAi: 'drawer' });
    expect(consumePendingReturnIntent(location)?.intent.reopenAi).toBe('drawer');
    await Promise.resolve();
    expect(peekReturnIntent('same-key')).toBeNull();
  });
});

describe('宿主 BackHandler 单飞与 LIFO', () => {
  function fakeOverlay(): OverlayHistoryPort & { pushed: boolean; back: ReturnType<typeof vi.fn> } {
    const listeners = new Set<() => void>();
    const port = {
      pushed: true,
      back: vi.fn(() => {
        port.pushed = false;
        for (const listener of listeners) listener();
      }),
      isPushed: () => port.pushed,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      push: vi.fn(),
    };
    return port as unknown as OverlayHistoryPort & { pushed: boolean; back: ReturnType<typeof vi.fn> };
  }

  function makeController(
    overrides: Partial<Parameters<typeof createBackHandlerController>[0]> = {},
  ): BackHandlerController {
    return createBackHandlerController({
      getHistoryIdx: () => 1,
      go: vi.fn(),
      isKeyboardOpen: () => false,
      closeKeyboard: vi.fn(),
      exitApp: vi.fn(),
      settleMs: 1,
      ...overrides,
    });
  }

  it('模态层按 LIFO 逐层关闭，一次 Back 只关一层', async () => {
    const controller = makeController();
    const closed: string[] = [];
    const disposeOuter = controller.pushLayer('outer', () => {
      closed.push('outer');
      disposeOuter();
    });
    const disposeInner = controller.pushLayer('inner', () => {
      closed.push('inner');
      disposeInner();
    });
    await controller.dispatchBack();
    expect(closed).toEqual(['inner']);
    await controller.dispatchBack();
    expect(closed).toEqual(['inner', 'outer']);
    expect(controller.openLayerCount()).toBe(0);
  });

  it('快速连按两次 Back 在单飞期间只执行一次动作且不跨层', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = makeController();
    const outerClose = vi.fn();
    const innerClose = vi.fn(async () => {
      await gate;
      disposeInner();
    });
    controller.pushLayer('outer', outerClose);
    const disposeInner = controller.pushLayer('inner', innerClose);
    const first = controller.dispatchBack();
    const second = controller.dispatchBack();
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    expect(outerClose).not.toHaveBeenCalled();
    expect(controller.openLayerCount()).toBe(1);
  });

  it('键盘打开时 Back 只收起键盘', async () => {
    const closeKeyboard = vi.fn();
    const go = vi.fn();
    const controller = makeController({
      isKeyboardOpen: () => true,
      closeKeyboard,
      go,
      getHistoryIdx: () => 2,
    });
    const closeLayer = vi.fn();
    controller.pushLayer('menu', closeLayer);
    await controller.dispatchBack();
    expect(closeKeyboard).toHaveBeenCalledTimes(1);
    expect(closeLayer).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
    expect(controller.openLayerCount()).toBe(1);
  });

  it('优先交给路由解析器，再退到地图 OverlayHistory，再退到浏览历史或退出', async () => {
    const go = vi.fn();
    const exitApp = vi.fn();
    let routeHandled = true;
    const controller = makeController({
      getHistoryIdx: () => 2,
      go,
      exitApp,
    });
    controller.setRouteResolver(() => routeHandled);
    await controller.dispatchBack();
    expect(go).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();

    routeHandled = false;
    const overlay = fakeOverlay();
    const withOverlay = makeController({
      getHistoryIdx: () => 2,
      go,
      exitApp,
      overlayHistory: overlay,
    });
    await withOverlay.dispatchBack();
    expect(overlay.back).toHaveBeenCalledTimes(1);
    expect(go).not.toHaveBeenCalled();

    overlay.pushed = false;
    await withOverlay.dispatchBack();
    expect(go).toHaveBeenCalledWith(-1);
    expect(exitApp).not.toHaveBeenCalled();

    const atRoot = makeController({ getHistoryIdx: () => 0, exitApp });
    await atRoot.dispatchBack();
    expect(exitApp).toHaveBeenCalledTimes(1);
  });
});
