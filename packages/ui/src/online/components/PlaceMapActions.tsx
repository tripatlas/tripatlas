import { useLayoutEffect, useRef } from 'react';
import type { TripData } from '@tripatlas/core/types';
import { ensureRowActions, trimRowActions } from '../lib/rowActions.js';
import { MAP_PIN_PATH } from './Icon.js';
import type { StopRef } from './ItineraryMap.js';
import './PlaceMapActions.css';

const BUTTON = '[data-ta-overlay="place-map"]';
const TITLE = '#daylist .nodebody .spot[data-key]';

function createButton(doc: Document): HTMLButtonElement {
  const button = doc.createElement('button');
  button.className = 'ta-row-action ta-place-map-action';
  button.type = 'button';
  button.setAttribute('data-ta-overlay', 'place-map');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
  })) svg.setAttribute(name, value);
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', MAP_PIN_PATH);
  svg.append(path);
  button.append(svg);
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
      for (const title of host.querySelectorAll<HTMLElement>(TITLE)) {
        // 静态阅读文字不再是伪按钮，但「查看这一站」仍可编程聚焦。
        title.classList.remove('spot-link');
        title.removeAttribute('role');
        title.tabIndex = -1;
        const place = placeByKey.get(title.dataset.key ?? '');
        const card = title.closest<HTMLElement>('.nodebody')!;
        const currentButton = card.querySelector<HTMLButtonElement>(BUTTON);
        if (!place || place.geo_status === 'unresolved' ||
            typeof place.lat !== 'number' || typeof place.lng !== 'number' ||
            !Number.isFinite(place.lat) || !Number.isFinite(place.lng) ||
            Math.abs(place.lat) > 90 || Math.abs(place.lng) > 180) {
          currentButton?.remove();
          trimRowActions(card);
          continue;
        }
        const button = currentButton ?? createButton(host.ownerDocument);
        const label = `在地图上查看${place.name}`;
        button.setAttribute('aria-label', label);
        button.title = place.geo_status === 'approximate' ? `${label}（近似位置）` : label;
        button.classList.toggle('ta-place-map-action--approximate', place.geo_status === 'approximate');
        if (opensDialog) button.setAttribute('aria-haspopup', 'dialog');
        else button.removeAttribute('aria-haspopup');
        if (!currentButton) ensureRowActions(card).append(button);
      }
      observer.observe(host, { subtree: true, childList: true });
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
      for (const button of host.querySelectorAll(BUTTON)) {
        const card = button.closest('.nodebody');
        button.remove();
        if (card) trimRowActions(card);
      }
      for (const title of host.querySelectorAll<HTMLElement>(TITLE)) {
        title.classList.add('spot-link');
        title.setAttribute('role', 'button');
        title.tabIndex = 0;
      }
    };
  }, [host]);

  useLayoutEffect(() => { refresh.current?.(); }, [places, dialog]);
  return null;
}
