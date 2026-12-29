/**
 * 行程卡片坐标图标叠加层（不重画行程内容，只叠 DOM）。
 * ---------------------------------------------------------------
 * 同源渲染红线：行程正文只能由 `@tripatlas/core/renderer` 产出，React 侧不能在
 * 卡片里重画一套坐标信息。因此像「记一笔」叠加层一样，观察渲染宿主的 DOM，
 * 在没有独立地图入口的景点 / 活动卡片（`.nodebody[data-place-key]`，渲染器给 `.livenode[data-kind="spot"]`
 * 输出的卡片体）与交通卡片（`.mini[data-segment-id]`）内部右侧注入一个坐标图标：
 * - 有坐标：强调色图标（近似坐标虚线描边），aria-label「修改坐标」；
 * - 未定位：灰色图标，aria-label「补全坐标」；
 * - 只读：渲染为不可点击的状态图标（`<span role="img">`）。
 *
 * 交通卡片同时代表起点 / 终点：缺坐标的一端优先作为图标代表（点击后确认条 /
 * 手工弹层默认停在该端，仍可切到另一端），两端都有坐标时代表起点。
 *
 * 注入节点带 `data-ta-overlay="coord"` 与 `data-ti-edit="coord"`，渲染器运行时与
 * inlineEdit 的点击分派都会跳过；渲染器重画 `#daylist` 后由 MutationObserver 重新装饰。
 */
import { useCallback, useEffect, useRef } from 'react';
import {
  COORDINATE_PIN_PATH,
  coordinateStatusLabel,
  type CoordinateGeoStatus,
} from './CoordinateStatus.js';
import {
  resolveSegmentCoordinateTarget,
  resolveSpotCoordinateTarget,
} from './coordinateTargets.js';
import { trimRowActions } from '../../lib/rowActions.js';

/** 注入节点标记属性（inlineEdit / 渲染器运行时据此跳过，cleanup 时整体扫掉）。 */
const INJECTED_ATTRIBUTE = 'data-ti-edit';
const OVERLAY_ATTRIBUTE = 'data-ta-overlay';
/** 卡片预留右侧图标槽位时追加的类名。 */
const CARD_CLASS = 'ta-coord-card';
/** 操作容器类名（与行内编辑层共用，见 `lib/rowActions.ts`）。 */
const ROW_ACTIONS_CLASS = 'ta-row-actions';
/** 注入按钮基础类名（复用 CoordinateStatus 的视觉 token）。 */
const BUTTON_BASE_CLASS = 'ta-coord-status ta-coord-status--sm ta-coord-overlay__btn';

/** 叠加层按钮 `data-testid`（唯一，按 data-coord-* 区分地点 / 交通段）。 */
export const COORD_OVERLAY_BUTTON_TESTID = 'coord-overlay-btn';

/** 叠加层读取的地点最少字段（可直接传 `TripData['places']`）。 */
export interface CoordinateOverlayPlace {
  key: string;
  lat?: number;
  lng?: number;
  geo_status?: string | null;
  source?: string | null;
}

/** 叠加层读取的交通段最少字段（可直接传 `TripData['segments']`）。 */
export interface CoordinateOverlaySegment {
  id: string;
  from_key: string;
  to_key: string;
}

/** 坐标图标叠加层属性。 */
export interface CoordinateOverlayProps {
  /** 渲染宿主元素（`TripSurface` 的根，`innerHTML` 会被整体替换但元素常在）。 */
  host: HTMLElement | null;
  /** 行程地点（读取坐标 / geo_status / source）。 */
  places: readonly CoordinateOverlayPlace[];
  /** 交通段（缺 data-from/data-to 时按 data-segment-id 查找起终点）。 */
  segments?: readonly CoordinateOverlaySegment[];
  /**
   * 点击图标：placeKey 为要打开的地点；relatedKeys 为同一卡片关联的地点
   * （交通卡片传 [起点, 终点]，供确认条 / 手工弹层切换两端）。
   */
  onPick?: (placeKey: string, relatedKeys?: readonly string[]) => void;
  /** 只读：只显示不可点击的状态图标（未传 onPick 时默认只读）。 */
  readOnly?: boolean;
}

/** 单个图标的渲染信息。 */
interface ButtonInfo {
  kind: 'spot' | 'segment';
  targetKey: string;
  status: CoordinateGeoStatus;
  source?: string;
  relatedKeys?: readonly string[];
  segmentId?: string;
  fromKey?: string;
  toKey?: string;
}

/** 创建定位图标（内联 SVG，与 CoordinateStatus 同一路径）。 */
function createPinIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ta-coord-status__icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', COORDINATE_PIN_PATH);
  svg.appendChild(path);
  return svg;
}

/** 写入或移除属性（值相同不重复写，避免无效 DOM 变更）。 */
function setAttr(el: Element, name: string, value: string | null | undefined): void {
  if (value === null || value === undefined || value === '') {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * 行程卡片坐标图标叠加层。
 *
 * 只在桌面端由 `TripSurface` 提供保存回调或只读开关时挂载（手机端由地图抽屉
 * 承接坐标编辑）；不挂载时完全不改渲染器挂载出来的 DOM（保持同源渲染逐字节一致）。
 */
export function CoordinateOverlay({
  host,
  places,
  segments = [],
  onPick,
  readOnly = false,
}: CoordinateOverlayProps): JSX.Element | null {
  const interactive = !readOnly && typeof onPick === 'function';
  /** 最新数据与回调：装饰器只挂一次，点击与重装饰都从 ref 读取。 */
  const latest = useRef({ places, segments, onPick, interactive });
  latest.current = { places, segments, onPick, interactive };

  /** 装饰一次宿主 DOM（幂等；只创建缺失图标，不改动行程正文）。 */
  const decorate = useCallback((): void => {
    if (!host) return;
    const api = latest.current;
    const placeByKey = new Map(api.places.map((place) => [place.key, place]));
    const segmentByKey = new Map((api.segments ?? []).map((segment) => [segment.id, segment]));

    /** 取得或创建卡片右上角的共享操作容器（与行内编辑图标并排）。 */
    const actionsOf = (card: HTMLElement): HTMLElement => {
      for (const child of Array.from(card.children)) {
        if (child instanceof HTMLElement && child.classList.contains(ROW_ACTIONS_CLASS)) return child;
      }
      const bar = document.createElement('div');
      bar.className = ROW_ACTIONS_CLASS;
      bar.setAttribute('data-ta-row-actions', '');
      card.appendChild(bar);
      card.classList.add('ta-row-card');
      return bar;
    };

    /** 创建或更新卡片内的坐标图标。 */
    const upsert = (card: HTMLElement, info: ButtonInfo): void => {
      const wantedTag = api.interactive ? 'BUTTON' : 'SPAN';
      const existing = card.querySelector<HTMLElement>(`[data-coord-overlay="${info.kind}"]`);
      let el: HTMLElement;
      if (existing && existing.tagName === wantedTag) {
        el = existing;
      } else {
        existing?.remove();
        el = document.createElement(api.interactive ? 'button' : 'span');
        if (api.interactive) (el as HTMLButtonElement).type = 'button';
        el.appendChild(createPinIcon());
        el.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const current = latest.current;
          if (!current.interactive) return;
          const targetKey = el.getAttribute('data-coord-place') ?? '';
          if (targetKey === '') return;
          const relatedAttr = el.getAttribute('data-coord-related') ?? '';
          const related = relatedAttr.split(',').filter((key) => key !== '');
          current.onPick?.(targetKey, related.length > 1 ? related : undefined);
        });
      }
      // 统一放进共享操作容器，避免与行内编辑图标各自绝对定位而互相覆盖。
      // 已存在的按钮（只读态切换等）保持在原容器中，仅在父级不对时迁移。
      const bar = actionsOf(card);
      if (el.parentElement !== bar) bar.appendChild(el);

      const located = info.status !== 'unresolved';
      const statusLabel = coordinateStatusLabel({
        located,
        geoStatus: info.status,
        source: info.source,
      });
      const aria = api.interactive ? (located ? '修改坐标' : '补全坐标') : statusLabel;
      // 缺失 / 近似需要一眼可见：图标旁带精简文字，其余状态保持纯图标。
      const badge = info.status === 'unresolved' ? '未定位' : info.status === 'approximate' ? '近似' : '';
      let labelEl = el.querySelector<HTMLElement>('.ta-coord-status__label');
      if (badge !== '') {
        if (!labelEl) {
          labelEl = document.createElement('span');
          labelEl.className = 'ta-coord-status__label';
          el.appendChild(labelEl);
        }
        labelEl.textContent = badge;
      } else if (labelEl) {
        labelEl.remove();
        labelEl = null;
      }
      el.className = [
        BUTTON_BASE_CLASS,
        `ta-coord-status--${info.status}`,
        badge !== '' ? 'ta-coord-status--labeled' : '',
        api.interactive ? '' : 'ta-coord-status--static',
      ]
        .filter(Boolean)
        .join(' ');
      card.classList.toggle(`${CARD_CLASS}--labeled`, badge !== '');
      setAttr(el, 'data-testid', COORD_OVERLAY_BUTTON_TESTID);
      setAttr(el, 'data-coord-overlay', info.kind);
      setAttr(el, 'data-coord-kind', info.kind);
      setAttr(el, 'data-coord-place', info.targetKey);
      setAttr(el, 'data-geo-status', info.status);
      setAttr(el, 'data-coord-source', info.source ?? null);
      setAttr(
        el,
        'data-coord-related',
        info.relatedKeys && info.relatedKeys.length > 1 ? info.relatedKeys.join(',') : null,
      );
      setAttr(el, 'data-coord-segment', info.segmentId ?? null);
      setAttr(el, 'data-coord-from', info.fromKey ?? null);
      setAttr(el, 'data-coord-to', info.toKey ?? null);
      setAttr(el, 'aria-label', aria);
      setAttr(el, 'title', aria);
      setAttr(el, 'role', el.tagName === 'SPAN' ? 'img' : null);
      setAttr(el, OVERLAY_ATTRIBUTE, 'coord');
      setAttr(el, INJECTED_ATTRIBUTE, 'coord');
    };

    /* 1) 景点 / 活动卡片：渲染器输出的 .nodebody[data-place-key]（.spot[data-key] 在内） */
    for (const card of host.querySelectorAll<HTMLElement>(
      '.livenode[data-kind="spot"] .nodebody[data-place-key]',
    )) {
      const placeKey = card.getAttribute('data-place-key') ?? '';
      if (placeKey === '') continue;
      // 已有地图入口的地点在地图上修改坐标；卡片只补未定位入口。
      if (card.querySelector('[data-ta-overlay="place-map"]')) {
        card.querySelector('[data-coord-overlay="spot"]')?.remove();
        card.classList.remove(CARD_CLASS, `${CARD_CLASS}--labeled`);
        continue;
      }
      const info = resolveSpotCoordinateTarget(placeKey, placeByKey.get(placeKey));
      if (!info) continue;
      card.classList.add(CARD_CLASS);
      upsert(card, {
        kind: 'spot',
        targetKey: info.targetKey,
        status: info.status,
        ...(info.source ? { source: info.source } : {}),
      });
    }

    /* 2) 交通卡片：.mini[data-segment-id]，缺坐标的一端优先，否则代表起点 */
    for (const mini of host.querySelectorAll<HTMLElement>('.mini[data-segment-id]')) {
      const segmentId = mini.getAttribute('data-segment-id') ?? '';
      const segment = segmentByKey.get(segmentId);
      const fromKey = mini.getAttribute('data-from') ?? segment?.from_key ?? '';
      const toKey = mini.getAttribute('data-to') ?? segment?.to_key ?? '';
      if (fromKey === '' && toKey === '') continue;
      const info = resolveSegmentCoordinateTarget(fromKey, toKey, placeByKey);
      if (!info) continue;
      mini.classList.add(CARD_CLASS);
      upsert(mini, {
        kind: 'segment',
        targetKey: info.targetKey,
        status: info.status,
        ...(info.source ? { source: info.source } : {}),
        relatedKeys: info.relatedKeys,
        segmentId,
        fromKey,
        toKey,
      });
    }
  }, [host]);

  useEffect(() => {
    if (!host) return undefined;
    let disposed = false;
    let observer: MutationObserver | null = null;

    const run = (): void => {
      if (disposed) return;
      if (observer) observer.disconnect();
      decorate();
      if (observer) observer.observe(host, { childList: true, subtree: true });
    };

    run();
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => run());
      observer.observe(host, { childList: true, subtree: true });
    }

    return () => {
      disposed = true;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      // 宿主 DOM 里的注入节点全部撤掉，不留「点不动的图标」。
      for (const node of host.querySelectorAll(`[${OVERLAY_ATTRIBUTE}="coord"]`)) node.remove();
      for (const card of host.querySelectorAll(`.${CARD_CLASS}`)) {
        card.classList.remove(CARD_CLASS);
        card.classList.remove(`${CARD_CLASS}--labeled`);
      }
      // 只回收空的操作容器；编辑图标仍在时保留容器与卡片留白类。
      for (const card of host.querySelectorAll('.ta-row-card')) {
        const bar = Array.from(card.children).find(
          (child) => child instanceof HTMLElement && child.classList.contains(ROW_ACTIONS_CLASS),
        );
        if (bar && bar.childElementCount === 0) bar.remove();
      }
      for (const card of host.querySelectorAll('.ta-row-card')) trimRowActions(card);
    };
  }, [host, decorate]);

  // 数据 / 只读态变化时刷新图标状态（不重挂 DOM）。
  useEffect(() => {
    decorate();
  }, [decorate, places, segments, onPick, readOnly]);

  return null;
}

export default CoordinateOverlay;
