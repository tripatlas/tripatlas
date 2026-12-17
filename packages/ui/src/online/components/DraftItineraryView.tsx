/**
 * 草稿用的只读行程视图。
 * ---------------------------------------------------------------
 * 行程正文由共享包渲染器产出，经 `TripSurface` 的静态只读模式挂载：
 * - 只挂载共享渲染器的 HTML / CSS，不启动运行时脚本、监听与地图；
 * - 整页单滚动（外层不再套固定高度滚动盒），按天定位直接滚动页面；
 * - 本组件只负责视图切换、天导航、标题摘要与高亮，不重画任何行程正文。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import type { TripData } from '@tripatlas/core/types';
import { TripSurface } from './TripSurface.js';

/** 高亮元素的类名（样式见 global.css，用 outline 呈现，不改变布局）。 */
const CHANGED_CLASS = 'ta-draft-changed';

/** 在容器里给某一天加高亮并滚进视野。 */
function highlightDay(host: HTMLElement | null, dayNo: number): void {
  if (!host) return;
  host.querySelectorAll(`.${CHANGED_CLASS}`).forEach((node) => node.classList.remove(CHANGED_CLASS));
  const node = host.querySelector<HTMLElement>(`article.daycard[data-d="${dayNo}"]`);
  if (!node) return;
  node.classList.add(CHANGED_CLASS);
  node.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
}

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
  changedDayNos: readonly number[];
  /** 当前聚焦的天。 */
  activeDay: number | null;
  /** 每次用户点击定位时递增，保证重复点击同一天也会重新滚动高亮。 */
  focusKey?: number;
  /** 聚焦天变化（用户点击天导航）。 */
  onActiveDayChange: (dayNo: number) => void;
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
  changedDayNos,
  activeDay,
  focusKey = 0,
  onActiveDayChange,
}: DraftItineraryViewProps): JSX.Element {
  const [view, setView] = useState<'after' | 'before'>('after');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const canShowBeforeTab = showCompare;

  useEffect(() => {
    if (!canShowBeforeTab && view === 'before') setView('after');
  }, [canShowBeforeTab, view]);

  const showingBefore = view === 'before' && canShowBeforeTab;

  useEffect(() => {
    if (activeDay === null) return;
    if (showingBefore && !beforePayload) return;
    highlightDay(bodyRef.current, activeDay);
  }, [activeDay, focusKey, view, showingBefore, beforePayload, payload]);

  const days = Array.isArray(payload.days) ? payload.days : [];
  const changedSet = useMemo(() => new Set(changedDayNos), [changedDayNos]);
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : '';
  const subtitle = typeof payload.subtitle === 'string' ? payload.subtitle.trim() : '';
  const dates = [payload.meta?.date_from, payload.meta?.date_to].filter(Boolean).join(' – ');

  const handleBefore = (): void => {
    setView('before');
    onRequestBefore?.();
  };

  return (
    <section className="ta-preview-pane ta-itinerary-view" data-testid="preview-pane">
      <div className="ta-itinerary-toolbar">
        {canShowBeforeTab ? (
          <div className="ta-preview-toolbar__views" role="tablist" aria-label="行程视图">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'after'}
              data-testid="preview-view-after"
              onClick={() => setView('after')}
              className={view === 'after' ? 'ta-chip ta-chip--on' : 'ta-chip'}
            >
              改后
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'before'}
              data-testid="preview-view-before"
              onClick={handleBefore}
              className={view === 'before' ? 'ta-chip ta-chip--on' : 'ta-chip'}
            >
              {beforeLabel}
            </button>
          </div>
        ) : (
          <span className="ta-muted ta-small">{missingBeforeText}</span>
        )}
      </div>

      {days.length > 0 ? (
        <div className="ta-preview-days" data-testid="preview-day-nav">
          <span className="ta-muted ta-small">跳到：</span>
          {days.map((day) => (
            <button
              key={day.day_no}
              type="button"
              data-testid={`day-jump-${day.day_no}`}
              className={activeDay === day.day_no ? 'ta-chip ta-chip--on' : 'ta-chip'}
              onClick={() => onActiveDayChange(day.day_no)}
            >
              第 {day.day_no} 天
              {changedSet.has(day.day_no) ? <span className="ta-change-dot" aria-label="有改动" /> : null}
            </button>
          ))}
        </div>
      ) : null}

      <div ref={bodyRef} className="ta-itinerary-days ta-preview-body" data-testid="preview-body">
        {!showingBefore ? (
          <div data-testid="preview-after">
            <header className="ta-itinerary-doc__head">
              {title ? <b className="ta-itinerary-doc__title">{title}</b> : null}
              {subtitle ? <span className="ta-small ta-muted">{subtitle}</span> : null}
              {dates ? <span className="ta-small ta-muted">{dates}</span> : null}
            </header>
            <TripSurface data={payload} layout="embedded" enableMap={false} showMapArea={false} mode="static" />
          </div>
        ) : beforePayload ? (
          <div data-testid="preview-before">
            <TripSurface
              data={beforePayload}
              layout="embedded"
              enableMap={false}
              showMapArea={false}
              mode="static"
            />
          </div>
        ) : loadingBefore ? (
          <div className="ta-muted ta-small ta-itinerary-placeholder" data-testid="preview-before-loading">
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
          <div className="ta-muted ta-small ta-itinerary-placeholder" data-testid="preview-before-missing">
            {missingBeforeText}
          </div>
        )}
      </div>
    </section>
  );
}

export default DraftItineraryView;
