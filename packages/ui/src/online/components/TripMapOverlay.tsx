/**
 * 全屏地图浮层（窄屏行程专用）。
 * ---------------------------------------------------------------
 * - 复用 `MapView`（在线地图失败 / 无凭证时同一套示意图降级与重试）；
 * - 底部悬浮跳转面板按日卡片顺序列出交通段与景点，点条目光标聚焦，
 *   地图点选地点时列表同步高亮并滚动到对应条目；
 * - 每个条目右侧显示共享 `CoordinateStatus` 坐标图标（已有坐标为修改图标，
 *   缺失为灰色补全图标）；可编辑时点图标聚焦对应地点并进入地图拾取模式，
 *   拾取后的二次确认条显示在抽屉顶部（由宿主经 `pickBar` 传入）；
 * - 关闭按钮 / Esc / 手机返回键（浮层压入一条历史记录）都可退出浮层。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DayFilterChips } from './DayFilterChips.js';
import {
  mapDirectory,
  selectMapScope,
  type MapDataFilter,
  type MapDirectoryEntry,
  type MapPayload,
} from '@tripatlas/core/renderer';
import type { PlaceCard } from '@tripatlas/core/renderer';
import { DAY_SLOT_LABELS } from '@tripatlas/core/constants';
import type { DaySlotKey, TripData } from '@tripatlas/core/types';
import { itineraryStops, type StopRef } from './ItineraryMap';
import { MapView, type MapViewProps } from './MapView.js';
import { getHostPort } from '../host.js';
import { useCustomModal } from '../hooks/useCustomModal.js';
import { useEscapeLayer } from '../hooks/useEscapeLayer.js';
import type { LngLatPoint } from '../lib/mapAdapter.js';
import { CoordinateStatus } from './coords/CoordinateStatus.js';
import {
  resolveSegmentCoordinateTarget,
  resolveSpotCoordinateTarget,
  type CoordinatePickTargetInfo,
} from './coords/coordinateTargets.js';

/** 浮层筛选条件（与渲染器筛选态 / 地图筛选共用字段）。 */
export interface TripMapOverlayFilter extends MapDataFilter {
  cost_day_no?: number;
  category?: string;
}

/** 全屏地图浮层属性。 */
export interface TripMapOverlayProps extends Pick<MapViewProps, 'itineraryDays' | 'locatedStop' | 'onViewStop' | 'onReturnToTrip'> {
  data: TripData;
  payload: MapPayload;
  filter: TripMapOverlayFilter;
  focusKeys: string[];
  empty: boolean;
  onClearFilter?: () => void;
  spotKey: string;
  /** 当前选中的交通段 id（与目录条目 segment_id 对应）。 */
  activeSegmentId?: string;
  placeCard?: PlaceCard;
  enableMap: boolean;
  onClose: () => void;
  onSelectPlace: (key: string, dayNo?: number, nodeKey?: string) => void;
  onSelectSegment: (segmentId: string) => void;
  onClearSpot: () => void;
  /** 目录条目坐标图标可点击（可编辑时传入）：placeKey 与同一交通段的起终点 key。 */
  onPickCoords?: (placeKey: string, relatedKeys?: readonly string[]) => void;
  /** 地图拾取模式（坐标编辑）：点击 / 轻点地图回传坐标并显示临时标记。 */
  picking?: boolean;
  /** 拾取中的临时标记位置。 */
  pickMarker?: LngLatPoint | null;
  /** 拾取到坐标（GCJ-02）时回调。 */
  onPickPoint?: (point: LngLatPoint) => void;
  /** 地图无法拾取（降级 / 不支持）时回调，宿主回退手工输入。 */
  onPickUnavailable?: () => void;
  /** 抽屉顶部的坐标拾取确认条（由宿主渲染，与桌面端共用同一组件）。 */
  pickBar?: ReactNode;
  /** 抽屉滚动内容区顶部的附加内容（如坐标解析工具栏）。 */
  sheetIntro?: ReactNode;
  /** 抽屉滚动内容区底部的附加内容（如未列入日程的地点）。 */
  sheetFooter?: ReactNode;
  /** 为目录条目追加行内操作区（仅坐标工作台传入，预览模式不传）。 */
  renderEntryExtra?: (entry: MapDirectoryEntry) => ReactNode;
  /** 抽屉标题（默认行程跳转）。 */
  sheetTitle?: string;
  /** 测试 id 前缀（默认 trip-map，生成 `${prefix}-overlay/close/sheet/sheet-toggle/directory`）。 */
  testIdPrefix?: string;
  /** 桌面端改为右侧固定面板（地图占满左侧），窄屏仍为底部抽屉。 */
  desktopSide?: boolean;
  /** 是否允许折叠抽屉（默认 true；选点工作台固定展开便于连续操作）。 */
  collapsible?: boolean;
  /** 在浮层内提供「全部 + 各天」日期筛选（仅行程跳转启用；只影响浮层视图）。 */
  enableDayFilter?: boolean;
  /** 由某一天的地点按钮打开时，优先从来源日期进入浮层。 */
  initialDay?: number | null;
}

interface DirectorySlotGroup {
  slot?: DaySlotKey;
  entries: MapDirectoryEntry[];
}

interface DirectoryGroup {
  day_no: number;
  slotGroups: DirectorySlotGroup[];
}

const SLOT_ORDER: ReadonlyArray<DaySlotKey | undefined> = [
  'morning',
  'afternoon',
  'evening',
  undefined,
];

function slotLabel(slot: DaySlotKey | undefined): string {
  return slot ? DAY_SLOT_LABELS[slot] : '未分时段';
}

/** 与地图一致的「当前条目」判定（单点优先于路段聚焦；路段按段 id 唯一识别）。 */
function isEntryActive(
  entry: MapDirectoryEntry,
  spotKey: string,
  activeSegmentId: string,
): boolean {
  if (entry.kind === 'spot') return spotKey !== '' && spotKey === entry.place_key;
  if (spotKey !== '' || activeSegmentId === '') return false;
  return entry.segment_id === activeSegmentId;
}

/** 全屏地图浮层。 */
export function TripMapOverlay({
  itineraryDays, locatedStop, onViewStop, onReturnToTrip,
  data,
  payload,
  filter,
  focusKeys,
  empty,
  onClearFilter,
  spotKey,
  activeSegmentId = '',
  placeCard,
  enableMap,
  onClose,
  onSelectPlace,
  onSelectSegment,
  onClearSpot,
  onPickCoords,
  picking = false,
  pickMarker = null,
  onPickPoint,
  onPickUnavailable,
  pickBar = null,
  sheetIntro = null,
  sheetFooter = null,
  renderEntryExtra,
  sheetTitle = '行程跳转',
  testIdPrefix = 'trip-map',
  desktopSide = false,
  collapsible = true,
  enableDayFilter = false,
  initialDay,
}: TripMapOverlayProps): JSX.Element | null {
  const [selected, setSelected] = useState<StopRef>();
  const [preview, setPreview] = useState<StopRef>();
  const [collapsed, setCollapsed] = useState(false);
  const effectiveCollapsed = collapsible && collapsed;
  /** 浮层独立日筛仅在行程模式生效。外层日期变化后，未再选过时继承最新外层日期。 */
  const [localDay, setLocalDay] = useState<{ day: number; source: number } | null>(() =>
    enableDayFilter && initialDay != null ? { day: initialDay, source: filter.day_no ?? 0 } : null,
  );
  const sourceDay = filter.day_no ?? 0;
  const dayFilter = localDay?.source === sourceDay ? localDay.day : sourceDay;
  const itinerary = picking ? undefined : itineraryDays;
  const pinned = itinerary ? locatedStop ?? selected : selected ?? locatedStop;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pushedRef = useRef(false);

  /** 预算范围优先；行程浮层日期不回写行程页日期。 */
  const effectiveFilter: TripMapOverlayFilter = useMemo(() => {
    if (!enableDayFilter || Array.isArray(filter.days)) return filter;
    return dayFilter > 0 ? { day_no: dayFilter } : {};
  }, [enableDayFilter, filter, dayFilter]);

  const dayOptions = useMemo(
    () =>
      (data.days ?? [])
        .map((day) => day.day_no)
        .filter((dayNo) => typeof dayNo === 'number' && dayNo > 0)
        .sort((a, b) => a - b),
    [data.days],
  );

  /**
   * 浮层内切日期后的聚焦范围与空态：只按本地日期重算，不沿用外层筛选 keys，
   * 否则切到别的天后镜头仍框着外层那天的地点。
   */
  const mapScope = useMemo(() => selectMapScope(data, payload, effectiveFilter), [data, payload, effectiveFilter]);
  const localView = !enableDayFilter || Array.isArray(filter.days) ? { focusKeys, empty } : {
    focusKeys: mapScope.keys,
    empty: dayFilter > 0 && mapScope.places.length === 0,
  };
  const visibleSpot = !spotKey || mapScope.places.some(place => place.key === spotKey);
  const visibleSegment = !activeSegmentId || mapScope.segments.some(segment => segment.id === activeSegmentId);
  useEffect(() => {
    if (!visibleSpot) onClearSpot();
    if (!visibleSegment) onSelectSegment('');
  }, [visibleSpot, visibleSegment, onClearSpot, onSelectSegment]);

  /** 列表数据与当前筛选一致，顺序与日卡片一致。 */
  const entries = useMemo(() => mapDirectory(data, effectiveFilter), [data, effectiveFilter]);
  // 目录按时段分组前，先将同一地点的每次到访对应到独立的时间轴节点。
  const visits = useMemo(() => {
    // 坐标拾取目录也需区分重复到访，但不启用行程站序、跳转或未定位站点。
    const stops = itineraryStops(itinerary ?? data.days);
    const byEntry = new Map<MapDirectoryEntry, (typeof stops)[number]>();
    for (const entry of entries) {
      if (entry.kind !== 'spot') continue;
      const index = stops.findIndex(stop => stop.dayNo === entry.day_no && stop.key === entry.place_key);
      if (index >= 0) byEntry.set(entry, stops.splice(index, 1)[0]!);
    }
    return byEntry;
  }, [entries, itinerary, data.days]);
  const selectedVisit = Array.from(visits.values()).find(stop => stop.key === spotKey &&
    (pinned?.key !== spotKey || (stop.dayNo === pinned.dayNo && (!pinned.nodeKey || stop.nodeKey === pinned.nodeKey))));
  /** 地点索引：条目坐标图标按地点自身的坐标 / 来源展示。 */
  const placeByKey = useMemo(
    () => new Map(data.places.map((place) => [place.key, place] as const)),
    [data.places],
  );

  // 按日 → 时段（上午 / 下午 / 晚上）分组；时段内保持原目录顺序，跳过空时段。
  const groups = useMemo<DirectoryGroup[]>(() => {
    const byDay = new Map<number, MapDirectoryEntry[]>();
    for (const entry of entries) {
      const list = byDay.get(entry.day_no);
      if (list) list.push(entry);
      else byDay.set(entry.day_no, [entry]);
    }
    const out: DirectoryGroup[] = [];
    for (const [dayNo, dayEntries] of byDay) {
      const slotGroups: DirectorySlotGroup[] = [];
      for (const slot of SLOT_ORDER) {
        const matched = dayEntries.filter((entry) => entry.slot === slot);
        if (matched.length > 0) slotGroups.push({ ...(slot ? { slot } : {}), entries: matched });
      }
      out.push({ day_no: dayNo, slotGroups });
    }
    return out;
  }, [entries]);

  /**
   * 关闭请求：优先回退为浮层压入的历史记录（popstate 监听负责真正关闭），
   * 这样手机返回键、关闭按钮与 Esc 走同一条退出路径。
   */
  const requestClose = useCallback((): void => {
    const historyPort = getHostPort().overlayHistory;
    if (pushedRef.current && historyPort) {
      historyPort.back();
      return;
    }
    onCloseRef.current();
  }, []);

  // 拾取模式下由宿主的拾取取消层处理 Esc，地图浮层不注册 Esc 层，避免一次按键关闭两层。
  useEscapeLayer(!picking, requestClose, `${testIdPrefix}-overlay`);
  // 地图浮层走 OverlayHistoryPort 处理返回键，这里只复用焦点圈定、背景 inert 与关闭后的焦点归还。
  useCustomModal(true, overlayRef, requestClose, {
    id: `${testIdPrefix}-overlay`,
    registerBack: false,
  });

  /** 浮层打开期间：通过宿主历史端口压入记录并监听返回键。 */
  useEffect(() => {
    const historyPort = getHostPort().overlayHistory;
    if (!historyPort) return undefined;
    const onPopState = (): void => {
      if (!pushedRef.current) return;
      pushedRef.current = false;
      onCloseRef.current();
    };
    const unsubscribe = historyPort.subscribe(onPopState);
    try {
      if (historyPort.isPushed()) {
        // 开发态严格模式会重复执行挂载效果：复用已压入的记录，避免叠出多条历史。
        pushedRef.current = true;
      } else {
        historyPort.push();
        pushedRef.current = true;
      }
    } catch {
      pushedRef.current = false;
    }
    return () => {
      unsubscribe();
      // 失活/路由切换等外部卸载不主动 back，改为原地清理当前记录的浮层标记，避免返回栈残留。
      if (pushedRef.current && historyPort.isPushed()) {
        historyPort.clear?.();
      }
      pushedRef.current = false;
    };
  }, []);

  /** 地图与列表双向同步：当前条目滚入列表可视区。 */
  useEffect(() => {
    if (effectiveCollapsed) return;
    const body = bodyRef.current;
    if (!body) return;
    const active = body.querySelector<HTMLElement>('[data-active="true"]');
    if (!active) return;
    if (typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [effectiveCollapsed, spotKey, activeSegmentId, entries, selectedVisit]);

  /** 浮层内切日期：清掉当前选中段与景点，镜头交给新的本地日期范围。 */
  const changeDayFilter = (nextDay: number): void => {
    if (nextDay === dayFilter) return;
    setLocalDay({ day: nextDay, source: sourceDay });
    setPreview(undefined);
    setSelected(undefined);
    onSelectSegment('');
    onClearSpot();
  };

  if (typeof document === 'undefined') return null;

  const closeButton = (
    <button
      type="button"
      className="ta-map-overlay__close"
      data-testid={`${testIdPrefix}-close`}
      aria-label="关闭地图"
      onClick={requestClose}
    >
      ✕
    </button>
  );

  const sheet = (
    <section
      className={`ta-map-sheet${effectiveCollapsed ? ' is-collapsed' : ''}${pickBar && picking && !effectiveCollapsed ? ' is-picking' : ''}`}
      data-testid={`${testIdPrefix}-sheet`}
      aria-label={sheetTitle}
    >
      {collapsible ? (
        <button
          type="button"
          className="ta-map-sheet__handle"
          data-testid={`${testIdPrefix}-sheet-toggle`}
          aria-expanded={!effectiveCollapsed}
          aria-controls={`${testIdPrefix}-sheet-body`}
          onClick={() => setCollapsed((value) => !value)}
        >
          <span className="ta-map-sheet__grip" aria-hidden="true" />
          <span className="ta-map-sheet__title">{sheetTitle}</span>
          <span className="ta-map-sheet__count">{entries.length} 项</span>
          <span className="ta-map-sheet__toggle">{effectiveCollapsed ? '展开' : '收起'}</span>
        </button>
      ) : (
        <div className="ta-map-sheet__handle ta-map-sheet__handle--static">
          <span className="ta-map-sheet__title">{sheetTitle}</span>
          <span className="ta-map-sheet__count">{entries.length} 项</span>
        </div>
      )}
      {enableDayFilter && !effectiveCollapsed ? (
        <div
          className="ta-map-sheet__days"
          data-testid={`${testIdPrefix}-days`}
          role="group"
          aria-label="按天筛选地图与列表"
        >
          <DayFilterChips>
            <button
              type="button"
              className={`ta-day-chip${dayFilter === 0 ? ' ta-day-chip--on' : ''}`}
              data-day-no="0"
              aria-pressed={dayFilter === 0}
              onClick={() => changeDayFilter(0)}
            >
              全部
            </button>
            {dayOptions.map((dayNo) => (
              <button
                key={dayNo}
                type="button"
                className={`ta-day-chip${dayFilter === dayNo ? ' ta-day-chip--on' : ''}`}
                data-day-no={dayNo}
                aria-pressed={dayFilter === dayNo}
                onClick={() => changeDayFilter(dayNo)}
              >
                D{dayNo}
              </button>
            ))}
          </DayFilterChips>
        </div>
      ) : null}
      {pickBar && !effectiveCollapsed ? (
        <div className="ta-map-sheet__pick" data-testid="map-sheet-pick">
          {pickBar}
        </div>
      ) : null}
      <div
        id={`${testIdPrefix}-sheet-body`}
        ref={bodyRef}
        className="ta-map-sheet__body"
        data-testid={`${testIdPrefix}-directory`}
        hidden={effectiveCollapsed}
      >
        {sheetIntro ? (
          <div className="ta-map-sheet__intro" data-testid={`${testIdPrefix}-sheet-intro`}>
            {sheetIntro}
          </div>
        ) : null}
        {groups.length === 0 ? (
          <p className="ta-map-sheet__empty">当前筛选下没有可跳转的条目</p>
        ) : (
          groups.map((group) => (
            <div className="ta-map-sheet__day" key={group.day_no}>
              <div className="ta-map-sheet__daytitle">第 {group.day_no} 天</div>
              {group.slotGroups.map((slotGroup) => (
                <div
                  className="ta-map-sheet__slot-group"
                  key={slotGroup.slot ?? 'none'}
                  data-slot-group={slotGroup.slot ?? 'none'}
                >
                  <div className="ta-map-sheet__slottitle">{slotLabel(slotGroup.slot)}</div>
                  {slotGroup.entries.map((entry) => {
                const stop = visits.get(entry);
                const numbered = Boolean(itinerary && stop);
                const active = stop ? stop === selectedVisit : isEntryActive(entry, spotKey, activeSegmentId);
                const info: CoordinatePickTargetInfo | null =
                  entry.kind === 'spot'
                    ? resolveSpotCoordinateTarget(entry.place_key, placeByKey.get(entry.place_key))
                    : resolveSegmentCoordinateTarget(entry.from_key, entry.to_key, placeByKey);
                const related = info && info.relatedKeys.length > 1 ? info.relatedKeys : undefined;
                const extra = renderEntryExtra ? renderEntryExtra(entry) : null;
                const main = (
                  <>
                    <button
                      type="button"
                      className={`ta-map-sheet__item${active ? ' is-active' : ''}`}
                      data-testid="map-directory-item"
                      data-entry-kind={entry.kind}
                      data-entry-day={group.day_no}
                      data-geo-status={entry.geo_status}
                      data-active={active ? 'true' : undefined}
                      disabled={!entry.has_coords && !numbered}
                      onMouseEnter={() => setPreview(stop)} onMouseLeave={() => setPreview(undefined)}
                      onFocus={() => setPreview(stop)} onBlur={() => setPreview(undefined)}
                      aria-pressed={active}
                      onClick={() => {
                        if (!entry.has_coords && !numbered) return;
                        if (entry.kind === 'spot') {
                          setSelected(stop);
                          if (itinerary) onSelectPlace(entry.place_key, group.day_no, stop?.nodeKey);
                          else onSelectPlace(entry.place_key);
                        } else {
                          onSelectSegment(entry.segment_id);
                        }
                      }}
                    >
                      {entry.kind === 'segment' ? (
                        <span className="ta-map-sheet__tag">{entry.tag}</span>
                      ) : null}
                      {numbered && stop && <span className="ta-map-sheet__tag">第{stop.number}站</span>}
                      <span className="ta-map-sheet__label">{entry.label}</span>
                    </button>
                    {info ? (
                      <span
                        className="ta-map-sheet__coord"
                        data-coord-entry={entry.kind}
                        data-coord-place={info.targetKey}
                        data-coord-segment={entry.kind === 'segment' ? entry.segment_id : undefined}
                      >
                        <CoordinateStatus
                          located={info.status !== 'unresolved'}
                          geoStatus={info.status}
                          source={info.source ?? null}
                          size="md"
                          showLabel={info.status === 'unresolved' || info.status === 'approximate'}
                          {...(info.status === 'unresolved'
                            ? { labelText: '未定位' }
                            : info.status === 'approximate'
                              ? { labelText: '近似' }
                              : {})}
                          readOnly={!onPickCoords}
                          testId="map-entry-geo-status"
                          {...(onPickCoords
                            ? { onClick: () => onPickCoords(info.targetKey, related) }
                            : {})}
                        />
                      </span>
                    ) : null}
                  </>
                );
                return (
                  <div
                    key={`${group.day_no}:${stop?.nodeKey ?? entry.id}`}
                    className={`ta-map-sheet__row${active ? ' is-active' : ''}${extra ? ' has-extra' : ''}`}
                    data-entry-kind={entry.kind}
                    data-entry-id={entry.id}
                    data-entry-day={group.day_no}
                    data-entry-slot={entry.slot ?? 'none'}
                    data-active={active ? 'true' : undefined}
                  >
                    {extra ? (
                      <>
                        <div className="ta-map-sheet__row-main">{main}</div>
                        <div className="ta-map-sheet__row-extra">{extra}</div>
                      </>
                    ) : (
                      main
                    )}
                  </div>
                );
                  })}
                </div>
              ))}
            </div>
          ))
        )}
        {sheetFooter ? (
          <div className="ta-map-sheet__outro" data-testid={`${testIdPrefix}-sheet-footer`}>
            {sheetFooter}
          </div>
        ) : null}
      </div>
    </section>
  );

  return createPortal(
    <div
      ref={overlayRef}
      tabIndex={-1}
      className={`ta-map-overlay${desktopSide ? ' ta-map-overlay--side' : ''}${effectiveCollapsed ? ' is-collapsed' : ''}${pickBar && picking && !effectiveCollapsed ? ' is-picking' : ''}`}
      data-testid={`${testIdPrefix}-overlay`}
      data-collapsed={effectiveCollapsed ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-label={sheetTitle}
    >
      <div className="ta-map-overlay__stage">
        <MapView
          itineraryDays={itinerary}
          {...(locatedStop ? { locatedStop } : {})}
          directory={{ expanded: !effectiveCollapsed, selected, preview, select: setSelected }}
          onViewStop={onViewStop ? (dayNo, key, nodeKey) => { onViewStop(dayNo, key, nodeKey); requestClose(); } : undefined}
          onReturnToTrip={onReturnToTrip ? () => { onReturnToTrip(); requestClose(); } : undefined}
          payload={payload}
          focusKeys={localView.focusKeys}
          empty={localView.empty}
          onClearFilter={enableDayFilter && !Array.isArray(filter.days) ? (dayFilter ? () => changeDayFilter(0) : undefined) : onClearFilter}
          filter={effectiveFilter}
          spotKey={visibleSpot ? spotKey : ''}
          activeSegmentId={visibleSegment ? activeSegmentId : ''}
          placeCard={placeCard}
          onClearSpot={onClearSpot}
          onSelectPlace={onSelectPlace}
          onSelectSegment={onSelectSegment}
          enableMap={enableMap}
          picking={picking}
          pickMarker={pickMarker}
          {...(onPickPoint ? { onPickPoint } : {})}
          {...(onPickUnavailable ? { onPickUnavailable } : {})}
        />
      </div>
      {closeButton}
      {sheet}
    </div>,
    document.body,
  );
}

export default TripMapOverlay;
