import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { gcj02ToWgs84 } from '@tripatlas/core/geo';
import { SHELL_TOKENS } from '@tripatlas/core/styles';
import type { TripData } from '@tripatlas/core';

export interface MapPoint {
  key: string;
  name: string;
  lat: number;
  lng: number;
}

/** 行程地点坐标（存储恒为 GCJ-02）→ OSM 底图使用的 WGS-84，按天出现顺序去重。 */
export function collectMapPoints(data: TripData): MapPoint[] {
  const places = data.places ?? [];
  const byKey = new Map(places.map((place) => [place.key, place]));
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const day of data.days ?? []) {
    for (const key of day.place_keys ?? []) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
  }
  for (const place of places) {
    if (!seen.has(place.key)) {
      seen.add(place.key);
      orderedKeys.push(place.key);
    }
  }
  const points: MapPoint[] = [];
  for (const key of orderedKeys) {
    const place = byKey.get(key);
    if (!place || typeof place.lat !== 'number' || typeof place.lng !== 'number') continue;
    if (!Number.isFinite(place.lat) || !Number.isFinite(place.lng)) continue;
    if (place.lat < -90 || place.lat > 90 || place.lng < -180 || place.lng > 180) continue;
    const wgs = gcj02ToWgs84(place.lat, place.lng);
    points.push({ key: place.key, name: place.name, lat: wgs.lat, lng: wgs.lng });
  }
  return points;
}

type MapStatus = 'loading' | 'online' | 'offline';

/**
 * 在线地图（OpenStreetMap 瓦片，Leaflet 渲染，运行时按需联网，不依赖任何 TriAtlas 服务端）。
 * 瓦片加载失败或断网时仅展示降级提示，文字行程与本地数据始终可用。
 */
export function TripMap({ data }: { data: TripData }) {
  const points = useMemo(() => collectMapPoints(data), [data]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<MapStatus>('loading');

  useEffect(() => {
    const container = containerRef.current;
    if (!container || points.length === 0) return;
    setStatus('loading');
    let cancelled = false;
    let receivedTile = false;
    const map = L.map(container, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    });
    tiles.on('tileload', () => {
      if (cancelled) return;
      receivedTile = true;
      setStatus('online');
    });
    tiles.on('tileerror', () => {
      if (cancelled || receivedTile) return;
      setStatus('offline');
    });
    tiles.addTo(map);
    const coords: L.LatLngExpression[] = points.map((point) => [point.lat, point.lng]);
    if (coords.length > 1) {
      L.polyline(coords, { color: SHELL_TOKENS['--ta-accent'], weight: 3, opacity: 0.55, dashArray: '6 6' }).addTo(map);
    }
    for (const point of points) {
      const label = document.createElement('span');
      label.textContent = point.name;
      L.circleMarker([point.lat, point.lng], {
        radius: 7,
        color: SHELL_TOKENS['--ta-accent'],
        weight: 2,
        fillColor: SHELL_TOKENS['--ta-accent-bright'],
        fillOpacity: 0.9,
      })
        .addTo(map)
        .bindTooltip(label, { direction: 'top' });
    }
    if (points.length === 1) {
      map.setView([points[0]!.lat, points[0]!.lng], 12);
    } else {
      map.fitBounds(L.latLngBounds(coords), { padding: [24, 24], maxZoom: 12 });
    }
    return () => {
      cancelled = true;
      map.remove();
    };
  }, [points]);

  if (points.length === 0) {
    return (
      <p className="ta-muted ta-small ta-map-empty">
        当前行程没有可用地点坐标，已按文字行程展示；地图不影响计划、账单等本地功能。
      </p>
    );
  }

  return (
    <div className="ta-map-shell">
      <div className="ta-map-head">
        <strong>行程地图（{points.length} 个地点）</strong>
        <span className="ta-muted ta-small">在线加载 OpenStreetMap 瓦片，离线自动降级为文字行程</span>
      </div>
      <div ref={containerRef} className="ta-map" role="application" aria-label="行程地点在线地图" />
      {status === 'offline' ? (
        <p className="ta-map-status ta-map-offline" role="status">
          地图瓦片加载失败（可能离线或网络受限）：已降级为文字行程，不影响本地数据与后续操作。
        </p>
      ) : (
        <p className="ta-map-status ta-muted ta-small" role="status">
          {status === 'online' ? '地图瓦片已加载 · 底图 © OpenStreetMap contributors' : '地图瓦片加载中…'}
        </p>
      )}
      <p className="ta-map-places ta-small">
        地点顺序：{points.map((point) => point.name).join(' → ')}
      </p>
    </div>
  );
}
