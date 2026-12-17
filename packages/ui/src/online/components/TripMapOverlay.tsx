/**
 * 全屏地图浮层（窄屏行程专用）。
 * ---------------------------------------------------------------
 * - 复用 `MapView`（在线地图失败 / 无凭证时同一套示意图降级与重试）；
 * - 底部悬浮跳转面板按日卡片顺序列出交通段与景点，点条目光标聚焦，
 *   地图点选地点时列表同步高亮并滚动到对应条目；
 * - 关闭按钮 / Esc / 手机返回键（浮层压入一条历史记录）都可退出浮层。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  mapDirectory,
  type MapDirectoryEntry,
  type MapPayload,
} from '@tripatlas/core/renderer';
import type { PlaceCard } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core/types';
import { MapView } from './MapView.js';

/** 浮层筛选条件（与渲染器筛选态 / 地图筛选共用字段）。 */
export interface TripMapOverlayFilter {
  day_no?: number;
  cost_day_no?: number;
  category?: string;
  days?: number[];
}

/** 全屏地图浮层属性。 */
export interface TripMapOverlayProps {
  data: TripData;
  payload: MapPayload;
  filter: TripMapOverlayFilter;
  focusKeys: string[];
  empty: boolean;
  spotKey: string;
  segmentKeys: string[];
  placeCard?: PlaceCard;
  enableMap: boolean;
  onClose: () => void;
  onSelectPlace: (key: string) => void;
  onSelectSegment: (fromKey: string, toKey: string) => void;
  onClearSpot: () => void;
}

interface DirectoryGroup {
  day_no: number;
  entries: MapDirectoryEntry[];
}

/** 与地图一致的「当前条目」判定（单点优先于路段聚焦）。 */
function isEntryActive(
  entry: MapDirectoryEntry,
  spotKey: string,
  segmentKeys: string[],
): boolean {
  if (entry.kind === 'spot') return spotKey !== '' && spotKey === entry.place_key;
  if (spotKey !== '' || segmentKeys.length < 2) return false;
  // 起终点按交通段自身方向比较：同一天往返（A→B 与 B→A）只高亮被点的那一条。
  return segmentKeys[0] === entry.from_key && segmentKeys[1] === entry.to_key;
}

/** 全屏地图浮层。 */
export function TripMapOverlay({
  data,
  payload,
  filter,
  focusKeys,
  empty,
  spotKey,
  segmentKeys,
  placeCard,
  enableMap,
  onClose,
  onSelectPlace,
  onSelectSegment,
  onClearSpot,
}: TripMapOverlayProps): JSX.Element | null {
  const [collapsed, setCollapsed] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pushedRef = useRef(false);

  /** 列表数据与当前筛选一致，顺序与日卡片一致。 */
  const entries = useMemo(() => mapDirectory(data, filter), [data, filter]);

  const groups = useMemo<DirectoryGroup[]>(() => {
    const out: DirectoryGroup[] = [];
    for (const entry of entries) {
      const last = out[out.length - 1];
      if (last && last.day_no === entry.day_no) last.entries.push(entry);
      else out.push({ day_no: entry.day_no, entries: [entry] });
    }
    return out;
  }, [entries]);

  /**
   * 关闭请求：优先回退为浮层压入的历史记录（popstate 监听负责真正关闭），
   * 这样手机返回键、关闭按钮与 Esc 走同一条退出路径。
   */
  const requestClose = useCallback((): void => {
    if (typeof window === 'undefined') {
      onCloseRef.current();
      return;
    }
    if (pushedRef.current) {
      window.history.back();
      return;
    }
    onCloseRef.current();
  }, []);

  /** 浮层打开期间：压入历史记录、监听返回键与 Esc。 */
  useEffect(() => {
    const onPopState = (): void => {
      if (!pushedRef.current) return;
      pushedRef.current = false;
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (pushedRef.current) {
        window.history.back();
      } else {
        onCloseRef.current();
      }
    };
    try {
      const current = window.history.state as { __taMapOverlay?: boolean } | null;
      if (current?.__taMapOverlay === true) {
        // 开发态严格模式会重复执行挂载效果：复用已压入的记录，避免叠出多条历史。
        pushedRef.current = true;
      } else if (typeof window.history?.pushState === 'function') {
        window.history.pushState(
          { ...(window.history.state ?? {}), __taMapOverlay: true },
          '',
        );
        pushedRef.current = true;
      }
    } catch {
      pushedRef.current = false;
    }
    window.addEventListener('popstate', onPopState);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('keydown', onKeyDown);
      // 路由切换等外部卸载不主动 back，避免覆盖用户刚发生的导航。
      pushedRef.current = false;
    };
  }, []);

  /** 地图与列表双向同步：当前条目滚入列表可视区。 */
  useEffect(() => {
    if (collapsed) return;
    const body = bodyRef.current;
    if (!body) return;
    const active = body.querySelector<HTMLElement>('[data-active="true"]');
    if (!active) return;
    if (typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [collapsed, spotKey, segmentKeys, entries]);

  if (typeof document === 'undefined') return null;

  const closeButton = (
    <button
      type="button"
      className="ta-map-overlay__close"
      data-testid="trip-map-close"
      aria-label="关闭地图"
      onClick={requestClose}
    >
      ✕
    </button>
  );

  const sheet = (
    <section
      className={`ta-map-sheet${collapsed ? ' is-collapsed' : ''}`}
      data-testid="trip-map-sheet"
      aria-label="行程跳转"
    >
      <button
        type="button"
        className="ta-map-sheet__handle"
        data-testid="trip-map-sheet-toggle"
        aria-expanded={!collapsed}
        aria-controls="trip-map-sheet-body"
        onClick={() => setCollapsed((value) => !value)}
      >
        <span className="ta-map-sheet__grip" aria-hidden="true" />
        <span className="ta-map-sheet__title">行程跳转</span>
        <span className="ta-map-sheet__count">{entries.length} 项</span>
        <span className="ta-map-sheet__toggle">{collapsed ? '展开' : '收起'}</span>
      </button>
      <div
        id="trip-map-sheet-body"
        ref={bodyRef}
        className="ta-map-sheet__body"
        data-testid="trip-map-directory"
        hidden={collapsed}
      >
        {groups.length === 0 ? (
          <p className="ta-map-sheet__empty">当前筛选下没有可跳转的条目</p>
        ) : (
          groups.map((group) => (
            <div className="ta-map-sheet__day" key={group.day_no}>
              <div className="ta-map-sheet__daytitle">第 {group.day_no} 天</div>
              {group.entries.map((entry) => {
                const active = isEntryActive(entry, spotKey, segmentKeys);
                return (
                  <button
                    key={`${group.day_no}:${entry.id}`}
                    type="button"
                    className={`ta-map-sheet__item${active ? ' is-active' : ''}`}
                    data-testid="map-directory-item"
                    data-entry-kind={entry.kind}
                    data-entry-day={group.day_no}
                    data-active={active ? 'true' : undefined}
                    disabled={!entry.has_coords}
                    aria-pressed={active}
                    onClick={() => {
                      if (!entry.has_coords) return;
                      if (entry.kind === 'spot') {
                        onSelectPlace(entry.place_key);
                      } else {
                        onSelectSegment(entry.from_key, entry.to_key);
                      }
                    }}
                  >
                    {entry.kind === 'segment' ? (
                      <span className="ta-map-sheet__tag">{entry.tag}</span>
                    ) : null}
                    <span className="ta-map-sheet__label">{entry.label}</span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </section>
  );

  return createPortal(
    <div
      className={`ta-map-overlay${collapsed ? ' is-collapsed' : ''}`}
      data-testid="trip-map-overlay"
      data-collapsed={collapsed ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-label="行程地图"
    >
      <div className="ta-map-overlay__stage">
        <MapView
          payload={payload}
          focusKeys={focusKeys}
          empty={empty}
          filter={filter}
          spotKey={spotKey}
          segmentKeys={segmentKeys}
          placeCard={placeCard}
          onClearSpot={onClearSpot}
          onSelectPlace={onSelectPlace}
          enableMap={enableMap}
        />
      </div>
      {closeButton}
      {sheet}
    </div>,
    document.body,
  );
}

export default TripMapOverlay;
