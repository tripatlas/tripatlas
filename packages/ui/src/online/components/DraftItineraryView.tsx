/**
 * 草稿用的只读行程视图。
 * ---------------------------------------------------------------
 * 行程正文由共享包渲染器产出，经 `TripSurface` 的静态只读模式挂载：
 * - 只挂载共享渲染器的 HTML / CSS，不启动运行时脚本、监听与地图；
 * - 整页单滚动，按天胶囊只负责定位并高亮目标天，不隐藏其它天；
 * - 只有用户明确点「日期胶囊 / 看行程」时才滚动，切换改前改后或加载内容都不跳；
 * - 本组件只负责视图切换、天导航、标题摘要与高亮，不重画任何行程正文。
 */
import { useEffect, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import type { TripData } from '@tripatlas/core/types';
import { TripSurface } from './TripSurface.js';

/** 选中日的高亮类名（样式见 global.css，用 outline 呈现，不改变布局）。 */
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
  /** 每次用户点击定位时递增，保证重复点击同一天也会重新滚动高亮。 */
  focusKey?: number;
  /** 定位日期变化（用户点击天胶囊）。 */
  onActiveDayChange: (dayNo: number | null) => void;
}

/** 文档标题区；改前改后使用同一套结构，切换时不会因为高度差导致页面跳动。 */
function DocHead({ data }: { data: TripData }): JSX.Element {
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '';
  const subtitle = typeof data.subtitle === 'string' ? data.subtitle.trim() : '';
  const dates = [data.meta?.date_from, data.meta?.date_to].filter(Boolean).join(' – ');
  return (
    <header className="ta-itinerary-doc__head">
      {title ? <b className="ta-itinerary-doc__title">{title}</b> : null}
      {subtitle ? <span className="ta-small ta-muted">{subtitle}</span> : null}
      {dates ? <span className="ta-small ta-muted">{dates}</span> : null}
    </header>
  );
}

/** 草稿用只读行程视图（共享渲染器静态模式）。 */
export function DraftItineraryView({
  payload,
  beforePayload,
  beforeLabel,
  showCompare,
  loadingBefore = false,
  beforeError = null,
  missingBeforeText = '改前版本暂不可用，只能查看改后内容。',
  onRequestBefore,
  onRetryBefore,
  changedDayNos = [],
  activeDay,
  focusKey = 0,
  onActiveDayChange,
}: DraftItineraryViewProps): JSX.Element {
  const [view, setView] = useState<'after' | 'before'>('after');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** 已处理过的定位请求序号；仅当它变化时才滚动，视图切换/加载完成只恢复高亮。 */
  const lastScrolledFocusRef = useRef<number | null>(null);
  const canShowBeforeTab = showCompare;
  const showingBefore = view === 'before' && canShowBeforeTab;
  const beforeReady = Boolean(beforePayload);

  useEffect(() => {
    if (!canShowBeforeTab && view === 'before') setView('after');
  }, [canShowBeforeTab, view]);

  const days = Array.isArray(payload.days) ? payload.days : [];
  const viewedDays =
    showingBefore && beforePayload && Array.isArray(beforePayload.days) ? beforePayload.days : days;
  const changedSet = new Set(changedDayNos ?? []);

  /**
   * 高亮与滚动：
   * - 任何视图 / 内容变化后都只恢复高亮，不滚动；
   * - 只有 focusKey 变化（用户明确点了某天）才滚动一次到目标天。
   */
  useEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    host.querySelectorAll(`.${SELECTED_CLASS}`).forEach((node) => node.classList.remove(SELECTED_CLASS));
    if (activeDay === null) return;
    const target = host.querySelector<HTMLElement>(`article.daycard[data-d="${activeDay}"]`);
    if (!target) return;
    target.classList.add(SELECTED_CLASS);
    if (lastScrolledFocusRef.current === focusKey) return;
    lastScrolledFocusRef.current = focusKey;
    target.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [activeDay, focusKey, showingBefore, beforeReady, beforePayload, payload]);

  const handleBefore = (): void => {
    setView('before');
    onRequestBefore?.();
  };

  return (
    <section className="ta-preview-pane ta-itinerary-view" data-testid="preview-pane">
      {canShowBeforeTab ? (
        <div className="ta-itinerary-toolbar">
          <div className="ta-segmented" role="tablist" aria-label="行程版本视图">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'after'}
              data-testid="preview-view-after"
              onClick={() => setView('after')}
              className={view === 'after' ? 'ta-segmented__btn ta-segmented__btn--on' : 'ta-segmented__btn'}
            >
              改后
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'before'}
              data-testid="preview-view-before"
              onClick={handleBefore}
              className={view === 'before' ? 'ta-segmented__btn ta-segmented__btn--on' : 'ta-segmented__btn'}
            >
              {beforeLabel}
            </button>
          </div>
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
                onClick={() => onActiveDayChange(day.day_no)}
              >
                D{day.day_no}
                {changedSet.has(day.day_no) ? <span className="ta-change-dot" aria-label="有改动" /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div ref={bodyRef} className="ta-itinerary-days ta-preview-body" data-testid="preview-body">
        {!showingBefore || !beforeReady ? (
          <div
            data-testid="preview-after"
            style={showingBefore ? { visibility: 'hidden' } : undefined}
            aria-hidden={showingBefore ? true : undefined}
          >
            <DocHead data={payload} />
            <TripSurface data={payload} layout="embedded" enableMap={false} showMapArea={false} mode="static" />
          </div>
        ) : null}
        {showingBefore && beforeReady && beforePayload ? (
          <div data-testid="preview-before">
            <DocHead data={beforePayload} />
            <TripSurface
              data={beforePayload}
              layout="embedded"
              enableMap={false}
              showMapArea={false}
              mode="static"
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
                正在读取改前内容…
              </div>
            ) : beforeError ? (
              <div className="ta-notice ta-notice--danger" data-testid="preview-before-error">
                {beforeError}
                {onRetryBefore ? (
                  <Button size="small" sx={{ ml: 1 }} onClick={onRetryBefore} data-testid="preview-before-retry">
                    重试
                  </Button>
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
