/**
 * 应用入口。
 * ---------------------------------------------------------------
 * 启动顺序：
 * 1. 注入全局样式令牌（`:root{…}`）—— 值来自 `@tripatlas/core/styles`
 * 的 `BASE_TOKENS`，**不在 CSS 文件里硬编码颜色**；
 * 2. 挂载 React 根节点。
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { configureApiBaseUrl } from './services/http/client';
import { setHostPort } from '@tripatlas/ui/online';
import { createBrowserHostPort } from './host';
import { TOKENS_CSS } from './theme';
// 注入 Web 宿主地图凭证：必须在首屏渲染地图前执行，否则共享适配器拿不到 key。
import './lib/mapAdapter';

// 启动时注入 API 基地址：请求、上传与下载地址统一由此派生。
configureApiBaseUrl(import.meta.env.VITE_API_BASE_URL as string | undefined);

/** 注入全局令牌样式（幂等）。 */
function injectTokens(): void {
  if (document.getElementById('ta-tokens')) return;
  const style = document.createElement('style');
  style.id = 'ta-tokens';
  style.textContent = TOKENS_CSS;
  document.head.appendChild(style);
}

injectTokens();
setHostPort(createBrowserHostPort());

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 容器，无法挂载应用');

/**
 * 【先清空容器再挂载】分享页 `/s/:token` 由服务端**静态预渲染**：
 * 首字节里已经带好行程正文与 `og:meta`，那段内容就放在本容器内部
 * （微信内置浏览器 / 搜索引擎读的正是它）。React 18 的 `createRoot.render`
 * 会用真实的树整体替换容器子节点，这里显式清一次是为了让「接管」这件事
 * 在任何 React 版本下都成立 —— 否则最坏情况下会看到两份行程内容。
 */
container.replaceChildren();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
