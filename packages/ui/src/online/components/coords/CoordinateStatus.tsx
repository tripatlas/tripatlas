/**
 * 坐标状态图标 / 入口（共享）。
 * ---------------------------------------------------------------
 * 统一「已定位 / 近似 / 未定位」三种状态的视觉、文案与可访问名称，供地点详情栏、
 * 草稿坐标面板、行程卡片悬浮图标与选点弹层复用：
 * - 已定位（exact）：强调色实体定位图标；
 * - 近似（approximate）：强调色虚线描边 + 浅色底，和精确坐标区分；
 * - 未定位（unresolved）：灰色定位图标，提示可补全；
 * - 可交互时 aria-label / title：已有坐标「修改坐标」，无坐标「补全坐标」；
 * - 只读时渲染为不可点击的状态图标，aria-label 为状态标签（如「手动标点」「未定位」）。
 * 颜色、尺寸与触控大小全部由 global.css 的 `.ta-coord-status*` 类与共享 token 控制。
 */
import type { CSSProperties } from 'react';

/** 坐标来源（契约可能扩展，未知来源按原值展示）。 */
export type CoordinateSource = 'manual' | 'ai' | 'provider' | 'offline_admin' | 'import';

/** 坐标定位状态。 */
export type CoordinateGeoStatus = 'exact' | 'approximate' | 'unresolved';

/** 坐标来源 → 展示文案。 */
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  manual: '手动标点',
  ai: 'AI 估算',
  provider: '在线解析',
  offline_admin: '离线近似',
  import: '导入',
};

/** 坐标来源展示文案（空值返回空串，未知来源原样返回）。 */
export function coordinateSourceLabel(source?: string | null): string {
  if (typeof source !== 'string') return '';
  const trimmed = source.trim();
  if (trimmed === '') return '';
  return SOURCE_LABELS[trimmed] ?? trimmed;
}

/**
 * 读取地点对象上的坐标来源。
 *
 * 地点数据可能来自旧接口或只读视图（缺少 source 字段），统一在这里安全读取。
 */
export function readCoordinateSource(place: unknown): string | undefined {
  if (!place || typeof place !== 'object') return undefined;
  const value = (place as { source?: unknown }).source;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 按经纬度与 geo_status 推导定位状态（无有效坐标一律未定位）。 */
export function coordinateGeoStatusOf(place: {
  lat?: number;
  lng?: number;
  geo_status?: string | null;
}): CoordinateGeoStatus {
  const hasCoords =
    typeof place.lat === 'number' &&
    Number.isFinite(place.lat) &&
    typeof place.lng === 'number' &&
    Number.isFinite(place.lng);
  if (!hasCoords || place.geo_status === 'unresolved') return 'unresolved';
  return place.geo_status === 'approximate' ? 'approximate' : 'exact';
}

/** 状态标签：来源优先，其次按定位状态给出「已定位 / 近似位置 / 未定位」。 */
export function coordinateStatusLabel(input: {
  located: boolean;
  geoStatus?: CoordinateGeoStatus;
  source?: string | null;
}): string {
  if (!input.located || input.geoStatus === 'unresolved') return '未定位';
  const sourceLabel = coordinateSourceLabel(input.source);
  if (sourceLabel !== '') return sourceLabel;
  return input.geoStatus === 'approximate' ? '近似位置' : '已定位';
}

/** 定位图标路径（24×24 视窗，与 Icon 的 map-pin 同一形状；叠加层 DOM 注入复用）。 */
export const COORDINATE_PIN_PATH =
  'M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11zM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z';

/** 定位图标（内联 SVG，`currentColor` 描边）。 */
export function CoordinatePinIcon({
  size = 15,
  style,
}: {
  size?: number;
  style?: CSSProperties;
}): JSX.Element {
  return (
    <svg
      className="ta-coord-status__icon"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={style}
    >
      <path d={COORDINATE_PIN_PATH} />
    </svg>
  );
}

/** 坐标状态 / 入口属性。 */
export interface CoordinateStatusProps {
  /** 是否已有可用坐标（未定位传 false）。 */
  located: boolean;
  /** 定位状态；缺省按 located 推导（located=true 视为 exact）。 */
  geoStatus?: CoordinateGeoStatus;
  /** 坐标来源（manual / ai / provider / offline_admin / import）。 */
  source?: string | null;
  /** 尺寸：sm = 32px、md = 36px（触屏由 CSS 放大到 44px）。 */
  size?: 'sm' | 'md';
  /** 是否显示简短文字标签（如「AI 估算」「未定位」）。 */
  showLabel?: boolean;
  /** 覆盖默认文字标签（用于在同一操作入口上显示更短的状态词，如「近似」「未定位」）。 */
  labelText?: string;
  /** 只读：渲染为不可点击的状态图标。 */
  readOnly?: boolean;
  /** 禁用点击。 */
  disabled?: boolean;
  /** 点击入口。 */
  onClick?: () => void;
  /** 无障碍名称；缺省：可交互时「修改坐标 / 补全坐标」，只读时为状态标签。 */
  ariaLabel?: string;
  /** 悬停提示；缺省同 aria-label。 */
  title?: string;
  /** 透传 data-testid。 */
  testId?: string;
  /** 透传 data-testid（兼容直接写 data-testid 的调用方）。 */
  'data-testid'?: string;
  /** 额外类名。 */
  className?: string;
}

/** 坐标状态 / 入口图标。 */
export function CoordinateStatus({
  located,
  geoStatus,
  source = null,
  size = 'sm',
  showLabel = false,
  labelText,
  readOnly = false,
  disabled = false,
  onClick,
  ariaLabel,
  title,
  testId,
  'data-testid': dataTestId,
  className,
}: CoordinateStatusProps): JSX.Element {
  const resolvedTestId = testId ?? dataTestId;
  const status: CoordinateGeoStatus = !located
    ? 'unresolved'
    : geoStatus === 'approximate'
      ? 'approximate'
      : 'exact';
  const statusLabel = coordinateStatusLabel({ located: status !== 'unresolved', geoStatus: status, source });
  const interactive = !readOnly && typeof onClick === 'function';
  const label = ariaLabel ?? (interactive ? (status === 'unresolved' ? '补全坐标' : '修改坐标') : statusLabel);
  const hint = title ?? label;
  const classes = [
    'ta-coord-status',
    `ta-coord-status--${size}`,
    `ta-coord-status--${status}`,
    showLabel ? 'ta-coord-status--labeled' : '',
    interactive ? '' : 'ta-coord-status--static',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const content = (
    <>
      <CoordinatePinIcon size={size === 'sm' ? 15 : 17} />
      {showLabel ? <span className="ta-coord-status__label">{labelText ?? statusLabel}</span> : null}
    </>
  );

  if (!interactive) {
    return (
      <span
        className={classes}
        role="img"
        aria-label={label}
        title={hint}
        data-testid={resolvedTestId}
        data-geo-status={status}
        data-coord-source={source ?? undefined}
      >
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={classes}
      disabled={disabled}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick?.();
      }}
      aria-label={label}
      title={hint}
      data-testid={resolvedTestId}
      data-geo-status={status}
      data-coord-source={source ?? undefined}
    >
      {content}
    </button>
  );
}

export default CoordinateStatus;
