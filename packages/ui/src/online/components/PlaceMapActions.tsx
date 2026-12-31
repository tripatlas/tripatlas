import { useLayoutEffect, useRef } from 'react';
import type { TripData } from '@tripatlas/core/types';
import { ensureRowActions, trimRowActions } from '../lib/rowActions.js';
import { MAP_PIN_PATH } from './Icon.js';
import type { StopRef } from './ItineraryMap.js';
import './PlaceMapActions.css';

const BUTTON = '[data-ta-overlay="place-map"]';
const TITLE = '#daylist .nodebody .spot[data-key]';

function createPin(doc: Document, size: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
  })) svg.setAttribute(name, value);
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', MAP_PIN_PATH);
  svg.append(path);
  return svg;
}

function createButton(doc: Document): HTMLButtonElement {
  const button = doc.createElement('button');
  button.className = 'ta-row-action ta-place-map-action';
  button.type = 'button';
  button.setAttribute('data-ta-overlay', 'place-map');
  button.append(createPin(doc, '18'));
  return button;
}

/** 与坐标/编辑装饰一样，同源渲染器可随时整块替换正文；外部树内不挂 React Portal。 */
export function PlaceMapActions({ host, places, dialog, onLocate }: {
  host: HTMLElement | null;
  places: TripData['places'];
  dialog: boolean;
  onLocate: (stop: StopRef, button: HTMLButtonElement) => void;
}): null {
  const latest = useRef({ places, dialog, onLocate });
  latest.current = { places, dialog, onLocate };
  const refresh = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    if (!host) return;
    const observer = new MutationObserver(() => sync());
    const sync = (): void => {
      observer.disconnect();
      const { places: currentPlaces, dialog: opensDialog } = latest.current;
      const placeByKey = new Map(currentPlaces.map((place) => [place.key, place]));
      const editing = host.dataset.taEditing === '1';
      for (const segment of host.querySelectorAll<HTMLElement>('#daylist .mini[data-segment-id]')) {
        segment.tabIndex = editing ? -1 : 0;
        if (editing) segment.removeAttribute('role');
        else segment.setAttribute('role', 'button');
      }
      for (const title of host.querySelectorAll<HTMLElement>(TITLE)) {
        // 窄屏与编辑态的标题只供「跳到这一站」还焦；桌面浏览可选中尚无坐标的站点。
        title.classList.remove('spot-link');
        title.removeAttribute('role');
        title.removeAttribute('data-map-card');
        title.removeAttribute('aria-label');
        title.removeAttribute('aria-pressed');
        title.tabIndex = -1;
        const place = placeByKey.get(title.dataset.key ?? '');
        const card = title.closest<HTMLElement>('.nodebody')!;
        const badge = card.querySelector('.ta-place-unlocated');
        const currentButton = card.querySelector<HTMLButtonElement>(BUTTON);
        const located = place && place.geo_status !== 'unresolved' &&
          typeof place.lat === 'number' && typeof place.lng === 'number' &&
          Number.isFinite(place.lat) && Number.isFinite(place.lng) &&
          Math.abs(place.lat) <= 90 && Math.abs(place.lng) <= 180;
        if (place && !opensDialog && !editing) {
          title.tabIndex = 0;
          title.setAttribute('data-map-card', '');
          title.setAttribute('role', 'button');
          title.setAttribute('aria-label', located ? `在地图上查看${place.name}` : `选择站点${place.name}（暂无坐标）`);
          title.setAttribute('aria-pressed', String(title.classList.contains('on')));
        }
        if (!located || (!opensDialog && editing)) {
          const showBadge = place && !opensDialog && !editing && !card.querySelector('[data-coord-overlay]');
          if (!showBadge) badge?.remove();
          if (showBadge && !badge) {
            const status = host.ownerDocument.createElement('span');
            status.className = 'ta-place-unlocated ta-coord-status ta-coord-status--unresolved ta-coord-status--labeled ta-coord-status--static';
            status.title = '未定位';
            status.setAttribute('role', 'img');
            status.setAttribute('aria-label', status.title);
            status.append(createPin(host.ownerDocument, '15'), status.title);
            ensureRowActions(card).append(status);
          }
          currentButton?.remove();
          trimRowActions(card);
          continue;
        }
        badge?.remove();
        const label = `在地图上查看${place.name}`;
        if (!opensDialog) {
          currentButton?.remove();
          trimRowActions(card);
          continue;
        }
        const button = currentButton ?? createButton(host.ownerDocument);
        button.setAttribute('aria-label', label);
        button.title = place.geo_status === 'approximate' ? `${label}（近似位置）` : label;
        button.classList.toggle('ta-place-map-action--approximate', place.geo_status === 'approximate');
        button.setAttribute('aria-haspopup', 'dialog');
        if (!currentButton) ensureRowActions(card).append(button);
      }
      observer.observe(host, { subtree: true, childList: true, attributeFilter: ['data-ta-editing'] });
    };
    const onClick = (event: MouseEvent): void => {
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(BUTTON) : null;
      if (!button) return;
      const key = button.closest<HTMLElement>('.nodebody')?.dataset.placeKey;
      const dayNo = Number(button.closest<HTMLElement>('.daycard')?.dataset.d);
      const nodeKey = button.closest<HTMLElement>('[data-live-node]')?.dataset.liveNode;
      if (key && dayNo > 0) latest.current.onLocate({ dayNo, key, nodeKey }, button);
    };
    host.addEventListener('click', onClick);
    refresh.current = sync;
    sync();
    return () => {
      refresh.current = undefined;
      observer.disconnect();
      host.removeEventListener('click', onClick);
      for (const button of host.querySelectorAll(`${BUTTON}, .ta-place-unlocated`)) {
        const card = button.closest('.nodebody');
        button.remove();
        if (card) trimRowActions(card);
      }
      for (const title of host.querySelectorAll<HTMLElement>(TITLE)) {
        title.removeAttribute('data-map-card');
        title.removeAttribute('aria-label');
        title.removeAttribute('aria-pressed');
        title.classList.add('spot-link');
        title.setAttribute('role', 'button');
        title.tabIndex = 0;
      }
      for (const segment of host.querySelectorAll<HTMLElement>('#daylist .mini[data-segment-id]')) {
        segment.setAttribute('role', 'button');
        segment.tabIndex = 0;
      }
    };
  }, [host]);

  useLayoutEffect(() => { refresh.current?.(); }, [places, dialog]);
  return null;
}
