/**
 * 坐标编辑共享模型（纯类型与纯函数，不依赖 React）。
 * 选点弹层、确认条、目标整理与页面接线共用同一份目标结构与格式化 / 校验口径。
 */

/** 坐标点（GCJ-02）。 */
export interface CoordinatePoint {
  lat: number;
  lng: number;
}

/** 坐标编辑目标地点。 */
export interface CoordinatePickerTarget {
  /** 地点 key。 */
  key: string;
  /** 地点名称。 */
  name: string;
  /** 城市 / 目的地（可选，仅展示）。 */
  city?: string;
  /** 地址（可选，仅展示）。 */
  address?: string;
  /** 当前坐标；未定位为 null / 缺省。 */
  coords?: CoordinatePoint | null;
  /** 坐标来源（manual / ai / provider / offline_admin / import）。 */
  source?: string | null;
  /** 多目标切换时的角色标签（如「起点」「终点」）。 */
  role?: string;
}

/** 六位小数展示坐标。 */
export function formatCoordinatePoint(point: CoordinatePoint): string {
  return `${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}`;
}

/** 校验并解析经纬度输入（空 / 非数字 / 超范围返回中文错误）。 */
export function parseCoordinateInput(latText: string, lngText: string): CoordinatePoint | string {
  const latTrim = latText.trim();
  const lngTrim = lngText.trim();
  if (latTrim === '' || lngTrim === '') return '请填写纬度和经度。';
  const lat = Number(latTrim);
  const lng = Number(lngTrim);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '请填写有效的纬度和经度数字。';
  if (lat < -90 || lat > 90) return '纬度需要在 -90 到 90 之间。';
  if (lng < -180 || lng > 180) return '经度需要在 -180 到 180 之间。';
  return { lat, lng };
}
