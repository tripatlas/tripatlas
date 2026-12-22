/**
 * 地图选点组件（高德 / 腾讯适配器共用）。
 *
 * 只负责加载地图并把点击位置回传给宿主；没有凭证或 SDK 加载失败时降级为
 * 「请直接填写经纬度」提示，宿主始终保留数字输入兜底。
 */
import { useEffect, useRef, useState } from 'react';
import {
  createCoordinatePicker,
  type CoordinatePickerInstance,
  type LngLatPoint,
} from '../lib/mapAdapter.js';

/** 地图选点属性。 */
export interface CoordinatePickerProps {
  /** 初始标记位置（通常是地点当前坐标）。 */
  initial?: LngLatPoint | null;
  /** 无初始位置时的视野中心。 */
  center?: LngLatPoint | null;
  /** 点击地图选择新位置。 */
  onPick: (point: LngLatPoint) => void;
  /** 地图高度（像素）。 */
  height?: number;
}

/** 地图选点。 */
export function CoordinatePicker({
  initial = null,
  center = null,
  onPick,
  height = 240,
}: CoordinatePickerProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const initialRef = useRef<LngLatPoint | null>(initial);
  const centerRef = useRef<LngLatPoint | null>(center);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    let cancelled = false;
    let instance: CoordinatePickerInstance | null = null;
    void createCoordinatePicker(container, {
      initial: initialRef.current,
      center: centerRef.current,
      onPick: (point) => onPickRef.current(point),
    }).then((created) => {
      if (cancelled) {
        created?.destroy();
        return;
      }
      if (!created) {
        setFailed(true);
        return;
      }
      instance = created;
    });
    return () => {
      cancelled = true;
      instance?.destroy();
      instance = null;
    };
  }, []);

  if (failed) {
    return (
      <div
        data-testid="coordinate-picker-unavailable"
        style={{
          height,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: '1px dashed var(--line-strong)',
          borderRadius: 6,
          fontSize: 12,
          opacity: 0.72,
          textAlign: 'center',
          padding: 12,
          boxSizing: 'border-box',
        }}
      >
        地图暂时无法加载，请直接填写经纬度。
      </div>
    );
  }

  return (
    <div
      data-testid="coordinate-picker"
      ref={containerRef}
      style={{
        width: '100%',
        height,
        borderRadius: 6,
        overflow: 'hidden',
        border: '1px solid var(--line)',
        boxSizing: 'border-box',
      }}
    />
  );
}

export default CoordinatePicker;
