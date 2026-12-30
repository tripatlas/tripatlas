/**
 * 行程外壳状态（版本分层 / 筛选 / 折叠 / 地图聚焦）。
 * ---------------------------------------------------------------
 * 【版本分层（服务端契约）】
 * - 一次取回**摘要列表 + 生效版本正文**（`active` 的 `data/phases` 内联在响应顶层）；
 * - 历史版本**没有正文**，切到历史版本时才走 按需拉详情；
 * - 两类请求**各自独立竞态序号**（`bundleSeqRef` 管、`detailSeqRef` 管），
 * 过期响应各自丢弃 —— 避免「保存后刷新列表」被「切版本触发详情」把 的
 * 响应误判为过期而丢弃（那会让列表停留在过期数据、新版本不出现在切换器里）。
 *
 * 【筛选只有一份状态机】渲染器内部已维护筛选状态（只有日期）；React 侧通过
 * `applyRendererFilter` 去**点击渲染器自己的 chip**，保证三视图永远同步。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';
import { getHostPort } from '../host.js';
import { applyRendererFilter } from '../lib/tripRender.js';
import {
  peekPrefetchedPlanBundle,
  takePrefetchedPlanBundle,
} from '../lib/prefetchWorkspace.js';
import {
  useContextAppServices,
  type OnlineServices,
} from '../services.js';

/** 行程外壳状态。 */
export interface TripShellState {
  /** 全部版本摘要（按版本号倒序）。 */
  versions: ItineraryVersionSummary[];
  /** 当前查看的版本详情（历史版本按需加载；null = 尚未就绪）。 */
  version: ItineraryVersionDetail | null;
  /** 当前查看的版本 id。 */
  versionId: string | null;
  /** 当前**生效**的版本摘要（服务端 `is_active`）。 */
  activeVersion: ItineraryVersionSummary | null;
  /** 是否正在查看历史版本（查看的 ≠ 生效的；没有生效版本时也视为非生效只读）。 */
  isViewingHistory: boolean;
  /** 当前生效指针是否因多端并发写入而处于冲突（activeVersion 为 null 且存在 plan/activeVersionId 冲突）。 */
  activeConflict?: boolean;
  /** 正在落回退版本。 */
  restoring: boolean;
  /** 日期筛选（null = 全部日期）。 */
  dayFilter: number | null;
  /** 侧栏是否折叠。 */
  collapsed: boolean;
  /** 需要聚焦的地点 key。 */
  focusKeys: string[];
  /** 摘要列表加载中。 */
  loading: boolean;
  /** 历史版本详情加载中。 */
  detailLoading: boolean;
  /** 加载错误。 */
  error: Error | null;
}

/** 行程外壳 hook 的返回值。 */
export interface TripShell {
  /** 状态。 */
  state: TripShellState;
  /** 同源渲染宿主元素引用（筛选动作作用于它）。 */
  hostRef: RefObject<HTMLDivElement>;
  /** 设置日期筛选（null = 全部）。 */
  setDayFilter: (day: number | null) => void;
  /** 重置筛选（回到全部日期）。 */
  resetFilters: () => void;
  /** 切换侧栏折叠态。 */
  setCollapsed: (collapsed: boolean) => void;
  /** 请求地图聚焦若干地点。 */
  focusKeys: (keys: string[]) => void;
  /** 切换版本（只改查看视角，不动真源；历史版本按需拉）。 */
  selectVersion: (versionId: string) => void;
  /**
   * 把**当前查看的版本**设为当前 —— 落一个新版本（`source = 'restore'`）。
   *
   * @returns 新版本详情；没有可回退的内容时返回 null
   */
  restoreCurrent: () => Promise<ItineraryVersionDetail | null>;
  /**
   * 重新加载摘要列表 + 生效版本。
   *
   * **真正可 `await`**：Promise 在 完成（含 setState 落地）后才 resolve，
   * 供「保存后先刷新列表再切到新版本」使用。
   *
   * @param silent 静默刷新（覆盖层/弹层关闭后回填）：不切加载态、不闪骨架。
   */
  reload: (silent?: boolean) => Promise<void>;
}

/**
 * 行程外壳 hook。
 *
 * @param planId 计划 id
 * @param requestedVersionId 指定版本（路由 `/plans/:planId/versions/:versionId`）
 */
export function useTripShell(
  planId: string | null,
  requestedVersionId?: string | null,
  servicesOverride?: OnlineServices,
): TripShell {
  const contextServices = useContextAppServices();
  const services = servicesOverride ?? contextServices;
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  const hostRef = useRef<HTMLDivElement | null>(null);
  type BundleData = Awaited<ReturnType<OnlineServices['itinerary']['getItineraryBundle']>>;
  const initialBundle = planId
    ? peekPrefetchedPlanBundle<BundleData>(planId, services)
    : null;
  const initialActive = initialBundle?.active ?? null;
  const initialActiveDetail = initialBundle?.activeDetail ?? null;
  const initialVersionId =
    requestedVersionId ??
    initialActive?.id ??
    (initialBundle?.versions[0]?.id ?? null);
  const [versions, setVersions] = useState<ItineraryVersionSummary[]>(
    () => initialBundle?.versions ?? [],
  );
  const [version, setVersion] = useState<ItineraryVersionDetail | null>(() =>
    initialVersionId !== null && initialVersionId === initialActive?.id
      ? initialActiveDetail
      : null,
  );
  const [activeVersion, setActiveVersion] = useState<ItineraryVersionSummary | null>(
    () => initialActive,
  );
  const [versionId, setVersionId] = useState<string | null>(initialVersionId);
  /** 生效版本详情（内联，切回 active 时零额外请求）。 */
  const [activeDetail, setActiveDetail] = useState<ItineraryVersionDetail | null>(
    () => initialActiveDetail,
  );
  const [dayFilter, setDayFilterState] = useState<number | null>(null);
  const [collapsed, setCollapsedState] = useState(false);
  const [focusKeys, setFocusKeys] = useState<string[]>([]);
  // 预取没有生效行程时还需确认版本与冲突状态，不能先展示空态。
  const [loading, setLoading] = useState(Boolean(planId) && initialActiveDetail === null);
  const initialHasVersion = initialVersionId !== null && version !== null;
  const [detailLoading, setDetailLoading] = useState(
    Boolean(planId) && initialVersionId !== null && !initialHasVersion,
  );
  const [restoring, setRestoring] = useState(false);
  const [activeConflict, setActiveConflict] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  /** 竞态序号（只与自己的上一次请求比较）。 */
  const bundleSeqRef = useRef(0);
  /** 竞态序号（只与自己的上一次请求比较）。 */
  const detailSeqRef = useRef(0);
  /** 最新 `versionId`（供 选择目标版本时读取，避免把它塞进依赖）。 */
  const versionIdRef = useRef<string | null>(versionId);
  versionIdRef.current = versionId;
  /** 生效版本详情的最新值（供详情 effect 读取，避免把对象引用放进依赖）。 */
  const activeDetailRef = useRef<ItineraryVersionDetail | null>(activeDetail);
  activeDetailRef.current = activeDetail;
  /** 最近一次加载到的生效行 id（快照或编号版本），用于判断用户是否在「跟随生效」。 */
  const activeIdRef = useRef<string | null>(activeVersion?.id ?? null);

  /**
   * 加载摘要列表 + 生效版本正文。返回的 Promise 在请求 + 落地后 resolve。
   *
   * @param silent 静默刷新（自动同步）：不切换加载态、不覆盖已有错误；内容未变时保持原引用，
   *   避免无意义地重画行程 DOM / 打断编辑输入。
   */
  const loadBundle = useCallback(async (silent = false): Promise<void> => {
    if (!planId) {
      setVersions([]);
      setActiveVersion(null);
      setActiveDetail(null);
      setVersion(null);
      setVersionId(null);
      setActiveConflict(false);
      setLoading(false);
      setError(null);
      return;
    }
    const seq = ++bundleSeqRef.current;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      // 列表卡片进入视口时预取的请求在首次加载时一次性交接，命中则不再重复请求。
      const prefetched = takePrefetchedPlanBundle<
        Awaited<ReturnType<OnlineServices['itinerary']['getItineraryBundle']>>
      >(planId, services);
      const bundle = await (prefetched ?? services.itinerary.getItineraryBundle(planId));
      if (seq !== bundleSeqRef.current) return;
      // 生效指针为空时确认是否由并发冲突导致（决定展示「重新选择生效行程」而不是「还没有行程」）。
      let pointerConflict = false;
      if (bundle.active === null && typeof services.plans.listSyncConflicts === 'function') {
        try {
          const conflicts = await services.plans.listSyncConflicts(planId);
          if (seq !== bundleSeqRef.current) return;
          pointerConflict = conflicts.some((item) => item.register === 'plan/activeVersionId');
        } catch {
          pointerConflict = false;
        }
      }
      setActiveConflict(pointerConflict);
      const previousActiveId = activeIdRef.current;
      const nextActiveId = bundle.active?.id ?? null;
      const activeChanged = nextActiveId !== previousActiveId;
      setVersions((prev) =>
        JSON.stringify(prev) === JSON.stringify(bundle.versions) ? prev : bundle.versions,
      );
      setActiveVersion((prev) =>
        prev === null && bundle.active === null
          ? prev
          : JSON.stringify(prev) === JSON.stringify(bundle.active)
            ? prev
            : bundle.active,
      );
      // 计划改期会重编译每日日期，但不会生成新版本。
      const previousDetail = activeDetailRef.current;
      const datesChanged = bundle.activeDetail && previousDetail &&
        bundle.activeDetail.data.meta.date_from !== previousDetail.data.meta.date_from;
      const nextActiveDetail = activeChanged || datesChanged ? bundle.activeDetail : previousDetail ?? bundle.activeDetail;
      setActiveDetail(nextActiveDetail);
      activeIdRef.current = nextActiveId;
      // 目标 id：
      // - 用户原本在跟随生效行（当前查看的就是旧生效行，或尚未选择）→ 跟到新生效行
      //   （生效行可能是未封存快照，不在 versions 列表里）；
      // - 用户在查看历史版本且仍然存在 → 保留查看视角，不被刷新拉走；
      // - 当前选择已失效 → 退回生效行/最新版本。
      const current = versionIdRef.current;
      const inVersionList =
        current !== null && bundle.versions.some((item) => item.id === current);
      const followingActive = current === null || current === previousActiveId;
      const fallback = bundle.active?.id ?? bundle.versions[0]?.id ?? null;
      const target = followingActive || !inVersionList ? fallback : current;
      if (target === nextActiveId) {
        // 内联的生效正文随摘要一起提交，避免加载结束后等详情 effect 才填入正文。
        setVersion(nextActiveDetail);
        setDetailLoading(false);
      }
      setVersionId(target);
    } catch (cause) {
      if (seq !== bundleSeqRef.current) return;
      if (silent) return;
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      // 静默刷新也可能接替在途的显式加载（竞态序号已递增）：最新请求结束就收起加载态。
      if (seq === bundleSeqRef.current) setLoading(false);
    }
  }, [planId, services]);

  // planId 变化自然触发一次加载（`loadBundle` 依赖 planId）。
  useEffect(() => {
    void loadBundle();
  }, [loadBundle]);

  // 多端同步：回到前台 / 网络恢复 / 定时轻量刷新（仅页面可见时），不闪加载态。
  const autoRefreshRef = useRef(false);
  const lastAutoRefreshAtRef = useRef(0);
  useEffect(() => {
    if (!planId) return undefined;
    const refresh = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (autoRefreshRef.current) return;
      const now = Date.now();
      if (now - lastAutoRefreshAtRef.current < 2000) return;
      lastAutoRefreshAtRef.current = now;
      autoRefreshRef.current = true;
      void loadBundle(true).finally(() => {
        autoRefreshRef.current = false;
      });
    };
    const host = getHostPort();
    const unsubscribeForeground = host.subscribeForeground?.(refresh);
    const unsubscribeOnline = host.subscribeOnline?.(refresh);
    const interval = globalThis.setInterval(refresh, 15000);
    return () => {
      unsubscribeForeground?.();
      unsubscribeOnline?.();
      globalThis.clearInterval(interval);
    };
  }, [loadBundle, planId]);

  /** 路由指定版本变化时同步（仅当确有该值）。 */
  useEffect(() => {
    if (requestedVersionId) setVersionId(requestedVersionId);
  }, [requestedVersionId]);

  /** 解析当前查看版本的详情：生效版本走内联，历史版本走。 */
  const activeId = activeVersion?.id ?? null;
  useEffect(() => {
    const seq = ++detailSeqRef.current;
    if (!planId || !versionId) {
      setVersion(null);
      setDetailLoading(false);
      return undefined;
    }
    // 生效版本：直接用内联详情，零额外请求。
    if (activeId && versionId === activeId && activeDetailRef.current) {
      setVersion(activeDetailRef.current);
      setDetailLoading(false);
      return undefined;
    }
    setDetailLoading(true);
    void services.itinerary.getVersionDetail(planId, versionId)
      .then((detail) => {
        if (seq !== detailSeqRef.current) return;
        setVersion(detail);
      })
      .catch((cause: unknown) => {
        if (seq !== detailSeqRef.current) return;
        setError(cause instanceof Error ? cause : new Error(String(cause)));
      })
      .finally(() => {
        if (seq === detailSeqRef.current) setDetailLoading(false);
      });
    return undefined;
    // 只在「看哪一版」或「生效版本 id」变化时重取；`activeDetail` 对象换身份不触发。
  }, [planId, versionId, activeId, services]);

  /** 把筛选动作转发给渲染器（点击渲染器自己的 chip）。 */
  const pushFilter = useCallback((day: number | null): void => {
    const host = hostRef.current;
    if (!host) return;
    const filter: { day_no?: number } = {};
    if (day !== null) filter.day_no = day;
    applyRendererFilter(host, filter);
  }, []);

  const setDayFilter = useCallback(
    (day: number | null): void => {
      setDayFilterState(day);
      pushFilter(day);
    },
    [pushFilter],
  );

  const resetFilters = useCallback((): void => {
    setDayFilterState(null);
    pushFilter(0);
  }, [pushFilter]);

  /** 折叠态：渲染器把状态写在 `document.body.collapsed` 上，这里镜像成 React 状态。 */
  useEffect(() => {
    const sync = (): void => setCollapsedState(document.body.classList.contains('collapsed'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const setCollapsed = useCallback((next: boolean): void => {
    document.body.classList.toggle('collapsed', next);
    setCollapsedState(next);
  }, []);

  const focusKeysHandler = useCallback((keys: string[]): void => {
    setFocusKeys(keys);
  }, []);

  const selectVersion = useCallback((nextId: string): void => {
    setVersionId(nextId);
  }, []);

  /** 重新加载摘要列表 + 生效版本（真 `await`：完成后再 resolve；silent 不切加载态）。 */
  const reload = useCallback((silent = false): Promise<void> => loadBundle(silent), [loadBundle]);

  const restoreCurrent = useCallback(async (): Promise<ItineraryVersionDetail | null> => {
    if (!planId || !version) return null;
    setRestoring(true);
    try {
      // 直接返回新版本详情（已生效）：先顶上，避免中间闪回。
      const created = await services.itinerary.restoreItineraryVersion(planId, version);
      setVersion(created);
      setActiveDetail(created);
      setActiveVersion(created);
      activeIdRef.current = created.id;
      // 让随后的 把「当前选择」认成新版本，避免被自动纠偏回切到原查看版本。
      versionIdRef.current = created.id;
      await reload();
      setVersionId(created.id);
      return created;
    } finally {
      setRestoring(false);
    }
  }, [planId, version, reload, services]);

  const isViewingHistory = useMemo(
    () => Boolean(version && (!activeVersion || version.id !== activeVersion.id)),
    [version, activeVersion],
  );

  return {
    state: {
      versions,
      version,
      versionId,
      activeVersion,
      isViewingHistory,
      activeConflict,
      restoring,
      dayFilter,
      collapsed,
      focusKeys,
      loading,
      detailLoading: detailLoading || (versionId !== null && version === null && error === null),
      error,
    },
    hostRef,
    setDayFilter,
    resetFilters,
    setCollapsed,
    focusKeys: focusKeysHandler,
    selectVersion,
    restoreCurrent,
    reload,
  };
}
