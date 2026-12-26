// @vitest-environment jsdom
/**
 * 共享 Esc 层级栈：多个弹层/拾取模式同时监听 Esc 时，只有最后打开的最上层处理事件，
 * 且事件在捕获阶段被消费，避免继续传给其他监听（含 MUI Modal 等）。
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { pushEscapeLayer, useEscapeLayer } from '../src/online/hooks/useEscapeLayer.js';

const disposers: Array<() => void> = [];

function addLayer(handler: () => void): () => void {
  const dispose = pushEscapeLayer(handler);
  disposers.push(dispose);
  return dispose;
}

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  cleanup();
  document.body.innerHTML = '';
});

function appendButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  document.body.appendChild(button);
  return button;
}

describe('Esc 层级栈', () => {
  it('一次 Esc 只调用最上层处理器并阻止事件继续传播', () => {
    const lower = vi.fn();
    const top = vi.fn();
    addLayer(lower);
    addLayer(top);
    const button = appendButton();
    const target = vi.fn();
    button.addEventListener('keydown', target);

    const notCanceled = fireEvent.keyDown(button, { key: 'Escape' });

    expect(notCanceled).toBe(false);
    expect(top).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
  });

  it('顶层移除后由下层接管，全部移除后不再拦截事件', () => {
    const lower = vi.fn();
    addLayer(lower);
    const removeTop = addLayer(vi.fn());
    const button = appendButton();

    removeTop();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(lower).toHaveBeenCalledTimes(1);

    for (const dispose of disposers.splice(0)) dispose();
    const target = vi.fn();
    button.addEventListener('keydown', target);
    const notCanceled = fireEvent.keyDown(button, { key: 'Escape' });
    expect(notCanceled).toBe(true);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(target).toHaveBeenCalledTimes(1);
  });

  it('忽略长按重复、输入法组合与非 Esc 按键', () => {
    const handler = vi.fn();
    addLayer(handler);
    const button = appendButton();

    fireEvent.keyDown(button, { key: 'Escape', repeat: true });
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(handler).not.toHaveBeenCalled();

    fireEvent.keyDown(button, { key: 'Escape' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('hook 回调更新不重排层级，关闭后自动出栈', () => {
    function Layer({ active, onEscape }: { active: boolean; onEscape: () => void }): null {
      useEscapeLayer(active, onEscape, 'test-layer');
      return null;
    }

    const first = vi.fn();
    const second = vi.fn();
    const { rerender, unmount } = render(<Layer active onEscape={first} />);
    rerender(<Layer active onEscape={second} />);
    const button = appendButton();

    fireEvent.keyDown(button, { key: 'Escape' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    unmount();
    const target = vi.fn();
    button.addEventListener('keydown', target);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(second).toHaveBeenCalledTimes(1);
    expect(target).toHaveBeenCalledTimes(1);
  });
});
