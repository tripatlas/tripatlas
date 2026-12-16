// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../src/local/uiHelpers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('本地模式剪贴板适配', () => {
  it('注入原生剪贴板端口时优先走平台适配器', async () => {
    const writeClipboardText = vi.fn(async () => undefined);
    const ok = await copyText('行程内容', { writeClipboardText });
    expect(ok).toBe(true);
    expect(writeClipboardText).toHaveBeenCalledWith('行程内容');
  });

  it('原生端口失败时回退 WebView 剪贴板', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const writeClipboardText = vi.fn(async () => {
      throw new Error('原生剪贴板不可用');
    });
    const ok = await copyText('回退内容', { writeClipboardText });
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('回退内容');
    delete (navigator as { clipboard?: unknown }).clipboard;
  });
});
