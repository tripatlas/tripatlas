/**
 * 模态浮层的系统返回接入。
 * ---------------------------------------------------------------
 * - `useBackOverlay` 仅在 `open` 边沿向 BackHandlerPort 注册一层，关闭/卸载时注销；
 * - `onClose` 通过 ref 读取最新值，动画与 StrictMode 重放保持幂等；
 * - 共享 UI 中承载 Modal 语义的 MUI Dialog/Drawer/Menu/Popover 统一使用这里的包装组件；
 * - 地图全屏浮层仍走 OverlayHistoryPort，不注册本层；SyncChangeNotice 等非模态 toast 也不注册。
 */
import {
  cloneElement,
  forwardRef,
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type ForwardedRef,
  type ReactElement,
} from 'react';
import MuiDialog from '@mui/material/Dialog';
import type { TransitionProps } from '@mui/material/transitions';
import MuiDrawer from '@mui/material/Drawer';
import MuiMenu from '@mui/material/Menu';
import MuiPopover from '@mui/material/Popover';
import { getBackHandlerPort } from '../host.js';

/** 在 open 边沿注册一个模态返回层；返回/关闭后自动注销。 */
export function useBackOverlay(
  open: boolean,
  onClose: (() => void) | undefined,
  id?: string,
): void {
  const reactId = useId();
  const layerId = id ?? `overlay-${reactId}`;
  const closeRef = useRef<(() => void) | undefined>(onClose);
  closeRef.current = onClose;
  const hasClose = typeof onClose === 'function';

  useEffect(() => {
    if (!open || !hasClose) return undefined;
    const dispose = getBackHandlerPort().pushLayer(layerId, () => {
      closeRef.current?.();
    });
    return dispose;
  }, [open, hasClose, layerId]);
}

type MuiDialogProps = ComponentProps<typeof MuiDialog>;

/**
 * 对话框内容不做 MUI 默认 Fade：首帧就是完全不透明的模态，避免打开资料/面板时
 * 整层从 opacity:0 淡入、中途透出底下的行程页面。Backdrop 仍可按现有样式呈现。
 */
const ImmediateDialogTransition = forwardRef<
  HTMLDivElement,
  TransitionProps & { children: ReactElement }
>(function ImmediateDialogTransition({ children }, ref) {
  return cloneElement(
    children as ReactElement<{ ref?: ForwardedRef<HTMLDivElement> }>,
    { ref },
  );
});

/** MUI Dialog 的返回层包装。 */
export function BackDialog(props: MuiDialogProps): ReactElement {
  const { open, onClose, TransitionComponent, ...rest } = props;
  useBackOverlay(Boolean(open), onClose ? () => (onClose as () => void)() : undefined);
  return (
    <MuiDialog
      open={open}
      {...(onClose ? { onClose } : {})}
      TransitionComponent={TransitionComponent ?? ImmediateDialogTransition}
      {...rest}
    />
  );
}

type MuiDrawerProps = ComponentProps<typeof MuiDrawer>;

/** MUI Drawer 的返回层包装。 */
export function BackDrawer(props: MuiDrawerProps): ReactElement {
  const { open, onClose, ...rest } = props;
  useBackOverlay(Boolean(open), onClose ? () => (onClose as () => void)() : undefined);
  return <MuiDrawer open={open} {...(onClose ? { onClose } : {})} {...rest} />;
}

type MuiMenuProps = ComponentProps<typeof MuiMenu>;

/** MUI Menu 的返回层包装。 */
export function BackMenu(props: MuiMenuProps): ReactElement {
  const { open, onClose, ...rest } = props;
  useBackOverlay(
    Boolean(open),
    onClose ? () => (onClose as unknown as () => void)() : undefined,
  );
  return <MuiMenu open={open} {...(onClose ? { onClose } : {})} {...rest} />;
}

type MuiPopoverProps = ComponentProps<typeof MuiPopover>;

/** MUI Popover 的返回层包装。 */
export function BackPopover(props: MuiPopoverProps): ReactElement {
  const { open, onClose, ...rest } = props;
  useBackOverlay(
    Boolean(open),
    onClose ? () => (onClose as unknown as () => void)() : undefined,
  );
  return <MuiPopover open={open} {...(onClose ? { onClose } : {})} {...rest} />;
}
