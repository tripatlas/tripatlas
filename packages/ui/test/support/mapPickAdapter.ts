/**
 * 测试用地图适配器替身（共享）：
 * - `createPickMapStub`：支持拾取模式（`setPickMode`）的地图，记录每次拾取会话与临时标记；
 * - `createNoMapAdapter`：未配置凭证的地图（降级为示意图，宿主回退手工输入）。
 */
import { vi, type Mock } from 'vitest';
import type {
  LngLatPoint,
  MapAdapter,
  MapInstance,
  MapPickOptions,
} from '../../src/online/lib/mapAdapter.js';

export interface PickSessionRecord {
  /** 所属地图实例的容器（用于区分页内地图与全屏地图浮层）。 */
  container: HTMLElement;
  options: MapPickOptions;
  closed: boolean;
  marker: LngLatPoint | null;
  setMarker: Mock<(point: LngLatPoint | null) => void>;
  close: Mock<() => void>;
  /** 模拟用户在拾取模式下点击地图。 */
  click: (point: LngLatPoint) => void;
}

export interface PickMapStub {
  adapter: MapAdapter;
  /** 已创建的地图实例（含容器）。 */
  maps: Array<{ container: HTMLElement; instance: MapInstance }>;
  /** 每次进入拾取模式的会话记录（按时间顺序）。 */
  sessions: PickSessionRecord[];
  /** 最近一次拾取会话。 */
  current: () => PickSessionRecord | null;
  /** 全屏地图浮层（`.ta-map-overlay`）内最近一次拾取会话。 */
  overlayCurrent: () => PickSessionRecord | null;
  /** 尚未关闭的拾取会话。 */
  open: () => PickSessionRecord[];
  reset: () => void;
}

/** 创建支持拾取模式的地图适配器替身。 */
export function createPickMapStub(id = 'test-pick-map'): PickMapStub {
  const maps: PickMapStub['maps'] = [];
  const sessions: PickSessionRecord[] = [];
  const adapter: MapAdapter = {
    id,
    displayName: '测试拾取地图',
    isConfigured: () => true,
    createMap: async (container) => {
      const instance: MapInstance = {
        focus: vi.fn(),
        applyFilter: vi.fn(),
        destroy: vi.fn(),
        setPickMode: (options) => {
          const record: PickSessionRecord = {
            container,
            options,
            closed: false,
            marker: options.marker ?? null,
            setMarker: vi.fn<(point: LngLatPoint | null) => void>((point) => {
              record.marker = point;
            }),
            close: vi.fn<() => void>(() => {
              record.closed = true;
            }),
            click: (point: LngLatPoint) => {
              record.marker = point;
              options.onPick(point);
            },
          };
          sessions.push(record);
          return {
            setMarker: record.setMarker,
            close: record.close,
          };
        },
      };
      maps.push({ container, instance });
      return instance;
    },
  };
  return {
    adapter,
    maps,
    sessions,
    current: () => sessions[sessions.length - 1] ?? null,
    overlayCurrent: () => {
      for (let index = sessions.length - 1; index >= 0; index -= 1) {
        const record = sessions[index]!;
        if (record.container.closest('.ta-map-overlay')) return record;
      }
      return null;
    },
    open: () => sessions.filter((record) => !record.closed),
    reset: () => {
      maps.length = 0;
      sessions.length = 0;
    },
  };
}

/** 未配置地图凭证的适配器（MapView 降级为示意图，坐标编辑回退手工输入）。 */
export function createNoMapAdapter(id = 'test-no-map'): MapAdapter {
  return {
    id,
    displayName: '无凭证地图',
    isConfigured: () => false,
    createMap: async () => null,
  };
}
