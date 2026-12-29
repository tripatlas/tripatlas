import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MapViewProps } from './MapView';
import './ItineraryMap.css';

export interface StopRef {
  dayNo: number;
  key: string;
  nodeKey?: string;
}

/** place_keys 会去重，站序与当天每次到访的标识取自正文时间轴。 */
export function itineraryStops(days: MapViewProps['itineraryDays']) {
  return (days ?? []).flatMap(({ day_no: dayNo, place_keys, timeline }) => {
    const visits = timeline?.filter(item => item.ref.startsWith('place:'));
    const stops: StopRef[] = visits?.length
      ? visits.map(item => ({ dayNo, key: item.ref.slice('place:'.length), nodeKey: item.key }))
      : place_keys.map(key => ({ dayNo, key }));
    return stops.map((stop, index) => ({ ...stop, number: index + 1 }));
  });
}

function matchesStop(stop: StopRef, target?: StopRef) {
  return stop.dayNo === target?.dayNo && stop.key === target.key && (!target.nodeKey || stop.nodeKey === target.nodeKey);
}

/** 预览只影响高亮，不改变镜头或返回目标。 */
export function useItineraryMap({
  payload, itineraryDays, filter, spotKey, picking, onSelectPlace, onViewStop, onReturnToTrip,
  directory, onClearSpot, onSelectSegment, activeSegmentId, locatedStop, onEditStopCoords,
}: MapViewProps) {
  const enabled = Boolean(itineraryDays && !picking);
  const [selected, setSelected] = useState<StopRef>();
  const [preview, setPreview] = useState<StopRef>();
  const [reset, setReset] = useState(0);
  const rail = useRef<HTMLDivElement>(null);
  const day = filter?.day_no;
  const stops = useMemo(() => {
    if (!enabled) return [];
    const places = new Map(payload?.places.map((place) => [place.key, place]));
    return itineraryStops(itineraryDays).filter(stop => !day || day === stop.dayNo).map(stop => {
      const place = places.get(stop.key);
      return {
        ...stop, name: place?.name ?? stop.key,
        located: Number.isFinite(place?.lat) && Number.isFinite(place?.lng),
      };
    });
  }, [enabled, itineraryDays, day, payload]);
  const pin = locatedStop ?? directory?.selected ?? selected;
  const pinned = stops.find((stop) => stop.key === spotKey && matchesStop(stop, pin))
    ?? stops.find((stop) => stop.key === spotKey);
  const hovered = directory?.preview ?? preview;
  const current = stops.find((stop) => matchesStop(stop, hovered)) ?? pinned;
  const adjacent = useMemo(() => current ? payload?.segments.filter((segment) =>
    segment.day_no === current.dayNo && (segment.from_key === current.key || segment.to_key === current.key),
  ).map((segment) => segment.id) : undefined, [current, payload]);
  useEffect(() => {
    rail.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [pinned?.dayNo, pinned?.key, pinned?.nodeKey, directory?.expanded]);
  useEffect(() => { setPreview(undefined); }, [day, enabled]);

  const previewKey = (key: string): void => setPreview(stops.find((stop) => stop.key === key));
  const controls = (details: ReactNode) => enabled ? (
    <section className="ta-route-stops" aria-label="行程站点">
      {!directory?.expanded && stops.length > 0 ? (
        <div className="ta-route-stops__rail" ref={rail}>
          {stops.map((stop) => (
            <button
              key={`${stop.dayNo}:${stop.nodeKey ?? stop.key}`}
              type="button"
              aria-pressed={pinned === stop}
              aria-label={`第${stop.dayNo}天 第${stop.number}站 ${stop.name}${stop.located ? '' : ' 暂无坐标'}`}
              onMouseEnter={() => setPreview(stop)} onMouseLeave={() => setPreview(undefined)}
              onFocus={() => setPreview(stop)} onBlur={() => setPreview(undefined)}
              onClick={() => {
                (directory?.select ?? setSelected)(stop);
                onSelectPlace?.(stop.key, stop.dayNo, stop.nodeKey);
              }}
            >
              <b>{day ? '' : `D${stop.dayNo} · `}{stop.number}</b>
              <span>{stop.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="ta-route-stops__caption">
        <div className="ta-route-stops__summary" aria-live="polite">
          {current ? (
            <><b>第{current.dayNo}天 · 第{current.number}站</b> {current.name}{!current.located && ' · 暂无坐标'}</>
          ) : stops.length ? '按行程顺序选择站点' : '当天没有行程站点'}
        </div>
        {details}
      </div>
      <div className="ta-route-stops__actions">
        <button type="button" onClick={() => {
          setPreview(undefined);
          if (activeSegmentId) onSelectSegment?.('');
          if (spotKey) onClearSpot?.();
          setReset((value) => value + 1);
        }}>看全程</button>
        {pinned?.located && onEditStopCoords && (
          <button type="button" onClick={() => onEditStopCoords(pinned.key)}>修改坐标</button>
        )}
        {onReturnToTrip && <button type="button" onClick={onReturnToTrip}>{directory ? '返回原位' : '返回原阅读位置'}</button>}
        {pinned && onViewStop && <button type="button" className="ta-route-stops__view"
          onClick={() => pinned.nodeKey ? onViewStop(pinned.dayNo, pinned.key, pinned.nodeKey) : onViewStop(pinned.dayNo, pinned.key)}>跳到 D{pinned.dayNo} · 第 {pinned.number} 站</button>}
      </div>
    </section>
  ) : null;
  return { controls, reset, adjacent, previewKey, current, pinned, enabled };
}
