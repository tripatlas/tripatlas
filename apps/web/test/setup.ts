/**
 * Vitest 全局准备。
 * ---------------------------------------------------------------
 * - 清理 React 树（Testing Library 的自动清理在部分版本需要显式开启）；
 * - 提供 jsdom 缺失的浏览器 API 桩（MutationObserver 已由 jsdom 内置）。
 */

import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { fakeServer } from './support/fakeServer';
import { setHostPort } from '../../../packages/ui/src/online/host';
import { createBrowserHostPort } from '../src/host';

// 测试环境注入与生产一致的 Web 宿主端口（剪贴板/下载/分享地址解析）。
setHostPort(createBrowserHostPort());

/**
 * Node 24 + jsdom 环境兼容补丁（vitest#8374）：
 * vitest 2 的 jsdom 环境会用 jsdom 的 AbortController/AbortSignal 覆盖全局，
 * 而 Request/fetch 仍是 Node(undici) 的实现；undici 校验 signal 的 realm，
 * 于是 react-router 数据路由在 `new Request(url, {signal})` 时抛
 * "Expected signal to be an instance of AbortSignal"（Node 22 的 CI 不受影响）。
 * 这里在 Request 构造时丢弃跨 realm 的 signal（Request 仅用它监听中止，
 * 测试中导航中止不依赖该传播）；vitest 升级到 v4 后此补丁可删除。
 */
const NodeRequest = globalThis.Request as typeof Request;
class RealmSafeRequest extends NodeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init ? { ...init, signal: undefined } : init);
  }
}
globalThis.Request = RealmSafeRequest;

afterEach(() => {
  cleanup();
  // 每个用例后还原 fetch，防止假服务端泄漏到下一个用例。
  fakeServer.uninstall();
  vi.clearAllMocks();
});
