/**
 * 自带示意图（**不依赖任何地图 Key**）。
 * ---------------------------------------------------------------
 * 【为什么需要它】真实地图（高德 JS API）要 `VITE_AMAP_KEY`。没配 key、离线、
 * 或被墙掉时，页面不能只剩一串「地点 · 坐标」——那看着就像地图坏了。
 *
 * 【做法：与导出文件同一套瓦片】
 * 用**公开栅格瓦片**（`webrd0x.is.autonavi.com/appmaptile`，无凭证、与行程数据同坐标系）
 * 拼出真实底图，再在同一个 `<svg>` 里画落点与连线（`<image>` + `<circle>/<line>`），
 * 天然对齐、随容器缩放，不引入任何第三方地图库。
 * 投影与瓦片选级来自共享包 `@tripatlas/shared/renderer` 的 `planTiles/worldXY` ——
 * **与导出 HTML 同一份实现**，不会出现「导出算一套、App 算另一套」。
 *
 * 【降级链】在线地图 → 瓦片示意图 → 纯 SVG 点线。
 * 瓦片加载失败（离线 / 被拦）时 `<image>` 空白，浅色底 + 点线仍在，不报错、不白屏。
 * 【文案】用户只看到「示意图 · N 个地点」；技术细节（供应商 / 坐标系 / 凭证）写在代码注释里。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MapPayload } from '@tripatlas/shared/renderer';
import { amapTileUrl, planTiles, worldXY } from '@tripatlas/shared/renderer';
import type { SegmentMode } from '@tripatlas/shared/types';

/** 瓦片边长（栅格瓦片固定 256）。 */
const TILE = 256;

/** 交通方式中文（图例）。 */
const MODE_TEXT: Readonly<Record<SegmentMode, string>> = {
  air: '飞机',
  road: '公路',
  city: '城际',
  walk: '步行',
  within: '市内',
};

/** 渲染器筛选条件。 */
export interface SketchMapFilter {
  day_no?: number;
  mode?: string;
  /** 费用类型对应的日期集合。 */
  days?: number[];
}

/** 示意图属性。 */
export interface SketchMapProps {
  /** 渲染器输出的地图数据。 */
  payload: MapPayload;
  /** 需要聚焦的地点 key。 */
  focusKeys?: string[];
  /** 日期 / 方式 / 费用类型筛选（只画相关线段与落点）。 */
  filter?: SketchMapFilter;
  /** 单点聚焦（点击「看点」时传入地点 key）。 */
  spotKey?: string;
  /** 点击当日交通段时的两个端点（示意图也收敛到该段）。 */
  segmentKeys?: string[];
  /** 清除单点聚焦。 */
  onClearSpot?: () => void;
  /** 地点被点击。 */
  onSelectPlace?: (key: string) => void;
  /** 选中地点在示意图容器内的像素坐标（随尺寸变化更新），用于锚定信息卡。 */
  onAnchorChange?: (anchor: { x: number; y: number } | null) => void;
}

/**
 * 把 SVG 内的地点坐标换算成相对地图容器的像素坐标。
 *
 * SVG 使用 `preserveAspectRatio="xMidYMid meet"`：等比缩放后居中，
 * 因此需要同时考虑缩放比与两侧留白，不能直接按容器宽高拉伸。
 */
export function sketchAnchorPoint(
  point: { x: number; y: number },
  box: { w: number; h: number },
  svgRect: { left: number; top: number; width: number; height: number },
  rootRect: { left: number; top: number },
): { x: number; y: number } | null {
  if (svgRect.width <= 0 || svgRect.height <= 0 || box.w <= 0 || box.h <= 0) return null;
  const scale = Math.min(svgRect.width / box.w, svgRect.height / box.h);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const offsetX = svgRect.left - rootRect.left + (svgRect.width - box.w * scale) / 2;
  const offsetY = svgRect.top - rootRect.top + (svgRect.height - box.h * scale) / 2;
  return { x: offsetX + point.x * scale, y: offsetY + point.y * scale };
}

/**
 * 按筛选条件收敛地图载荷。
 *
 * 落点范围由 `focusKeys` 决定（宿主已把「当天地点」并进来），
 * 线段由筛选条件决定 —— 日期与方式可以同时生效。
 */
export function filterSketchPayload(
  payload: MapPayload,
  filter: SketchMapFilter | undefined,
  focusKeys: readonly string[],
  spotKey?: string,
  segmentKeys: readonly string[] = [],
): MapPayload {
  if (segmentKeys.length === 2) {
    const wanted = new Set(segmentKeys);
    return {
      ...payload,
      segments: payload.segments.filter(
        (segment) => wanted.has(segment.from_key) && wanted.has(segment.to_key),
      ),
      places: payload.places.filter((place) => wanted.has(place.key)),
    };
  }
  if (spotKey) {
    const keys = new Set<string>([spotKey]);
    const segments = payload.segments.filter((segment) => {
      if (segment.from_key !== spotKey && segment.to_key !== spotKey) return false;
      keys.add(segment.from_key);
      keys.add(segment.to_key);
      return true;
    });
    return {
      ...payload,
      segments,
      places: payload.places.filter((place) => keys.has(place.key)),
    };
  }

  const byDay = typeof filter?.day_no === 'number' && filter.day_no > 0;
  const byMode = typeof filter?.mode === 'string' && filter.mode !== '';
  // `days` 字段存在即表示费用筛选在生效：空数组 = 类型与日期交集为空，一条段都不留。
  const hasDays = Array.isArray(filter?.days);
  const daySet = new Set(hasDays ? filter.days : []);
  if (!byDay && !byMode && !hasDays) return payload;

  const segments = payload.segments.filter(
    (segment) =>
      (!byDay || segment.day_no === filter.day_no) &&
      (!byMode || segment.mode === filter.mode) &&
      (!hasDays || daySet.has(segment.day_no)),
  );
  if (focusKeys.length === 0) {
    // 筛选生效但没有命中任何地点（空交集）→ 给空态，不许回退成全量。
    return { ...payload, segments, places: [] };
  }
  const wanted = new Set(focusKeys);
  return {
    ...payload,
    segments,
    places: payload.places.filter((place) => wanted.has(place.key)),
  };
}

/** 自带示意图。 */
export function SketchMap({
  payload,
  focusKeys = [],
  filter,
  spotKey = '',
  segmentKeys = [],
  onClearSpot,
  onSelectPlace,
  onAnchorChange,
}: SketchMapProps): JSX.Element {
  const [hover, setHover] = useState<string | null>(null);
  const sketchRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const focus = new Set(spotKey ? [spotKey, ...focusKeys] : [...focusKeys, ...segmentKeys]);
  const visible = useMemo(
    () => filterSketchPayload(payload, filter, focusKeys, spotKey, segmentKeys),
    [payload, filter, focusKeys, spotKey, segmentKeys],
  );
  const focusedPlace = spotKey
    ? payload.places.find((place) => place.key === spotKey && place.lat !== undefined)
    : undefined;

  const model = useMemo(() => {
    const located = visible.places.filter(
      (place) => place.lat !== undefined && place.lng !== undefined,
    );
    if (located.length === 0) {
      return { located, box: null, points: [], lines: [], tiles: [] };
    }
    const box = planTiles(
      located.map((place) => place.lng as number),
      located.map((place) => place.lat as number),
    );
    const toXY = (lng: number, lat: number): { x: number; y: number } => {
      const p = worldXY(lng, lat, box.z);
      return { x: p.x - box.ox, y: p.y - box.oy };
    };

    const points = located.map((place) => ({
      key: place.key,
      name: place.name,
      type: place.type,
      ...toXY(place.lng as number, place.lat as number),
    }));

    const byKey = new Map(located.map((place) => [place.key, place]));
    const lines: Array<{
      id: string;
      mode: SegmentMode;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
    }> = [];
    for (const segment of visible.segments) {
      const from = byKey.get(segment.from_key);
      const to = byKey.get(segment.to_key);
      if (!from || !to) continue;
      if (from.lat === undefined || from.lng === undefined) continue;
      if (to.lat === undefined || to.lng === undefined) continue;
      const a = toXY(from.lng, from.lat);
      const b = toXY(to.lng, to.lat);
      lines.push({ id: segment.id, mode: segment.mode, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }

    const tiles: Array<{ key: string; x: number; y: number; href: string }> = [];
    for (let row = 0; row < box.rows; row += 1) {
      for (let col = 0; col < box.cols; col += 1) {
        tiles.push({
          key: `${row}-${col}`,
          x: col * TILE,
          y: row * TILE,
          href: amapTileUrl(box.ox / TILE + col, box.oy / TILE + row, box.z),
        });
      }
    }

    return { located, box, points, lines, tiles };
  }, [visible]);

  /** 标签避让：按类型重要度贪心放置，相交就跳过（仍可悬停看名字）。 */
  const labels = useMemo(() => {
    const priority: Record<string, number> = {
      city: 0,
      airport: 1,
      station: 2,
      port: 3,
      hotel: 4,
      spot: 5,
    };
    const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const out = new Map<string, { x: number; y: number; anchor: 'start' | 'end' }>();
    const width = model.box?.w ?? 0;
    const ordered = [...model.points].sort(
      (a, b) => (priority[a.type] ?? 9) - (priority[b.type] ?? 9) || a.y - b.y,
    );
    for (const point of ordered) {
      const w = Math.min(180, point.name.length * 11 + 8);
      const flip = point.x > width - w - 20;
      const x = flip ? point.x - 8 : point.x + 8;
      const box = {
        x1: flip ? x - w : x,
        y1: point.y - 11,
        x2: flip ? x : x + w,
        y2: point.y + 5,
      };
      const clash = placed.some(
        (item) => !(box.x2 < item.x1 || box.x1 > item.x2 || box.y2 < item.y1 || box.y1 > item.y2),
      );
      if (clash) continue;
      placed.push(box);
      out.set(point.key, { x, y: point.y + 4, anchor: flip ? 'end' : 'start' });
    }
    return out;
  }, [model]);

  useEffect(() => {
    if (!onAnchorChange) return undefined;
    const selected = spotKey ? model.points.find((point) => point.key === spotKey) : undefined;
    if (!spotKey || !selected || !model.box) {
      onAnchorChange(null);
      return undefined;
    }
    const box = model.box;
    const update = (): void => {
      const svg = svgRef.current;
      const root = sketchRef.current?.closest('.ta-mapview');
      if (!svg || !(root instanceof HTMLElement)) {
        onAnchorChange(null);
        return;
      }
      onAnchorChange(
        sketchAnchorPoint(selected, box, svg.getBoundingClientRect(), root.getBoundingClientRect()),
      );
    };
    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      if (sketchRef.current) observer.observe(sketchRef.current);
      if (svgRef.current) observer.observe(svgRef.current);
    }
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [spotKey, model, onAnchorChange]);

  if (model.points.length === 0 || !model.box) {
    return (
      <div className="ta-map-fallback" data-testid="map-fallback">
        <div className="ta-map-fallback__head">当前筛选下没有可画的地点</div>
      </div>
    );
  }

  return (
    <div className="ta-sketch" data-testid="map-sketch" ref={sketchRef}>
      <div className="ta-sketch__head">
        <span>
          示意图 · {model.points.length} 个地点
          {focusedPlace ? ` · 聚焦：${focusedPlace.name}` : ''}
        </span>
        {spotKey && onClearSpot ? (
          <button type="button" className="ta-sketch__clear" onClick={onClearSpot}>
            查看全程
          </button>
        ) : null}
        <span className="ta-sketch__legend">
          {(Object.keys(MODE_TEXT) as SegmentMode[]).map((mode) => (
            <span key={mode} className="ta-sketch__legenditem">
              <i style={{ background: payload.mode_colors[mode] ?? 'var(--muted)' }} />
              {MODE_TEXT[mode]}
            </span>
          ))}
        </span>
      </div>
      <svg
        ref={svgRef}
        className="ta-sketch__canvas"
        viewBox={`0 0 ${model.box.w} ${model.box.h}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="地图"
      >
        {/* 底图瓦片：加载失败就留空（浅色底 + 点线仍在），不报错 */}
        <rect width={model.box.w} height={model.box.h} fill="var(--surface-2)" />
        {model.tiles.map((tile) => (
          <image
            key={tile.key}
            x={tile.x}
            y={tile.y}
            width={TILE}
            height={TILE}
            href={tile.href}
            // React 的 SVG 类型里没有 referrerPolicy，用属性透传（浏览器支持）
            {...({ referrerPolicy: 'no-referrer' } as Record<string, string>)}
            preserveAspectRatio="none"
          />
        ))}
        {model.lines.map((line) => (
          <line
            key={line.id}
            x1={line.x1}
            y1={line.y1}
            x2={line.x2}
            y2={line.y2}
            stroke={payload.mode_colors[line.mode] ?? 'var(--muted)'}
            strokeWidth={3}
            strokeLinecap="round"
            opacity={0.85}
          />
        ))}
        {model.points.map((point) => {
          const active = focus.has(point.key) || hover === point.key;
          const label = labels.get(point.key);
          return (
            <g
              key={point.key}
              className="ta-sketch__place"
              onMouseEnter={() => setHover(point.key)}
              onMouseLeave={() => setHover(null)}
              onClick={() => onSelectPlace?.(point.key)}
            >
              <title>{point.name}</title>
              <circle
                cx={point.x}
                cy={point.y}
                r={active ? 8 : 5}
                fill="var(--accent)"
                stroke="#fff"
                strokeWidth={active ? 3 : 2}
              />
              {label || active ? (
                <text
                  x={
                    active
                      ? point.x + (point.x > model.box.w - 160 ? -10 : 10)
                      : (label?.x ?? point.x + 8)
                  }
                  y={label?.y ?? point.y + 4}
                  textAnchor={
                    active
                      ? point.x > model.box.w - 160
                        ? 'end'
                        : 'start'
                      : (label?.anchor ?? 'start')
                  }
                  className={active ? 'ta-sketch__label ta-sketch__label--on' : 'ta-sketch__label'}
                >
                  {point.name}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export default SketchMap;
