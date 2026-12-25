/**
 * 地图入口按钮（行程画布 / 存档预览 / 分享页共用）。
 * ---------------------------------------------------------------
 * 桌面端页内地图常驻，操作条不显示该按钮；窄屏由全屏地图浮层承接。
 * 文案固定包在 `.ta-action-label` 中，窄屏 CSS 隐藏标签后收成纯图标，
 * 避免裸文本留在按钮里把图标和布局挤歪。
 */
import Button from '@mui/material/Button';
import { Icon } from './Icon.js';

/** 地图入口按钮属性。 */
export interface MapToggleButtonProps {
  /** 点击打开全屏地图浮层。 */
  onClick: () => void;
  /** 宿主约定的按钮 `data-testid`。 */
  testId: string;
  /** 额外类名（默认 `ta-trip-map-toggle`）。 */
  className?: string;
}

/** 共用的地图入口按钮。 */
export function MapToggleButton({
  onClick,
  testId,
  className = 'ta-trip-map-toggle',
}: MapToggleButtonProps): JSX.Element {
  return (
    <Button
      size="small"
      variant="outlined"
      startIcon={<Icon name="map-pin" size={15} />}
      className={className}
      data-testid={testId}
      aria-label="地图"
      title="地图"
      onClick={onClick}
      onMouseDown={(event) => event.preventDefault()}
      sx={{
        minHeight: 32,
        height: 32,
        minWidth: 64,
        py: 0,
        px: 1.25,
        fontSize: 12.5,
        justifyContent: 'center',
      }}
    >
      <span className="ta-action-label">地图</span>
    </Button>
  );
}

export default MapToggleButton;
