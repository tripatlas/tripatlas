/**
 * 可编辑锚点注解器（**DOM 侧**）。
 * ---------------------------------------------------------------
 * 【为什么在 DOM 侧打标，而不是让渲染器发 `data-eid`】
 * `renderDayCards` 的源码会被逐字内联进渲染器运行时 `<script id="trip-renderer">`
 * （同源渲染），因此**改它的函数体会改变渲染产物字节与指纹** —— 与「默认输出逐字节不变」红线冲突。
 * 所以稳定锚点在**挂载后的 DOM 上**追加：
 * - 渲染产物字符串里**不出现**任何 `data-eid`（基线逐字节不变、指纹不变）；
 * - 由宿主在挂载后调用 `annotateEditableAnchors(root, data)` 把锚点写到真实节点上；
 * - 渲染器自己重渲染（点日期 chip 时替换 `#daylist` 的 innerHTML）后，
 * 由 `MutationObserver` **重新打标**，保证「筛完不丢锚点」。
 *
 * 【按节点 key 反推 eid】
 * 日卡片是「时段分组 → 节点」结构，空时段不渲染、末尾还有「当天其他」组，
 * 按 `<li>` 位置配对会错位。节点 key 本身把天 / 类型 / 时段编进去了
 * （`d2-meal-breakfast` / `d2-slot-morning`），直接按它翻译成 eid，
 * 与 DOM 里有多少个 `<li>` 无关。
 *
 * 【R-6 约束】本模块**顶层不执行任何 DOM 访问**，只导出函数；DOM 类型来自全局
 * `lib.dom`，运行期只在被调用时才接触 `document` 侧对象。
 */

import type { TripData } from '../types/index.js';
import { EID_ATTRIBUTE } from './projection.js';

/** 节点 key：`d<天>-meal-<餐次>` / `d<天>-slot-<时段>`（段与景点另走 eid 规则）。 */
const NODE_KEY_PATTERN = /^d(\d+)-(meal|slot)-([a-z]+)$/;

/**
 * 把节点 key 翻译成 `data-eid`（餐食 / 时段正文）。
 *
 * @param nodeKey DOM 上的 `data-live-node`
 * @returns eid；不是餐食 / 时段节点（交通段、景点）时返回空串
 */
function nodeEid(nodeKey: string): string {
  const match = NODE_KEY_PATTERN.exec(nodeKey);
  if (!match) return '';
  const dayNo = match[1];
  const kind = match[2];
  const slot = match[3];
  if (kind === 'meal') return `day:${dayNo}:meal:${slot}`;
  return `day:${dayNo}:slot:${slot}`;
}

/**
 * 给单张日卡片的 DOM 节点打标（幂等；只改属性、不增删节点）。
 *
 * @param article 日卡片元素
 * @param dayNo 行程日
 */
function annotateArticle(article: Element, dayNo: number): void {
  // 日卡片容器。
  article.setAttribute(EID_ATTRIBUTE, `day:${dayNo}`);

  // 当日标题 `<h2>`。
  const title = article.querySelector('h2');
  if (title) title.setAttribute(EID_ATTRIBUTE, `day:${dayNo}:title`);

  // 餐食 / 时段正文：按节点 key 直接翻译（与 DOM 结构无关）。
  for (const node of article.querySelectorAll('[data-live-node]')) {
    const eid = nodeEid(node.getAttribute('data-live-node') ?? '');
    if (eid !== '') node.setAttribute(EID_ATTRIBUTE, eid);
  }

  // 当天备注。
  const note = article.querySelector('.daynote');
  if (note) note.setAttribute(EID_ATTRIBUTE, `day:${dayNo}:note`);

  // 看点：`data-key` 即 place_key。
  for (const spot of article.querySelectorAll('.spot[data-key]')) {
    const key = spot.getAttribute('data-key');
    if (key) spot.setAttribute(EID_ATTRIBUTE, `day:${dayNo}:spot:${key}`);
  }

  // 交通段：`data-segment-id` 即 segment.id。
  for (const mini of article.querySelectorAll('.mini[data-segment-id]')) {
    const id = mini.getAttribute('data-segment-id');
    if (id) mini.setAttribute(EID_ATTRIBUTE, `seg:${id}`);
  }
}

/**
 * 立即给已挂载的行程 DOM 打上稳定锚点（幂等、同步）。
 *
 * 渲染器运行时在数据增量重画 `#daylist` 后由宿主同步调用，保证后续读取锚点的逻辑
 * 不必等 MutationObserver 的微任务；持久化观察仍由 `annotateEditableAnchors` 负责。
 *
 * @param root 已挂载渲染产物的宿主元素（包含 `#daylist`）
 */
export function annotateEditableAnchorsNow(root: HTMLElement): void {
  const daylist = root.querySelector<HTMLElement>('#daylist');
  if (!daylist) return;
  for (const article of daylist.querySelectorAll('article.daycard')) {
    const dayNo = Number(article.getAttribute('data-d'));
    if (!Number.isInteger(dayNo) || dayNo < 1) continue;
    annotateArticle(article, dayNo);
  }
}

/**
 * 给一段已挂载的行程 DOM 打上稳定锚点，并在渲染器重渲染后自动重打。
 *
 * @param root 已挂载渲染产物的宿主元素（包含 `#daylist`）
 * @param _data 行程数据（锚点语义由 `projection.ts` 定义；锚点按节点 key 反推，
 * 与位置无关，本参数保留用于签名统一）
 * @returns cleanup：断开观察器（在宿主卸载时调用）
 */
export function annotateEditableAnchors(root: HTMLElement, _data: TripData): () => void {
  const annotateNow = (): void => annotateEditableAnchorsNow(root);

  // 首次打标（同步，挂载后即可用）。
  annotateNow();

  // 渲染器重渲染（替换 `#daylist` 的 innerHTML）后重新打标。
  // 只观察 childList / subtree；打标仅改属性（且 `attributes: false`）→ 不会自触发死循环。
  let observer: MutationObserver | null = null;
  const daylist = root.querySelector<HTMLElement>('#daylist');
  if (daylist && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => annotateNow());
    observer.observe(daylist, { childList: true, subtree: true, attributes: false });
  }

  return () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  };
}
