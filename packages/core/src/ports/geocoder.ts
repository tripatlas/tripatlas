/**
 * 通用地理编码端口（核心用例只依赖此接口，不依赖任何地图供应商 SDK / HTTP 实现）。
 */
/** 为具体 POI 补充类型提示，供应商可据此调整候选排序与降级策略（如行政区级结果只给 city/area）。 */
import type { TripPlaceType } from '../trip/types.js';

export interface GeocodeQuery {
  /** 地点名称（必填）。 */
  name: string;
  /** 所属城市（可选，用于收窄候选）。 */
  city?: string;
  /** 文字地址（可选）。 */
  address?: string;
  /** 地点类型（可选，用于区分具体 POI 与城市 / 区域级查询）。 */
  placeType?: TripPlaceType;
}

/** 单个地理编码候选。 */
export interface GeocodeCandidate {
  name: string;
  lat: number;
  lng: number;
  crs?: 'gcj02' | 'wgs84';
  precision?: 'exact' | 'approximate';
  /** 0–1 置信度；缺省按 0.5 参与排序与阈值判断（不猜测）。 */
  confidence?: number;
  providerId?: string;
  formattedAddress?: string;
}

export interface GeocodeResolveOptions {
  signal?: AbortSignal;
}

/** 可插拔地理编码器：返回候选列表，不替用例层做唯一性/阈值裁决。 */
export interface PlaceGeocoderPort {
  /** 供应商标识（如 amap / tencent / fixture），用于缓存键与解析报告。 */
  readonly id?: string;
  resolve(query: GeocodeQuery, options?: GeocodeResolveOptions): Promise<GeocodeCandidate[]>;
  /** 可选：实际向供应商发起的 HTTP 请求次数（含重试），供日志与测试断言额度消耗。 */
  getCallCount?(): number;
}
