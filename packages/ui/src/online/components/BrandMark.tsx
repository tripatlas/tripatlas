/**
 * TripAtlas 品牌标（航线罗盘，单色 `currentColor`）。
 * ---------------------------------------------------------------
 * 与 Web favicon / Android 自适应图标 / 桌面端应用图标同一套几何：
 * 缺口圆环 + 琥珀起点圆点 + 东北/西南指针。单色版全部使用 `currentColor`，
 * 由外层 `.ta-brand__mark` 的 `color: var(--card)` 着色，不新增任何硬编码颜色。
 */

/** 品牌标属性。 */
export interface BrandMarkProps {
  /** 尺寸（像素，默认 20）。 */
  size?: number;
  /** 额外类名。 */
  className?: string;
}

/** 品牌标（装饰性图形，外层容器已 `aria-hidden`）。 */
export function BrandMark({ size = 20, className }: BrandMarkProps): JSX.Element {
  return (
    <svg
      viewBox="120 120 784 784"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M 272.33 589.87 A 252 252 0 1 1 434.13 751.67"
        fill="none"
        stroke="currentColor"
        strokeWidth={76}
        strokeLinecap="round"
      />
      <circle cx="333.81" cy="690.19" r="50" />
      <polygon points="640.69,383.31 544.53,544.53 479.47,479.47" />
      <polygon points="417.25,606.75 479.47,479.47 544.53,544.53" />
    </svg>
  );
}

export default BrandMark;
