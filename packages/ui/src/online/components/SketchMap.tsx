/**
 * 自带示意图（**不依赖任何地图 Key**）。
 * ---------------------------------------------------------------
 * 【为什么需要它】真实地图（高德 JS API）需要宿主注入凭证。没配 key、离线、
 * 或被墙掉时，页面不能只剩一串「地点 · 坐标」——那看着就像地图坏了。
 *
 * 【做法：与渲染器运行时同一套瓦片】
 * 用**公开栅格瓦片**（`webrd0x.is.autonavi.com/appmaptile`，无凭证、与行程数据同坐标系）
 * 拼出真实底图，再在屏幕像素坐标系里画落点与连线。投影与瓦片地址来自共享包
 * `@tripatlas/core/renderer` 的 `amapTileUrl/worldXY` —— **与渲染器同一份实现**。
 * 拖拽平移、滚轮 / 双击 / 按钮缩放、点击看板，交互口径与渲染器的
 * 升级版地图保持一致；标签按屏幕像素避让，不再随静态 viewBox 缩成小字。
 *
 * 【降级链】在线地图 → 瓦片示意图 → 纯 SVG 点线。
 * 瓦片加载失败（离线 / 被拦）时图片空白，浅色底 + 点线仍在，不报错、不白屏。
 * 【文案】用户只看到「示意图 · N 个地点」；技术细节（供应商 / 坐标系 / 凭证）写在代码注释里。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { MapDataFilter, MapPayload } from '@tripatlas/core/renderer';
import { amapTileUrl, hasMapPoint, mapEmptyText, segmentMatchesFilter, worldXY } from '@tripatlas/core/renderer';
import type { SegmentMode } from '@tripatlas/core/types';

/** 瓦片边长（栅格瓦片固定 256）。 */
const TILE = 256;

/** 缩放范围（瓦片级别用四舍五入的整数，视野用连续坐标）。 */
const MIN_Z = 3;
const MAX_Z = 17;

/** 未测量到容器尺寸时的兜底像素（首帧 / 测试环境）。 */
const DEFAULT_W = 800;
const DEFAULT_H = 600;

/** 一屏最多挂载的瓦片数，避免低级别时 DOM 爆炸。 */
const MAX_TILES = 80;

/** 标签避让宽度公式与类型重要度。 */
const priority: Readonly<Record<string, number>> = {
  city: 0,
  airport: 1,
  station: 2,
  port: 3,
  hotel: 4,
  spot: 5,
};

/** 交通方式中文（图例）。 */
const MODE_TEXT: Readonly<Record<SegmentMode, string>> = {
  air: '飞机',
  road: '公路',
  city: '城际',
  walk: '步行',
  within: '市内',
};

/** 渲染器筛选条件。 */
export type SketchMapFilter = MapDataFilter;

/** 示意图属性。 */
export interface SketchMapProps {
  itinerary?: boolean;
  highlightedKey?: string;
  adjacentIds?: readonly string[];
  onPreviewPlace?: (key: string) => void;
  reset?: number;
  /** 渲染器输出的地图数据。 */
  payload: MapPayload;
  /** 需要聚焦的地点 key。 */
  focusKeys?: string[];
  /** 日期 / 方式 / 费用类型筛选（只画相关线段与落点）。 */
  filter?: SketchMapFilter;
  /** 宿主已判定无可见地点（保留示意图容器）。 */
  empty?: boolean;
  onClearFilter?: () => void;
  /** 单点聚焦（点击「看点」时传入地点 key）。 */
  spotKey?: string;
  /** 当前选中的交通段 id（受控；缺省时保留组件内部选中，供单独使用）。 */
  activeSegmentId?: string;
  /** 选中 / 取消选中交通段（传 `''` 表示点空白取消），由宿主切换状态。 */
  onSelectSegment?: (segmentId: string) => void;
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
 * 可见集只由日期 / 费用筛选决定（落点还受当日地点集合约束）；
 * 单点聚焦与交通段聚焦只负责高亮、镜头与看板，不隐藏其他线路。
 */
export function filterSketchPayload(
  payload: MapPayload,
  filter: SketchMapFilter | undefined,
  focusKeys: readonly string[],
): MapPayload {
  const byDay = typeof filter?.day_no === 'number' && filter.day_no > 0;
  const byMode = typeof filter?.mode === 'string' && filter.mode !== '';
  // `days` 字段存在即表示费用筛选在生效：空数组 = 类型与日期交集为空，一条段都不留。
  const hasDays = Array.isArray(filter?.days);
  if (!byDay && !byMode && !hasDays) return payload;

  const segments = payload.segments.filter(segment => segmentMatchesFilter(segment, filter));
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

interface View3 {
  z: number;
  cx: number;
  cy: number;
}

interface Size {
  w: number;
  h: number;
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface LocatedPlace {
  key: string;
  name: string;
  type: string;
  lat: number;
  lng: number;
}

function boundsAt(places: readonly LocatedPlace[], z: number): Bounds | null {
  if (places.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const place of places) {
    const pt = worldXY(place.lng, place.lat, z);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { minX, minY, maxX, maxY };
}

/** 选一个刚好装下可见落点的视野（0.88 边距），单点时给城市级视野。 */
function fitView(located: readonly LocatedPlace[], w: number, h: number): View3 {
  const initial = boundsAt(located, MAX_Z);
  if (!initial) return { z: 4, cx: 0, cy: 0 };
  let z = MAX_Z;
  let box = initial;
  while (
    z > MIN_Z &&
    (box.maxX - box.minX > w * 0.88 || box.maxY - box.minY > h * 0.88)
  ) {
    z -= 1;
    box = boundsAt(located, z) ?? box;
  }
  if (box.maxX - box.minX < 1e-6 && box.maxY - box.minY < 1e-6) {
    z = Math.min(12, MAX_Z);
    box = boundsAt(located, z) ?? box;
  }
  return { z, cx: (box.minX + box.maxX) / 2, cy: (box.minY + box.maxY) / 2 };
}

/** 自带示意图。 */
export function SketchMap({
  itinerary, highlightedKey, adjacentIds, onPreviewPlace, reset,
  payload,
  focusKeys = [],
  filter,
  empty = false,
  onClearFilter,
  spotKey = '',
  activeSegmentId,
  onSelectSegment,
  onClearSpot,
  onSelectPlace,
  onAnchorChange,
}: SketchMapProps): JSX.Element {
  const [hover, setHover] = useState<string | null>(null);
  const [localActiveSegmentId, setLocalActiveSegmentId] = useState('');
  const segmentControlled = activeSegmentId !== undefined;
  const requestedActiveId = segmentControlled ? activeSegmentId : localActiveSegmentId;
  const selectSegment = (segmentId: string): void => {
    if (onSelectSegment) {
      onSelectSegment(segmentId);
      return;
    }
    if (!segmentControlled) {
      setLocalActiveSegmentId((prev) => (prev === segmentId ? '' : segmentId));
    }
  };
  const [dragging, setDragging] = useState(false);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const [failedTiles, setFailedTiles] = useState<ReadonlySet<string>>(() => new Set());

  const sketchRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const dragMovedRef = useRef(false);

  const w = size.w > 0 ? size.w : DEFAULT_W;
  const h = size.h > 0 ? size.h : DEFAULT_H;

  // 稳定筛选依赖：父组件重渲染时即使传了新字面量，也不该重置用户拖拽出来的视野。
  const filterSig = JSON.stringify(filter ?? null);
  const focusSig = JSON.stringify(focusKeys);

  const visible = useMemo(
    () => empty ? { ...payload, places: [], segments: [] } : filterSketchPayload(payload, filter, focusKeys),
    [payload, filterSig, focusSig, empty],
  );

  const located = useMemo(() => visible.places.filter(hasMapPoint), [visible]);
  const visibleLineIds = useMemo(() => new Set(visible.segments.filter(segment =>
    (hasMapPoint(segment.from) || located.some(place => place.key === segment.from_key)) &&
    (hasMapPoint(segment.to) || located.some(place => place.key === segment.to_key)),
  ).map(segment => segment.id)), [visible, located]);
  const activeId = requestedActiveId && visibleLineIds.has(requestedActiveId) ? requestedActiveId : '';
  const highlighted = new Set(
    (adjacentIds ?? (activeId ? [activeId] : [])).filter(id => visibleLineIds.has(id)),
  );
  useEffect(() => {
    if (!segmentControlled && localActiveSegmentId && !activeId) setLocalActiveSegmentId('');
  }, [segmentControlled, localActiveSegmentId, activeId]);

  const [view, setView] = useState<View3>(() => fitView(located, DEFAULT_W, DEFAULT_H));

  const activeSegment = activeId
    ? visible.segments.find((segment) => segment.id === activeId)
    : undefined;
  const activeSegmentKeys = activeSegment
    ? [activeSegment.from_key, activeSegment.to_key]
    : [];
  const activeKeySig = activeSegmentKeys.join('|');

  const focus = useMemo(
    () =>
      new Set(spotKey ? [spotKey, ...focusKeys] : [...focusKeys, ...activeSegmentKeys]),
    [spotKey, focusKeys, activeKeySig],
  );

  const focusedPlace = spotKey
    ? located.find((place) => place.key === spotKey)
    : undefined;

  /** 容器尺寸变化时记录实际像素尺寸；在浏览器绘制前量好，首帧即画出完整点线。 */
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const measure = (): void => {
      const cw = stage.clientWidth;
      const ch = stage.clientHeight;
      if (cw > 0 && ch > 0) {
        setSize((prev) => (prev.w === cw && prev.h === ch ? prev : { w: cw, h: ch }));
      }
    };
    measure();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(stage);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  /** 可见集、容器尺寸、看点 / 交通段聚焦变化时调整镜头；拖拽产生的 view 变化不触发重置。 */
  // 可见集、尺寸或聚焦变化都在布局阶段按实际容器重新取景：首帧绘制前就完成，
  // 不会出现尺寸已变而镜头仍按默认尺寸裁掉线路的过渡帧。
  useLayoutEffect(() => {
    if (located.length === 0) return;
    if (spotKey) {
      const target = located.find((place) => place.key === spotKey);
      if (target) {
        const pos = worldXY(target.lng, target.lat, 13);
        setView({ z: 13, cx: pos.x, cy: pos.y });
        return;
      }
    }
    if (activeSegmentKeys.length >= 2) {
      const from = located.find((place) => place.key === activeSegmentKeys[0]);
      const to = located.find((place) => place.key === activeSegmentKeys[1]);
      if (from && to) {
        const a = worldXY(from.lng, from.lat, 12);
        const b = worldXY(to.lng, to.lat, 12);
        setView({ z: 12, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 });
        return;
      }
    }
    setView(fitView(located, w, h));
  }, [visible, w, h, spotKey, activeKeySig, reset]);

  /** 当前视野内的屏幕像素几何：底图、线段、落点与标签都用这一套坐标。 */
  const layout = useMemo(() => {
    const left = view.cx - w / 2;
    const top = view.cy - h / 2;
    const points = located.map((place) => {
      const pos = worldXY(place.lng, place.lat, view.z);
      return {
        key: place.key,
        name: place.name,
        type: place.type,
        x: pos.x - left,
        y: pos.y - top,
      };
    });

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
      const fromPlace = byKey.get(segment.from_key);
      const toPlace = byKey.get(segment.to_key);
      const fromLat =
        typeof segment.from?.lat === 'number' ? segment.from.lat : fromPlace?.lat;
      const fromLng =
        typeof segment.from?.lng === 'number' ? segment.from.lng : fromPlace?.lng;
      const toLat = typeof segment.to?.lat === 'number' ? segment.to.lat : toPlace?.lat;
      const toLng = typeof segment.to?.lng === 'number' ? segment.to.lng : toPlace?.lng;
      if (
        typeof fromLat !== 'number' ||
        typeof fromLng !== 'number' ||
        typeof toLat !== 'number' ||
        typeof toLng !== 'number'
      ) {
        continue;
      }
      const a = worldXY(fromLng, fromLat, view.z);
      const b = worldXY(toLng, toLat, view.z);
      lines.push({
        id: segment.id,
        mode: segment.mode,
        x1: a.x - left,
        y1: a.y - top,
        x2: b.x - left,
        y2: b.y - top,
      });
    }

    return { left, top, points, lines };
  }, [located, visible, view, w, h]);

  /** 底图瓦片：按整数瓦片级别取图，剩余小数缩放由 CSS 宽高承担。 */
  const tiles = useMemo(() => {
    const z = Math.max(MIN_Z, Math.min(MAX_Z, view.z));
    const tz = Math.round(z);
    const tileScale = 2 ** (z - tz);
    const n = 2 ** tz;
    const left = view.cx - w / 2;
    const top = view.cy - h / 2;
    const tilePx = TILE * tileScale;
    const tileLeft = left / tileScale;
    const tileTop = top / tileScale;
    const tx0 = Math.floor(tileLeft / TILE);
    const tx1 = Math.floor((tileLeft + w / tileScale) / TILE);
    const ty0 = Math.max(0, Math.floor(tileTop / TILE));
    const ty1 = Math.min(n - 1, Math.floor((tileTop + h / tileScale) / TILE));
    const out: Array<{ key: string; href: string; left: number; top: number; size: number }> = [];
    let count = 0;
    for (let ty = ty0; ty <= ty1 && count < MAX_TILES; ty += 1) {
      for (let tx = tx0; tx <= tx1 && count < MAX_TILES; tx += 1) {
        const wrapped = ((tx % n) + n) % n;
        out.push({
          key: `${tz}/${ty}/${tx}`,
          href: amapTileUrl(wrapped, ty, tz),
          left: tx * tilePx - left,
          top: ty * tilePx - top,
          size: tilePx,
        });
        count += 1;
      }
    }
    return out;
  }, [view, w, h]);

  /** 标签避让：按类型重要度贪心放置，相交就跳过（仍可悬停看名字）。 */
  const labels = useMemo(() => {
    const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const out = new Map<string, { x: number; y: number; anchor: 'start' | 'end' }>();
    const ordered = [...layout.points].sort(
      (a, b) => (priority[a.type] ?? 9) - (priority[b.type] ?? 9) || a.y - b.y,
    );
    for (const point of ordered) {
      const labelW = Math.min(180, point.name.length * 11 + 8);
      const flip = point.x > w - labelW - 20;
      const x = flip ? point.x - 8 : point.x + 8;
      const box = {
        x1: flip ? x - labelW : x,
        y1: point.y - 11,
        x2: flip ? x : x + labelW,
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
  }, [layout.points, w]);

  const zoomAt = useCallback(
    (delta: number, px: number, py: number): void => {
      setView((prev) => {
        const nextZ = Math.max(MIN_Z, Math.min(MAX_Z, prev.z + delta));
        if (nextZ === prev.z) return prev;
        const scale = 2 ** (nextZ - prev.z);
        const worldX = (prev.cx - w / 2 + px) * scale;
        const worldY = (prev.cy - h / 2 + py) * scale;
        return {
          z: nextZ,
          cx: worldX - px + w / 2,
          cy: worldY - py + h / 2,
        };
      });
    },
    [w, h],
  );

  const resetView = (): void => {
    if (activeId) selectSegment('');
    if (spotKey && onClearSpot) onClearSpot();
    setView(fitView(located, w, h));
  };

  /** 滚轮缩放：原生非被动监听，才能阻止页面跟着滚动。 */
  useEffect(() => {
    const el = viewRef.current;
    if (!el) return undefined;
    const handleWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = rect.width > 0 ? ((ev.clientX - rect.left) / rect.width) * w : w / 2;
      const py = rect.height > 0 ? ((ev.clientY - rect.top) / rect.height) * h : h / 2;
      zoomAt(ev.deltaY < 0 ? 1 : -1, px, py);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [zoomAt, w, h]);

  const endDrag = (ev?: ReactPointerEvent<HTMLDivElement>): void => {
    dragRef.current = null;
    setDragging(false);
    try {
      if (
        ev &&
        typeof ev.currentTarget.hasPointerCapture === 'function' &&
        ev.currentTarget.hasPointerCapture(ev.pointerId)
      ) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    } catch {
      /* 指针已释放 */
    }
  };

  const handlePointerDown = (ev: ReactPointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return;
    const target = ev.target as Element | null;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('[data-key], [data-segment-id], button')
    ) {
      return;
    }
    dragMovedRef.current = false;
    dragRef.current = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false };
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || (drag.id !== undefined && ev.pointerId !== drag.id)) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved) {
      if (Math.abs(dx) + Math.abs(dy) <= 2) return;
      drag.moved = true;
      dragMovedRef.current = true;
      setDragging(true);
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId);
      } catch {
        /* 指针捕获失败不阻断拖拽 */
      }
    }
    drag.x = ev.clientX;
    drag.y = ev.clientY;
    setView((prev) => ({ ...prev, cx: prev.cx - dx, cy: prev.cy - dy }));
  };

  const handleDoubleClick = (ev: ReactMouseEvent<HTMLDivElement>): void => {
    const el = viewRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const px = rect.width > 0 ? ((ev.clientX - rect.left) / rect.width) * w : w / 2;
    const py = rect.height > 0 ? ((ev.clientY - rect.top) / rect.height) * h : h / 2;
    zoomAt(1, px, py);
  };

  const handleViewClick = (): void => {
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    if (activeId) selectSegment('');
    if (spotKey) onClearSpot?.();
  };

  /** 选中地点在容器内的锚点：随拖拽 / 缩放 / 尺寸变化更新，供信息卡跟随。 */
  useEffect(() => {
    if (!onAnchorChange) return undefined;
    const selected = spotKey ? layout.points.find((point) => point.key === spotKey) : undefined;
    if (!spotKey || !selected) {
      onAnchorChange(null);
      return undefined;
    }
    const update = (): void => {
      const svg = svgRef.current;
      const root = sketchRef.current?.closest('.ta-mapview');
      if (!svg || !(root instanceof HTMLElement)) {
        onAnchorChange(null);
        return;
      }
      const svgRect = svg.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      if (svgRect.width <= 0 || svgRect.height <= 0 || w <= 0 || h <= 0) {
        onAnchorChange(null);
        return;
      }
      onAnchorChange({
        x: svgRect.left - rootRect.left + (selected.x / w) * svgRect.width,
        y: svgRect.top - rootRect.top + (selected.y / h) * svgRect.height,
      });
    };
    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      if (sketchRef.current) observer.observe(sketchRef.current);
      if (svgRef.current) observer.observe(svgRef.current);
      if (stageRef.current) observer.observe(stageRef.current);
    }
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [spotKey, layout.points, w, h, onAnchorChange]);

  return (
    <div className="ta-sketch" data-testid="map-sketch" ref={sketchRef}>
      <div className="ta-sketch__head">
        <span>
          示意图 · {itinerary ? '仅示意顺序' : `${located.length} 个地点`}
          {located.length > 0 && visible.places.length > located.length ? ` · 另有 ${visible.places.length - located.length} 个地点暂无坐标` : ''}
          {!itinerary && focusedPlace ? ` · 聚焦：${focusedPlace.name}` : ''}
        </span>
        {!itinerary && spotKey && onClearSpot ? (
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
      <div className="ta-sketch__stage" ref={stageRef}>
        {located.length === 0 ? (
          <div className="ta-map-fallback" data-testid="map-fallback" data-empty="true" role="status">
            <div className="ta-map-fallback__head">{mapEmptyText(visible.places, filter)}</div>
            {onClearFilter ? <button type="button" className="ta-map-degraded__switch" onClick={onClearFilter}>清除筛选</button> : null}
          </div>
        ) : null}
        <div
          ref={viewRef}
          className={`ta-sketch__view${dragging ? ' ta-sketch__view--dragging' : ''}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={(ev) => {
            if (dragRef.current) endDrag(ev);
          }}
          onDoubleClick={handleDoubleClick}
          onClick={handleViewClick}
          data-testid="map-sketch-view"
          hidden={located.length === 0}
        >
          <div className="ta-sketch__tiles">
            {tiles
              .filter((tile) => located.length > 0 && !failedTiles.has(tile.href))
              .map((tile) => (
                <img
                  key={tile.key}
                  alt=""
                  src={tile.href}
                  referrerPolicy="no-referrer"
                  draggable={false}
                  onError={() => {
                    setFailedTiles((prev) => {
                      if (prev.has(tile.href)) return prev;
                      const next = new Set(prev);
                      next.add(tile.href);
                      return next;
                    });
                  }}
                  style={{
                    left: tile.left,
                    top: tile.top,
                    width: tile.size,
                    height: tile.size,
                  }}
                />
              ))}
          </div>
          <svg
            ref={svgRef}
            className="ta-sketch__canvas"
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio="none"
            role="img"
            aria-label="地图"
          >
            {(highlighted.size
              ? [
                  ...layout.lines.filter((line) => !highlighted.has(line.id)),
                  ...layout.lines.filter((line) => highlighted.has(line.id)),
                ]
              : layout.lines
            ).map((line) => {
              const active = highlighted.has(line.id);
              const dimmed = highlighted.size > 0 && !active;
              const color = payload.mode_colors[line.mode] ?? 'var(--muted)';
              const dx = line.x2 - line.x1;
              const dy = line.y2 - line.y1;
              const length = Math.hypot(dx, dy);
              const arrowSize = active ? 9 : 6;
              return (
                <g
                  key={`line-${line.id}`}
                  data-line-id={line.id}
                  data-line-mode={line.mode}
                  data-line-active={active ? 'true' : undefined}
                >
                  {active ? (
                    <line
                      x1={line.x1}
                      y1={line.y1}
                      x2={line.x2}
                      y2={line.y2}
                      stroke="var(--card)"
                      strokeWidth={12}
                      strokeLinecap="round"
                      opacity={0.95}
                    />
                  ) : null}
                  <line
                    x1={line.x1}
                    y1={line.y1}
                    x2={line.x2}
                    y2={line.y2}
                    stroke={color}
                    strokeWidth={active ? 7 : 3}
                    strokeLinecap="round"
                    opacity={active ? 1 : dimmed ? 0.2 : 0.85}
                  />
                  {length > 0.001 ? (
                    <path
                      d={`M ${arrowSize} 0 L ${-arrowSize * 0.72} ${-arrowSize * 0.68} L ${-arrowSize * 0.72} ${arrowSize * 0.68} Z`}
                      transform={`translate(${(line.x1 + line.x2) / 2} ${(line.y1 + line.y2) / 2}) rotate(${((Math.atan2(dy, dx) * 180) / Math.PI).toFixed(1)})`}
                      fill={color}
                      stroke="var(--card)"
                      strokeWidth={active ? 1.5 : 1}
                      opacity={active ? 1 : dimmed ? 0.25 : 0.85}
                      pointerEvents="none"
                    />
                  ) : null}
                  {/* 透明粗线是点击 / 拖拽热区，细线在触屏上几乎点不中 */}
                  <line
                    x1={line.x1}
                    y1={line.y1}
                    x2={line.x2}
                    y2={line.y2}
                    stroke="transparent"
                    strokeWidth={14}
                    data-segment-id={line.id}
                    style={{ cursor: 'pointer' }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (dragMovedRef.current) {
                        dragMovedRef.current = false;
                        return;
                      }
                      selectSegment(line.id);
                    }}
                  />
                </g>
              );
            })}
            {layout.points.map((point) => {
              const active = itinerary
                ? highlightedKey === point.key || (!highlightedKey && activeSegmentKeys.includes(point.key))
                : focus.has(point.key) || hover === point.key;
              const label = labels.get(point.key);
              const flip = point.x > w - 160;
              const labelX = active ? point.x + (flip ? -10 : 10) : label?.x;
              const labelY = active ? point.y + 4 : label?.y;
              const labelAnchor = active ? (flip ? 'end' : 'start') : label?.anchor;
              return (
                <g
                  key={point.key}
                  className="ta-sketch__place"
                  onMouseEnter={() => { setHover(point.key); onPreviewPlace?.(point.key); }}
                  onMouseLeave={() => { setHover(null); onPreviewPlace?.(''); }}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (dragMovedRef.current) {
                      dragMovedRef.current = false;
                      return;
                    }
                    onSelectPlace?.(point.key);
                  }}
                >
                  <title>{point.name}</title>
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={active ? 8 : 5}
                    fill="var(--accent)"
                    stroke="var(--card)"
                    strokeWidth={active ? 3 : 2}
                    data-key={point.key}
                    style={{ cursor: 'pointer' }}
                  />
                  {label || active ? (
                    <text
                      x={labelX}
                      y={labelY}
                      textAnchor={labelAnchor}
                      className={
                        active ? 'ta-sketch__label ta-sketch__label--on' : 'ta-sketch__label'
                      }
                    >
                      {point.name}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        </div>
        {located.length > 0 ? <div className="ta-sketch__zoom">
          <button
            type="button"
            title="放大"
            aria-label="放大"
            onClick={() => zoomAt(1, w / 2, h / 2)}
          >
            ＋
          </button>
          <button
            type="button"
            title="缩小"
            aria-label="缩小"
            onClick={() => zoomAt(-1, w / 2, h / 2)}
          >
            －
          </button>
          {!itinerary && <button type="button" title="回到全程视野" aria-label="回到全程视野" onClick={resetView}>
            ⟲
          </button>}
        </div> : null}
      </div>
    </div>
  );
}

export default SketchMap;
