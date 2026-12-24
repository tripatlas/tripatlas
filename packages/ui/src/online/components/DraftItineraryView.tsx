/**
 * 草稿用的只读行程视图。
 * ---------------------------------------------------------------
 * 行程正文由共享包渲染器产出，经 `TripSurface` 的静态只读模式挂载：
 * - 只挂载共享渲染器的 HTML / CSS，不启动运行时脚本、监听与地图；
 * - 整页单滚动，按天胶囊只负责定位并高亮目标天，不隐藏其它天；
 * - 改前 / 改后切换条吸顶固定，并始终标明当前正在查看哪一侧；
 * - 只有用户明确点「日期胶囊 / 看行程 / 定位」时才滚动，切换改前改后或加载内容都不跳；
 * - 本组件只负责视图切换、定位、标题摘要与高亮，不重画任何行程正文。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import type { DiffTarget, DiffTargets } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';
import { TripSurface } from './TripSurface.js';
import { SlidingTabList } from './SlidingTabs.js';
import { useTabSlide } from '../hooks/useTabSlide.js';

/** 选中目标的高亮类名（样式见 global.css，用 outline 呈现，不改变布局）。 */
const SELECTED_CLASS = 'ta-draft-changed';

/** 只读行程视图属性。 */
export interface DraftItineraryViewProps {
  /** 改后内容（草稿）。 */
  payload: TripData;
  /** 改前内容（基准版本 / 当前版本）；尚未加载或不可用时为 null。 */
  beforePayload: TripData | null;
  /** 改前视图的说明，如「改前 v5」或「当前 v7」。 */
  beforeLabel: string;
  /** 是否显示改前入口（非首版且该对比目标有基准）。 */
  showCompare: boolean;
  /** 当前对比基准：创建时行程或当前行程。 */
  compareTarget?: 'base' | 'current';
  /** 切换对比基准（仅逐日对比视图内使用）。 */
  onCompareTargetChange?: (target: 'base' | 'current') => void;
  /** 是否存在创建时行程可切换。 */
  baseAvailable?: boolean;
  /** 改前内容是否正在按需加载。 */
  loadingBefore?: boolean;
  /** 改前内容加载失败信息。 */
  beforeError?: string | null;
  /** 改前内容不可用时的说明。 */
  missingBeforeText?: string;
  /** 用户切到改前视图时触发按需加载。 */
  onRequestBefore?: () => void;
  /** 改前加载失败后重试。 */
  onRetryBefore?: () => void;
  /** 有改动的天（用于天导航上的标记）。 */
  changedDayNos?: readonly number[];
  /** 当前定位的日期；null 表示尚未定位。 */
  activeDay: number | null;
  /** 每次用户点击天胶囊时递增，保证重复点击同一天也会重新滚动高亮。 */
  focusKey?: number;
  /** 定位日期变化（用户点击天胶囊）。 */
  onActiveDayChange: (dayNo: number | null) => void;
  /** 精确位置跳转目标（来自改动清单的「看行程 / 定位」）。 */
  jumpTargets?: DiffTargets | null;
  /** 每次点击定位时递增。 */
  jumpKey?: number;
  /** 草稿切换时重置当前查看侧。 */
  resetKey?: string;
  /** 可编辑侧（改后 / 当前草稿）二次确认后保存手动坐标；静态视图无内联地图，回退手工输入弹层。 */
  onSaveCoords?: (placeKey: string, point: { lat: number; lng: number }) => void | boolean | Promise<void | boolean>;
  /** 手工输入弹层中清除坐标（可选）。 */
  onClearCoords?: (placeKey: string) => void | boolean | Promise<void | boolean>;
  /** 宿主回传的坐标错误提示。 */
  coordsError?: string | null;
  /** 开始一次坐标编辑时通知宿主。 */
  onCoordPickStart?: () => void;
  /** 只读草稿：卡片上只显示不可点击的坐标状态图标。 */
  readOnlyCoords?: boolean;
}

/** 把 YYYY-MM-DD 转成「2月5日」。 */
function formatMonthDay(value: string | undefined): string {
  if (!value) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  return `${Number(match[2])}月${Number(match[3])}日`;
}

/** 格式化日期范围，避免在头部重复两遍原始 ISO 日期。 */
function formatDateRange(from: string | undefined, to: string | undefined): string {
  if (!from && !to) return '';
  const fromMatch = from ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(from) : null;
  const toMatch = to ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(to) : null;
  if (fromMatch && toMatch && fromMatch[1] === toMatch[1]) {
    return `${fromMatch[1]}年${formatMonthDay(from)} – ${formatMonthDay(to)}`;
  }
  return [formatMonthDay(from), formatMonthDay(to)].filter(Boolean).join(' – ');
}

/** 文档标题区：标题 + 从 meta 生成的结构化事实，同一侧始终一致。 */
function DocHead({ data }: { data: TripData }): JSX.Element {
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '未命名行程';
  const meta = data.meta;
  const route = meta
    ? [meta.origin, ...(meta.destinations ?? [])].filter(Boolean).join(' → ')
    : '';
  const span =
    meta && (meta.days > 0 || meta.nights > 0)
      ? `${meta.days} 天${meta.nights > 0 ? ` ${meta.nights} 晚` : ''}`
      : '';
  const dates = meta ? formatDateRange(meta.date_from, meta.date_to) : '';
  const travelers = meta && meta.travelers > 0 ? `${meta.travelers} 人` : '';
  const facts = [
    route ? { key: 'route', text: route } : null,
    span ? { key: 'span', text: span } : null,
    dates ? { key: 'dates', text: dates } : null,
    travelers ? { key: 'travelers', text: travelers } : null,
  ].filter((item): item is { key: string; text: string } => item !== null);

  return (
    <header className="ta-itinerary-doc__head" data-jump-target="meta">
      <b className="ta-itinerary-doc__title">{title}</b>
      {facts.length > 0 ? (
        <div className="ta-itinerary-doc__facts">
          {facts.map((fact) => (
            <span key={fact.key} className={`ta-itinerary-doc__fact ta-itinerary-doc__fact--${fact.key}`}>
              {fact.text}
            </span>
          ))}
        </div>
      ) : null}
    </header>
  );
}

/** 按属性值查元素（避免拼接 CSS 选择器时被特殊字符打断）。 */
function findByAttr(root: ParentNode, attr: string, value: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>(`[${attr}]`);
  for (const node of Array.from(nodes)) {
    if (node.getAttribute(attr) === value) return node;
  }
  return null;
}

/** 把语义目标解析成当前预览 DOM 里的可滚动元素。 */
function resolveTargetElement(host: HTMLElement, target: DiffTarget): HTMLElement | null {
  switch (target.kind) {
    case 'meta':
      return findByAttr(host, 'data-jump-target', 'meta');
    case 'overview':
      return findByAttr(host, 'data-overview-part', target.part);
    case 'stay':
      return findByAttr(host, 'data-stay-index', String(target.index));
    case 'reminder':
      return findByAttr(host, 'data-reminder-index', String(target.index));
    case 'budget':
      if (target.part === 'total') return findByAttr(host, 'data-jump-target', 'budget-total');
      return target.id ? findByAttr(host, 'data-budget-id', target.id) : null;
    case 'day': {
      const card = findByAttr(host, 'data-d', String(target.day_no));
      if (!card) return null;
      if (target.part === 'head') return card.querySelector<HTMLElement>('[data-day-head]') ?? card;
      if (target.part === 'slot' && target.slot) {
        return card.querySelector<HTMLElement>(`[data-live-group="${target.slot}"]`) ?? card;
      }
      if (target.part === 'note') return card.querySelector<HTMLElement>('[data-day-note]') ?? card;
      return card;
    }
    case 'segment': {
      const card = findByAttr(host, 'data-d', String(target.day_no));
      if (!card) return null;
      const segments = card.querySelectorAll<HTMLElement>('.mini[data-segment-id]');
      for (const segment of Array.from(segments)) {
        if (segment.getAttribute('data-segment-id') === target.segment_id) return segment;
      }
      return card;
    }
    case 'place':
      return findByAttr(host, 'data-place-key', target.key);
    default:
      return null;
  }
}

/** 定位到折叠内容时展开对应 `<details>`。 */
function openTargetDetails(element: HTMLElement, target: DiffTarget): void {
  if (target.kind === 'segment' && target.openDetails) {
    const details =
      element.querySelector<HTMLDetailsElement>('details[data-segment-details]') ??
      element.closest<HTMLDetailsElement>('details');
    if (details) details.open = true;
  }
  if (target.kind === 'place' && target.openDetails) {
    const details =
      element.querySelector<HTMLDetailsElement>('details[data-place-details]') ??
      element.closest<HTMLDetailsElement>('details');
    if (details) details.open = true;
  }
}

/** 清除旧高亮并高亮目标；需要时滚动一次。 */
function markTarget(host: HTMLElement, element: HTMLElement | null, scroll: boolean): void {
  host.querySelectorAll(`.${SELECTED_CLASS}`).forEach((node) => node.classList.remove(SELECTED_CLASS));
  if (!element) return;
  element.classList.add(SELECTED_CLASS);
  if (scroll) element.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
}

/** 查找最近的纵向滚动容器（草稿 / 确认页自身就是滚动容器）。 */
function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return current;
    current = current.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

/** 滚动容器可视区域顶部（文档滚动时以视口顶部为 0）。 */
function scrollContainerTop(container: HTMLElement): number {
  if (container === document.scrollingElement) return 0;
  return container.getBoundingClientRect().top;
}

/** 目标是否位于滚动容器当前可视区域内。 */
function isVisibleInContainer(element: HTMLElement, container: HTMLElement): boolean {
  const containerRect = container.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  return rect.bottom > containerRect.top && rect.top < containerRect.bottom;
}

/** 用户切换改前 / 改后时暂存的滚动锚点。 */
interface PendingViewScroll {
  /** 目标查看侧（改前需等按需加载完成后面板才真正出现）。 */
  targetView: 'before' | 'after';
  container: HTMLElement;
  scrollTop: number;
  /** 切换前视口内可见的语义目标；新一侧存在同目标时按它对齐。 */
  anchor: { kind: 'target'; target: DiffTarget } | { kind: 'day'; day: number } | null;
  /** 锚点元素相对滚动容器可视区域顶部的位置。 */
  anchorTop: number;
}

/** 捕获切换前的滚动位置与可见锚点；新一侧渲染完成后据此恢复，避免回到顶部。 */
function captureViewScroll(
  host: HTMLElement,
  targetView: 'before' | 'after',
  currentSide: 'before' | 'after',
  jumpTargets: DiffTargets | null,
  activeDay: number | null,
): PendingViewScroll | null {
  const container = findScrollContainer(host);
  if (!container) return null;
  const pending: PendingViewScroll = {
    targetView,
    container,
    scrollTop: container.scrollTop,
    anchor: null,
    anchorTop: 0,
  };
  if (jumpTargets) {
    const target = jumpTargets[currentSide];
    const element = target ? resolveTargetElement(host, target) : null;
    if (target && element && isVisibleInContainer(element, container)) {
      pending.anchor = { kind: 'target', target };
      pending.anchorTop = element.getBoundingClientRect().top - scrollContainerTop(container);
    }
    return pending;
  }
  if (activeDay !== null) {
    const element = findByAttr(host, 'data-d', String(activeDay));
    if (element && isVisibleInContainer(element, container)) {
      pending.anchor = { kind: 'day', day: activeDay };
      pending.anchorTop = element.getBoundingClientRect().top - scrollContainerTop(container);
    }
  }
  return pending;
}

/** 草稿用只读行程视图（共享渲染器静态模式）。 */
export function DraftItineraryView({
  payload,
  beforePayload,
  beforeLabel,
  showCompare,
  compareTarget = 'base',
  onCompareTargetChange,
  baseAvailable = true,
  loadingBefore = false,
  beforeError = null,
  missingBeforeText = '改前版本暂不可用，只能查看改后内容。',
  onRequestBefore,
  onRetryBefore,
  changedDayNos = [],
  activeDay,
  focusKey = 0,
  onActiveDayChange,
  jumpTargets = null,
  jumpKey = 0,
  resetKey = '',
  onSaveCoords,
  onClearCoords,
  coordsError = null,
  onCoordPickStart,
  readOnlyCoords = false,
}: DraftItineraryViewProps): JSX.Element {
  const [view, setView] = useState<'after' | 'before'>('after');
  const viewSlideClass = useTabSlide(view, ['after', 'before']);
  /** 是否在卡片上显示坐标图标（可编辑回调或显式只读态任一开启）。 */
  const hasCoordOverlay =
    Boolean(onSaveCoords) || Boolean(onClearCoords) || Boolean(onCoordPickStart) || readOnlyCoords;
  /** 改后（当前草稿）侧：可编辑时传保存回调，只读时只显示状态图标。 */
  const afterCoordProps: {
    onSaveCoords?: (placeKey: string, point: { lat: number; lng: number }) => void | boolean | Promise<void | boolean>;
    onClearCoords?: (placeKey: string) => void | boolean | Promise<void | boolean>;
    coordsError?: string | null;
    onCoordPickStart?: () => void;
    readOnlyCoords?: boolean;
  } =
    onSaveCoords && !readOnlyCoords
      ? {
          onSaveCoords,
          ...(onClearCoords ? { onClearCoords } : {}),
          coordsError,
          ...(onCoordPickStart ? { onCoordPickStart } : {}),
        }
      : hasCoordOverlay
        ? { readOnlyCoords: true }
        : {};
  /** 改前（基准 / 当前生效版本）侧只读：只显示状态图标，不提供编辑。 */
  const beforeCoordProps: { readOnlyCoords?: boolean } = hasCoordOverlay
    ? { readOnlyCoords: true }
    : {};
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** 用户手动切换改前 / 改后时的滚动锚点，等目标面板内容就绪后恢复一次。 */
  const pendingViewScrollRef = useRef<PendingViewScroll | null>(null);
  /** 已处理过的天胶囊定位序号；仅当它变化时才滚动，视图切换/加载完成只恢复高亮。 */
  const lastScrolledFocusRef = useRef<number | null>(null);
  /** 已处理过的精确跳转序号与目标；切换改前改后时用于恢复同位置高亮。 */
  const lastJumpKeyRef = useRef<number | null>(null);
  const lastJumpTargetsRef = useRef<DiffTargets | null>(null);
  const beforeAttemptedForJumpRef = useRef<number | null>(null);
  const lastResetKeyRef = useRef(resetKey);
  const canShowBeforeTab = showCompare;
  const showingBefore = view === 'before' && canShowBeforeTab;
  const beforeReady = Boolean(beforePayload);

  // 换草稿时回到「改后」；仅切换对比基准（v5 ↔ v7）时保留当前查看侧并按需重新加载改前。
  useEffect(() => {
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    setView('after');
    lastScrolledFocusRef.current = null;
    lastJumpKeyRef.current = null;
    lastJumpTargetsRef.current = null;
    beforeAttemptedForJumpRef.current = null;
    pendingViewScrollRef.current = null;
  }, [resetKey]);

  /**
   * 用户切换改前 / 改后后恢复阅读位置：
   * - 在浏览器绘制前（useLayoutEffect）执行：此时新一侧的红色正文已由 TripSurface 同步写入；
   * - 旧一侧可见的定位目标在新一侧仍存在时，把它对到切换前相同的视口位置（版本间内容高度变化也不会错位）；
   * - 目标不在新一侧时退回切换前的滚动偏移，至少不会跳回页面顶部。
   */
  useLayoutEffect(() => {
    const pending = pendingViewScrollRef.current;
    if (!pending) return;
    if (pending.targetView === 'before') {
      if (!showingBefore || !beforeReady) return;
    } else if (showingBefore) {
      return;
    }
    pendingViewScrollRef.current = null;
    const host = bodyRef.current;
    const container = pending.container;
    if (!host || !container.isConnected) return;
    if (pending.anchor) {
      const element =
        pending.anchor.kind === 'target'
          ? resolveTargetElement(host, pending.anchor.target)
          : findByAttr(host, 'data-d', String(pending.anchor.day));
      if (element) {
        const nextTop = element.getBoundingClientRect().top - scrollContainerTop(container);
        container.scrollTop += nextTop - pending.anchorTop;
        return;
      }
    }
    container.scrollTop = pending.scrollTop;
  }, [showingBefore, beforeReady, beforePayload, payload]);

  useEffect(() => {
    if (!canShowBeforeTab && view === 'before') setView('after');
  }, [canShowBeforeTab, view]);

  const days = Array.isArray(payload.days) ? payload.days : [];
  const viewedDays =
    showingBefore && beforePayload && Array.isArray(beforePayload.days) ? beforePayload.days : days;
  const changedSet = new Set(changedDayNos ?? []);

  /**
   * 精确位置跳转（交通段 / 地点详情 / 预算 / 住宿 / 提醒 / 某天某时段）：
   * - 当前查看侧有目标就留在当前侧；没有则自动切到有目标的一侧（必要时等待改前加载）；
   * - 落在折叠内容时自动展开并高亮；
   * - 用户随后手动切换改前改后时，在新一侧恢复同一语义目标的高亮，但不重复滚动。
   */
  useEffect(() => {
    const host = bodyRef.current;
    if (!host || !jumpTargets) return;
    const currentSide: 'after' | 'before' = showingBefore ? 'before' : 'after';
    if (lastJumpKeyRef.current !== jumpKey) {
      // 新的定位请求优先于尚未完成的手动视图切换滚动恢复。
      pendingViewScrollRef.current = null;
      let preferred: 'after' | 'before' | null = null;
      if (currentSide === 'after') {
        preferred = jumpTargets.after ? 'after' : canShowBeforeTab && jumpTargets.before ? 'before' : null;
      } else {
        preferred = jumpTargets.before ? 'before' : jumpTargets.after ? 'after' : null;
      }
      if (!preferred) return;
      // 改前只尝试过一次且未加载成功（版本缺失 / 读取失败）：用户手动切回改后时放弃这次仅改前存在的定位，
      // 不能把用户反复弹回空白改前视图。
      if (
        preferred === 'before' &&
        currentSide === 'after' &&
        !beforeReady &&
        !loadingBefore &&
        beforeAttemptedForJumpRef.current === jumpKey
      ) {
        lastJumpKeyRef.current = jumpKey;
        lastJumpTargetsRef.current = null;
        markTarget(host, null, false);
        return;
      }
      if (preferred !== currentSide) {
        setView(preferred);
        if (preferred === 'before') {
          beforeAttemptedForJumpRef.current = jumpKey;
          onRequestBefore?.();
        }
        return;
      }
      if (preferred === 'before' && !beforeReady) return;
      const target = jumpTargets[preferred];
      lastJumpKeyRef.current = jumpKey;
      lastJumpTargetsRef.current = jumpTargets;
      if (!target) return;
      const element = resolveTargetElement(host, target);
      if (!element) {
        markTarget(host, null, false);
        return;
      }
      openTargetDetails(element, target);
      markTarget(host, element, true);
      return;
    }
    // 同一跳转请求下切换了改前 / 改后或内容刷新：只恢复高亮，不重复滚动。
    lastJumpTargetsRef.current = jumpTargets;
    const target = jumpTargets[currentSide];
    const element = target ? resolveTargetElement(host, target) : null;
    if (target && element) openTargetDetails(element, target);
    markTarget(host, element, false);
  }, [
    jumpKey,
    jumpTargets,
    showingBefore,
    beforeReady,
    beforePayload,
    payload,
    canShowBeforeTab,
    loadingBefore,
    onRequestBefore,
  ]);

  /**
   * 天胶囊定位：
   * - 只有 focusKey 变化（用户明确点了某天）才滚动一次到目标天；
   * - 视图 / 内容变化后只恢复高亮，不滚动。
   */
  useEffect(() => {
    const host = bodyRef.current;
    if (!host || jumpTargets) return;
    if (activeDay === null) {
      markTarget(host, null, false);
      return;
    }
    const target = findByAttr(host, 'data-d', String(activeDay));
    const shouldScroll = lastScrolledFocusRef.current !== focusKey;
    if (shouldScroll) lastScrolledFocusRef.current = focusKey;
    markTarget(host, target, shouldScroll);
  }, [activeDay, focusKey, showingBefore, beforeReady, beforePayload, payload, jumpTargets]);

  const switchView = (nextView: 'after' | 'before'): void => {
    if (view === nextView) return;
    const host = bodyRef.current;
    if (host) {
      const currentSide: 'after' | 'before' = showingBefore && beforeReady ? 'before' : 'after';
      pendingViewScrollRef.current = captureViewScroll(host, nextView, currentSide, jumpTargets, activeDay);
    }
    setView(nextView);
  };

  const handleAfter = (): void => {
    switchView('after');
  };

  const handleBefore = (): void => {
    switchView('before');
    onRequestBefore?.();
  };

  const viewingBefore = view === 'before';
  const beforeStatusName = beforeLabel.replace(/^(?:改前|当前)\s*/, '');
  const statusText = viewingBefore
    ? `正在查看 ${beforeStatusName || '创建时行程'}`
    : '正在查看改后（待应用草稿）';
  const selectTarget = (target: 'base' | 'current'): void => {
    if (target === 'current' && compareTarget === 'current' && viewingBefore) return;
    if (target === 'base' && (compareTarget === 'base' || !baseAvailable)) {
      if (!viewingBefore) handleBefore();
      else if (!baseAvailable && compareTarget === 'base') return;
      return;
    }
    if (target === compareTarget) {
      if (!viewingBefore) handleBefore();
      return;
    }
    if (view !== 'before') switchView('before');
    onCompareTargetChange?.(target);
    onRequestBefore?.();
  };

  return (
    <section
      className={
        viewingBefore
          ? 'ta-preview-pane ta-itinerary-view ta-itinerary-view--before'
          : 'ta-preview-pane ta-itinerary-view ta-itinerary-view--after'
      }
      data-testid="preview-pane"
      data-view={view}
    >
      {canShowBeforeTab || viewedDays.length > 0 ? (
        <div className="ta-itinerary-nav" data-testid="preview-nav">
          {canShowBeforeTab ? (
            <div className="ta-itinerary-toolbar" data-testid="preview-view-toolbar">
              <span className="ta-sr-only" data-testid="preview-view-status" aria-live="polite">
                {statusText}
              </span>
              <SlidingTabList
                activeKey={view === 'after' ? 'after' : compareTarget}
                className="ta-segmented"
                role="tablist"
                aria-label="逐日对比视图"
                radius={999}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'after'}
                  data-testid="preview-view-after"
                  onClick={handleAfter}
                  className={view === 'after' ? 'ta-segmented__btn ta-segmented__btn--on' : 'ta-segmented__btn'}
                >
                  草稿
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'before' && compareTarget === 'base'}
                  data-testid="preview-view-before"
                  disabled={!baseAvailable}
                  onClick={() => selectTarget('base')}
                  className={
                    view === 'before' && compareTarget === 'base'
                      ? 'ta-segmented__btn ta-segmented__btn--on'
                      : 'ta-segmented__btn'
                  }
                >
                  创建时行程
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'before' && compareTarget === 'current'}
                  data-testid="preview-view-current"
                  onClick={() => selectTarget('current')}
                  className={
                    view === 'before' && compareTarget === 'current'
                      ? 'ta-segmented__btn ta-segmented__btn--on'
                      : 'ta-segmented__btn'
                  }
                >
                  当前行程
                </button>
              </SlidingTabList>
            </div>
          ) : null}

          {viewedDays.length > 0 ? (
            <div className="ta-day-filter" data-testid="preview-day-nav">
              <div className="ta-day-filter__chips">
                {viewedDays.map((day) => (
                  <button
                    key={day.day_no}
                    type="button"
                    data-testid={`day-jump-${day.day_no}`}
                    title={typeof day.date === 'string' && day.date ? day.date : undefined}
                    aria-pressed={activeDay === day.day_no}
                    className={activeDay === day.day_no ? 'ta-day-chip ta-day-chip--on' : 'ta-day-chip'}
                    onClick={() => {
                      pendingViewScrollRef.current = null;
                      onActiveDayChange(day.day_no);
                    }}
                  >
                    D{day.day_no}
                    {changedSet.has(day.day_no) ? <span className="ta-change-dot" aria-label="有改动" /> : null}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div ref={bodyRef} className="ta-itinerary-days ta-preview-body" data-testid="preview-body">
        {!showingBefore || !beforeReady ? (
          <div
            data-testid="preview-after"
            className={showingBefore ? undefined : viewSlideClass}
            style={showingBefore ? { visibility: 'hidden' } : undefined}
            aria-hidden={showingBefore ? true : undefined}
          >
            <DocHead data={payload} />
            <TripSurface
              data={payload}
              layout="embedded"
              enableMap={false}
              showMapArea={false}
              mode="static"
              {...afterCoordProps}
            />
          </div>
        ) : null}
        {showingBefore && beforeReady && beforePayload ? (
          <div data-testid="preview-before" className={viewSlideClass}>
            <DocHead data={beforePayload} />
            <TripSurface
              data={beforePayload}
              layout="embedded"
              enableMap={false}
              showMapArea={false}
              mode="static"
              {...beforeCoordProps}
            />
          </div>
        ) : null}
        {showingBefore && !beforeReady ? (
          <div className="ta-itinerary-overlay">
            {loadingBefore ? (
              <div
                className="ta-muted ta-small ta-itinerary-placeholder ta-itinerary-placeholder--overlay"
                data-testid="preview-before-loading"
              >
                正在读取当前版本内容…
              </div>
            ) : beforeError ? (
              <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="preview-before-error">
                <div className="ta-notice__body">{beforeError}</div>
                {onRetryBefore ? (
                  <div className="ta-notice__actions">
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={onRetryBefore}
                      data-testid="preview-before-retry"
                    >
                      重试读取
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div
                className="ta-muted ta-small ta-itinerary-placeholder ta-itinerary-placeholder--overlay"
                data-testid="preview-before-missing"
              >
                {missingBeforeText}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default DraftItineraryView;
