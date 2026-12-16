/**
 * 草稿预览区。
 * ---------------------------------------------------------------
 * 行程内容全部由同源 `TripSurface` 渲染（唯一实现）。提供「改后 / 改前」切换与按天定位，
 * 点击改动天或清单里的某一天时，滚动到对应 `article.daycard` 并持续高亮（`.ta-draft-changed`）。
 * 首版草稿没有“改前”，只展示改后内容。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { renderTripDocumentHtml } from '../lib/tripRender.js';
import { TripSurface } from './TripSurface.js';
import { SandboxPreview } from './SandboxPreview.js';
import type { TripData } from '@tripatlas/shared/types';

/** 预览视图。 */
type ViewMode = 'after' | 'before';

/** 高亮元素的类名（样式在 global.css，用 outline 呈现，不改变布局）。 */
const CHANGED_CLASS = 'ta-draft-changed';

/** 预览区属性。 */
export interface DraftPreviewProps {
  /** 改后内容（草稿）。 */
  payload: TripData;
  /** 改前内容（基准版本或当前版本）；首版 / 基准缺失时为 null。 */
  beforePayload: TripData | null;
  /** 改前视图的说明，如「改前 v5」或「当前 v7」。 */
  beforeLabel: string;
  /** 是否允许切换改前/改后。 */
  showCompare: boolean;
  /** 是否首版草稿（首版没有改前，文案与普通更新不同）。 */
  isFirstVersion: boolean;
  /** 非首版但没有改前内容时的说明（如基准版本被删除 / 当前版本暂不可用）。 */
  missingBeforeText?: string;
  /** 有改动的天（用于天导航上的标记）。 */
  changedDayNos: readonly number[];
  /** 当前聚焦的天。 */
  activeDay: number | null;
  /** 每次用户点击定位时递增，保证重复点击同一天也会重新滚动高亮。 */
  focusKey?: number;
  /** 聚焦天变化（用户点击天导航）。 */
  onActiveDayChange: (dayNo: number) => void;
}

/** 草稿预览区。 */
export function DraftPreview({
  payload,
  beforePayload,
  beforeLabel,
  showCompare,
  isFirstVersion,
  missingBeforeText = '改前版本暂不可用，只能查看改后内容。',
  changedDayNos,
  activeDay,
  focusKey = 0,
  onActiveDayChange,
}: DraftPreviewProps): JSX.Element {
  const [view, setView] = useState<ViewMode>('after');
  const [showRaw, setShowRaw] = useState(false);
  const afterHostRef = useRef<HTMLDivElement>(null);
  const baseHostRef = useRef<HTMLDivElement>(null);

  const canCompare = showCompare && beforePayload !== null;
  const effectiveView: ViewMode = canCompare ? view : 'after';

  /** 切回首版或基准消失时自动回到改后。 */
  useEffect(() => {
    if (!canCompare && view === 'before') setView('after');
  }, [canCompare, view]);

  const rawHtml = useMemo(() => renderTripDocumentHtml(payload), [payload]);

  /** 聚焦某一天：滚动到对应 daycard 并保持高亮。 */
  useEffect(() => {
    if (activeDay === null) return;
    const host = effectiveView === 'before' ? baseHostRef.current : afterHostRef.current;
    if (!host) return;
    const allHosts = [afterHostRef.current, baseHostRef.current].filter(
      (item): item is HTMLDivElement => item !== null,
    );
    for (const item of allHosts) {
      item.querySelectorAll(`.${CHANGED_CLASS}`).forEach((node) => node.classList.remove(CHANGED_CLASS));
    }
    const node = host.querySelector<HTMLElement>(`article.daycard[data-d="${activeDay}"]`);
    if (!node) return;
    node.classList.add(CHANGED_CLASS);
    node.scrollIntoView?.({ block: 'start' });
  }, [activeDay, focusKey, effectiveView, payload, beforePayload]);

  const days = Array.isArray(payload.days) ? payload.days : [];
  const changedSet = new Set(changedDayNos);

  return (
    <section className="ta-preview-pane" data-testid="preview-pane">
      <div className="ta-preview-toolbar">
        <div className="ta-preview-toolbar__views" role="tablist" aria-label="预览视图">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveView === 'after'}
            data-testid="preview-view-after"
            onClick={() => setView('after')}
            className={effectiveView === 'after' ? 'ta-chip ta-chip--on' : 'ta-chip'}
          >
            改后
          </button>
          {canCompare ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveView === 'before'}
              data-testid="preview-view-before"
              onClick={() => setView('before')}
              className={effectiveView === 'before' ? 'ta-chip ta-chip--on' : 'ta-chip'}
            >
              {beforeLabel}
            </button>
          ) : null}
        </div>
        {!showCompare && beforePayload === null ? (
          <span className="ta-muted ta-small">
            {isFirstVersion ? '首版内容，仅展示这份行程' : missingBeforeText}
          </span>
        ) : null}
      </div>

      {days.length > 0 ? (
        <div className="ta-preview-days" data-testid="preview-day-nav">
          <span className="ta-muted ta-small">定位到：</span>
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

      <div className="ta-preview-body" data-testid="preview-body">
        {effectiveView === 'after' ? (
          <div data-testid="preview-after" style={{ height: '100%' }}>
            <TripSurface
              data={payload}
              hostRef={afterHostRef}
              layout="embedded"
              height="100%"
              enableMap={false}
            />
          </div>
        ) : null}
        {effectiveView === 'before' && beforePayload ? (
          <div data-testid="preview-before" style={{ height: '100%' }}>
            <TripSurface
              data={beforePayload}
              hostRef={baseHostRef}
              layout="embedded"
              height="100%"
              enableMap={false}
            />
          </div>
        ) : null}
      </div>

      <div style={{ marginTop: 8 }}>
        <button
          type="button"
          data-testid="preview-toggle-raw"
          onClick={() => setShowRaw((prev) => !prev)}
          className="ta-chip"
        >
          {showRaw ? '收起导出原文' : '查看导出原文'}
        </button>
        {showRaw ? (
          <SandboxPreview html={rawHtml} title="导出原文（脚本已禁用）" height={480} />
        ) : null}
      </div>
    </section>
  );
}

export default DraftPreview;
