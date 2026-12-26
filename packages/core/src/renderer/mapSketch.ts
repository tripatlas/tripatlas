/**
 * 行程地图（**真底图 + 无密钥**）。
 * ---------------------------------------------------------------
 * 【为什么渲染产物里不能像 App 那样加载地图 SDK】
 * 渲染产物是一个**离线单文件**，会被转发、会被双击打开（`file://`）：
 * - 高德 JS API 的 key 是**浏览器端公开凭证**，写进产物等于把 key 分发给每个拿到
 * 文件的人（还会随转发扩散）——用户明确要求「不能暴露 key」；
 * - 腾讯 GL 直连在我们自己的域名下会盖「当前产品鉴权失败」水印，`file://` 下更是直接报错。
 * 所以「渲染产物里跑地图 SDK」这条路不能走。
 *
 * 【这里的做法：内联高德公开瓦片 + SVG 覆盖层】
 * - 底图：高德网页版使用的**公开栅格瓦片**（`webrd0x.is.autonavi.com/appmaptile`），
 * 不需要任何 key，坐标系就是 GCJ-02（与行程数据一致，不用纠偏）；
 * - 覆盖层：落点、连线、标签画在同一个 `<svg>` 里（`<image>` 拼瓦片 + 几何图形），
 * 天然对齐、随容器缩放，不需要任何第三方库；
 * - 离线/瓦片被拦：`<image>` 加载失败即空白，底下垫了浅色底 + 点线仍在，
 * 页面底部也写明「离线时仅显示示意图」——不报错、不白屏。
 *
 * 【配色】线段颜色取自 `PROTECTED_TOKENS`（与页内图例同一张表），此处不硬编码。
 */

import type { TripData } from '../types/index.js';
import { PROTECTED_TOKENS } from '../styles/tokens.js';

/** 瓦片边长（高德公开瓦片固定 256）。 */
const TILE = 256;

/** 视口预算（viewBox 的像素上限，决定选哪一级 zoom）。 */
const MAX_W = 1024;
const MAX_H = 640;

/** zoom 上下限（太高会拉一屏几十张瓦片，太低看不清城市）。 */
const MIN_Z = 3;
const MAX_Z = 12;

/** 交通方式中文（图例）。 */
const MODE_TEXT: Readonly<Record<string, string>> = {
  air: '飞机',
  road: '公路',
  city: '城际',
  walk: '步行',
  within: '市内',
};

/** 一个落点（画布坐标）。 */
interface Point {
  key: string;
  name: string;
  x: number;
  y: number;
}

/** 一条线段（画布坐标）。 */
interface Line {
  id: string;
  mode: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 转义 XML 文本（地点名可能带 `&` `<`）。 */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 经纬度 → Web 墨卡托世界像素（GCJ-02 直接用，高德瓦片就是这套投影）。
 *
 * App 端降级图与渲染器复用：投影只有一份，避免两处各算一套。
 *
 * @param lng 经度（GCJ-02）
 * @param lat 纬度（GCJ-02）
 * @param zoom 缩放级别
 */
export function worldXY(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const size = TILE * 2 ** zoom;
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = (clamped * Math.PI) / 180;
  return {
    x: ((lng + 180) / 360) * size,
    y: ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * size,
  };
}

/**
 * 瓦片地址（高德公开栅格瓦片，**无 key**）。
 *
 * @param x 瓦片列号
 * @param y 瓦片行号
 * @param z 缩放级别
 */
export function amapTileUrl(x: number, y: number, z: number): string {
  const host = `webrd0${((x + y) % 4) + 1}.is.autonavi.com`;
  return `https://${host}/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${x}&y=${y}&z=${z}`;
}

export interface TileLayout {
  /** 缩放级别。 */
  z: number;
  /** 瓦片网格原点（世界像素，已对齐到 256 的整数倍）。 */
  ox: number;
  oy: number;
  /** 网格列数 / 行数。 */
  cols: number;
  rows: number;
  /** 画布尺寸（像素，= cols*256 × rows*256）。 */
  w: number;
  h: number;
}

/**
 * 选一个「刚好装下所有落点」的 zoom，并算出瓦片网格。
 *
 * @param lngs 经度集合
 * @param lats 纬度集合
 */
export function planTiles(lngs: readonly number[], lats: readonly number[]): TileLayout {
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);

  let z = MAX_Z;
  for (; z > MIN_Z; z -= 1) {
    const a = worldXY(minLng, maxLat, z);
    const b = worldXY(maxLng, minLat, z);
    if (Math.abs(b.x - a.x) <= MAX_W && Math.abs(b.y - a.y) <= MAX_H) break;
  }
  // 单点（跨度为 0）时上面会一路退到 MIN_Z，这里重新给一个城市级视野
  if (maxLng - minLng < 1e-6 && maxLat - minLat < 1e-6) z = 11;

  const a = worldXY(minLng, maxLat, z);
  const b = worldXY(maxLng, minLat, z);
  const ox = Math.floor(Math.min(a.x, b.x) / TILE) * TILE;
  const oy = Math.floor(Math.min(a.y, b.y) / TILE) * TILE;
  const cols = Math.max(1, Math.ceil((Math.max(a.x, b.x) - ox) / TILE));
  const rows = Math.max(1, Math.ceil((Math.max(a.y, b.y) - oy) / TILE));
  return { z, ox, oy, cols, rows, w: cols * TILE, h: rows * TILE };
}

/**
 * 生成行程地图。
 *
 * 标签做**贪心避让**：按地点类型重要度（城市/机场 → 住宿 → 景点）逐个尝试放置，
 * 与已放置的标签框相交就跳过 —— 一趟行程 30+ 个地点，全画标签就是一团黑。
 * 被跳过的点仍有 `<title>`，鼠标悬停能看到名字。
 *
 * @param data 行程数据
 * @returns HTML 片段（没有坐标时给一句提示）
 */
export function renderMapSvg(data: TripData): string {
  const located = data.places.filter(
    (place) => place.lat !== undefined && place.lng !== undefined,
  );
  if (located.length === 0) {
    return `<div class="maphint">这条行程还没有可显示的地点。</div>`;
  }

  const box = planTiles(
    located.map((place) => place.lng as number),
    located.map((place) => place.lat as number),
  );

  /** 落点 → 画布坐标（相对瓦片原点）。 */
  const toXY = (lng: number, lat: number): { x: number; y: number } => {
    const p = worldXY(lng, lat, box.z);
    return {
      x: Math.round((p.x - box.ox) * 10) / 10,
      y: Math.round((p.y - box.oy) * 10) / 10,
    };
  };

  /* ── 瓦片 ─────────────────────────────────────────── */
  const tiles: string[] = [];
  for (let row = 0; row < box.rows; row += 1) {
    for (let col = 0; col < box.cols; col += 1) {
      const tx = box.ox / TILE + col;
      const ty = box.oy / TILE + row;
      tiles.push(
        `<image x="${col * TILE}" y="${row * TILE}" width="${TILE}" height="${TILE}" ` +
          `href="${amapTileUrl(tx, ty, box.z)}" referrerpolicy="no-referrer" ` +
          `preserveAspectRatio="none"/>`,
      );
    }
  }

  /* ── 落点与连线 ───────────────────────────────────── */
  const points: Point[] = located.map((place) => ({
    key: place.key,
    name: place.name,
    ...toXY(place.lng as number, place.lat as number),
  }));

  const byKey = new Map(located.map((place) => [place.key, place]));
  const lines: Line[] = [];
  for (const segment of data.segments) {
    const from = byKey.get(segment.from_key);
    const to = byKey.get(segment.to_key);
    if (!from || !to) continue;
    if (from.lat === undefined || from.lng === undefined) continue;
    if (to.lat === undefined || to.lng === undefined) continue;
    const a = toXY(from.lng, from.lat);
    const b = toXY(to.lng, to.lat);
    lines.push({ id: segment.id, mode: segment.mode, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }

  /* ── 标签避让 ─────────────────────────────────────── */
  const priority: Readonly<Record<string, number>> = {
    city: 0,
    airport: 1,
    station: 2,
    port: 3,
    hotel: 4,
    spot: 5,
  };
  const typeOf = new Map(data.places.map((place) => [place.key, place.type]));
  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const labels = new Map<string, { x: number; y: number; anchor: 'start' | 'end' }>();
  const ordered = [...points].sort(
    (a, b) =>
      (priority[typeOf.get(a.key) ?? ''] ?? 9) - (priority[typeOf.get(b.key) ?? ''] ?? 9) ||
      a.y - b.y,
  );
  for (const point of ordered) {
    const width = Math.min(180, point.name.length * 11 + 8);
    const flip = point.x > box.w - width - 20;
    const x = flip ? point.x - 8 : point.x + 8;
    const rect = {
      x1: flip ? x - width : x,
      y1: point.y - 11,
      x2: flip ? x : x + width,
      y2: point.y + 5,
    };
    const clash = placed.some(
      (item) => !(rect.x2 < item.x1 || rect.x1 > item.x2 || rect.y2 < item.y1 || rect.y1 > item.y2),
    );
    if (clash) continue;
    placed.push(rect);
    labels.set(point.key, { x, y: point.y + 4, anchor: flip ? 'end' : 'start' });
  }

  const lineSvg = lines
    .map((line) => {
      const color =
        PROTECTED_TOKENS[`--${line.mode}` as keyof typeof PROTECTED_TOKENS] ?? '#64748b';
      const dx = line.x2 - line.x1;
      const dy = line.y2 - line.y1;
      const arrow =
        Math.abs(dx) + Math.abs(dy) > 0.001
          ? `<polygon points="6,0 -4.3,-4.1 -4.3,4.1" fill="${color}" stroke="#fff" stroke-width="1" ` +
            `opacity=".85" transform="translate(${(line.x1 + line.x2) / 2} ${(line.y1 + line.y2) / 2}) ` +
            `rotate(${((Math.atan2(dy, dx) * 180) / Math.PI).toFixed(1)})"/>`
          : '';
      return (
        `<line x1="${line.x1}" y1="${line.y1}" x2="${line.x2}" y2="${line.y2}" ` +
        `stroke="${color}" stroke-width="3" stroke-linecap="round" opacity=".85"/>` +
        arrow
      );
    })
    .join('');

  const dotSvg = points
    .map((point) => {
      const label = labels.get(point.key);
      const text = label
        ? `<text x="${label.x}" y="${label.y}" text-anchor="${label.anchor}" class="mpsvg__lb">${esc(point.name)}</text>`
        : '';
      return (
        `<g><title>${esc(point.name)}</title>` +
        `<circle cx="${point.x}" cy="${point.y}" r="5" fill="#0f766e" stroke="#fff" stroke-width="2"/>` +
        `${text}</g>`
      );
    })
    .join('');

  const legend = (Object.keys(MODE_TEXT) as string[])
    .map((mode) => {
      const color =
        PROTECTED_TOKENS[`--${mode}` as keyof typeof PROTECTED_TOKENS] ?? '#64748b';
      return `<span class="mpsvg__lg"><i style="background:${color}"></i>${MODE_TEXT[mode]}</span>`;
    })
    .join('');

  return (
    `<div class="mpsvg">` +
    `<div class="mpsvg__head"><span>地图 · ${points.length} 个地点</span>` +
    `<span class="mpsvg__lgs">${legend}</span></div>` +
    `<div class="mpsvg__stage">` +
    `<svg class="mpsvg__canvas" viewBox="0 0 ${box.w} ${box.h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="地图">` +
    `<rect width="${box.w}" height="${box.h}" fill="#eef2f5"/>` +
    tiles.join('') +
    lineSvg +
    dotSvg +
    `</svg>` +
    `</div>` +
    `</div>`
  );
}
