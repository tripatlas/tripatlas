// @vitest-environment jsdom
/**
 * 共享模态浮层包装接入 BackHandlerPort：
 * - Dialog/Drawer/Menu 打开时注册返回层，关闭/卸载注销；
 * - 两个模态叠放时一次 Back 只关闭最上层，再按一次关闭下一层。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { useState } from 'react';

import { BackDialog, BackDrawer, BackMenu } from '../src/online/components/BackOverlays.js';
import { createBackHandlerController } from '../src/online/lib/backHandler.js';
import { getBackHandlerPort, getHostPort, setHostPort } from '../src/online/host.js';

const originalHost = getHostPort();

function installController() {
  const controller = createBackHandlerController({
    getHistoryIdx: () => 0,
    go: () => undefined,
    settleMs: 1,
  });
  setHostPort({ ...originalHost, backHandler: controller });
  return controller;
}

function DialogStack(): JSX.Element {
  const [outer, setOuter] = useState(true);
  const [inner, setInner] = useState(true);
  return (
    <>
      <BackDialog open={outer} onClose={() => setOuter(false)} data-testid="outer-dialog">
        <div>outer</div>
      </BackDialog>
      <BackDrawer open={inner} onClose={() => setInner(false)} data-testid="inner-drawer">
        <div>inner</div>
      </BackDrawer>
    </>
  );
}

function MenuHost(): JSX.Element {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button type="button" data-testid="anchor">
        anchor
      </button>
      <BackMenu
        open={open}
        anchorEl={document.querySelector('[data-testid="anchor"]')}
        onClose={() => setOpen(false)}
      >
        <div data-testid="menu-body">menu</div>
      </BackMenu>
    </div>
  );
}

afterEach(() => {
  cleanup();
  setHostPort(originalHost);
});

describe('BackOverlays 返回层注册', () => {
  it('父子层叠时 Back 逐层关闭且注销对应层', async () => {
    const controller = installController();
    render(<DialogStack />);
    expect(await screen.findByTestId('outer-dialog')).toBeTruthy();
    expect(await screen.findByTestId('inner-drawer')).toBeTruthy();
    expect(controller.openLayerCount()).toBe(2);

    await controller.dispatchBack();
    expect(getBackHandlerPort().dispatchBack).toBeTypeOf('function');
    expect(controller.openLayerCount()).toBe(1);
    expect(screen.getByTestId('outer-dialog')).toBeTruthy();

    await controller.dispatchBack();
    expect(controller.openLayerCount()).toBe(0);
  });

  it('关闭后注销返回层；Menu 打开时也可由 Back 关闭', async () => {
    const controller = installController();
    render(<MenuHost />);
    expect(await screen.findByTestId('menu-body')).toBeTruthy();
    expect(controller.openLayerCount()).toBe(1);

    await controller.dispatchBack();
    expect(controller.openLayerCount()).toBe(0);
  });

  it('open=false 不注册层', () => {
    const controller = installController();
    const onClose = vi.fn();
    render(
      <BackDialog open={false} onClose={onClose}>
        <div>hidden</div>
      </BackDialog>,
    );
    expect(controller.openLayerCount()).toBe(0);
  });

  it('Dialog 打开首帧不做整层透明度过渡（不先透出底下的行程页）', async () => {
    installController();
    render(
      <BackDialog open onClose={() => undefined}>
        <div data-testid="dialog-body">正文</div>
      </BackDialog>,
    );
    expect(await screen.findByTestId('dialog-body')).toBeTruthy();
    const dialog = screen.getByRole('dialog');
    const container = dialog.parentElement as HTMLElement;
    // MUI 默认 Fade 会在容器上留下 opacity / transition 的入场样式，中途透出底层页面。
    expect(container.style.opacity).toBe('');
    expect(container.style.transition).toBe('');
  });
});
