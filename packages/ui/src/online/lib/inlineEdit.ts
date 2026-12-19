/**
 * 行程 DOM 就地编辑层（**纯 DOM 事件委托，不重画任何行程内容**）。
 * ---------------------------------------------------------------
 * 【为什么是独立的一层，而不是 React 组件】
 * R-1 红线：行程内容只能由 `@tripatlas/core/renderer` 产出并挂载，
 * React 侧不许"重画"行程 HTML。可编辑能力因此只能叠在**已挂载的真实 DOM** 上：
 * 渲染器在节点上打稳定锚点 `data-eid`，本模块只做三件事：
 *
 * | 粒度 | 实现 |
 * |---|---|
 * | 文字级 | 点击 `[data-eid]` 且 `describeEid.editable === true` → 原地把文本宿主换成 `<input>` |
 * | 结构级 | 地点 chip 拖拽（同天重排 / 跨天移动）、看点行尾 `+`、交通方式标签循环切换 |
 * | 属性级 | 点击地点 chip → 回调宿主打开右侧详情栏 |
 *
 * 【三条硬约束】
 * 1. **不改渲染器源码**：本模块只在挂载后的 DOM 上加属性 / 注入宿主自己的 UI，
 * 渲染产物字符串与指纹一个字节都不动；
 * 2. **注入的辅助 UI 必须带 `data-testid`**，且样式一律用 `ti-edit-*` 前缀（不污染渲染器内容）；
 * 3. **cleanup 必须彻底**：监听器、`MutationObserver`、注入节点、`draggable` 属性全部撤掉。
 *
 * 【重渲染自愈】渲染器在筛选 / 编辑后会把 `#daylist` 的 innerHTML 整体换掉，
 * 注入的按钮会随之消失。所以本模块自带一个 `MutationObserver` 重新装饰，
 * 且回调里先 `disconnect` 再改 DOM 后重连，避免自己触发的变更形成死循环。
 */

import { describeEid, EID_ATTRIBUTE } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core/types';

/** 行内「+ 加地点」按钮的 `data-testid`（测试与样式都靠它）。 */
export const ADD_PLACE_TESTID = 'ti-edit-add-place';

/** 行内「+」展开的输入框 `data-testid`。 */
export const ADD_PLACE_INPUT_TESTID = 'ti-edit-add-input';

/** 文字级编辑输入框 `data-testid`。 */
export const TEXT_INPUT_TESTID = 'ti-edit-text-input';

/** 宿主注入节点的标记属性（cleanup 时整体扫掉）。**只标我们自己造的节点**。 */
const INJECTED_ATTRIBUTE = 'data-ti-edit';

/**
 * 给渲染器产出的地点 chip 加的可拖拽标记（cleanup 时按键删除属性）。
 *
 * 【为什么不复用 `data-ti-edit`】点击分派里「自己注入的 UI 直接跳过」这一条靠它判定，
 * 若把渲染器节点也标上，点 chip 会被误判成点自造按钮 → 详情栏永远打不开。
 */
const DRAGGABLE_ATTRIBUTE = 'data-ti-edit-draggable';

/** 拖动中 chip 的临时 class（`ti-edit-*` 前缀，避免与渲染器样式撞车）。 */
const DRAGGING_CLASS = 'ti-edit-dragging';

/** 本模块的事件回调（全部由宿主翻译成 `TripData` 变换）。 */
export interface InlineEditHandlers {
  /** 文字级提交（`Enter` / 失焦）。 */
  onTextCommit: (eid: string, text: string) => void;
  /** 同一天内重排地点。 */
  onReorder: (dayNo: number, fromIndex: number, toIndex: number) => void;
  /** 跨天移动地点。 */
  onMoveToDay: (fromDayNo: number, placeKey: string, toDayNo: number) => void;
  /** 行内「+」新增地点。 */
  onAddPlace: (dayNo: number, name: string) => void;
  /** 点交通方式标签 → 循环切换该段方式。 */
  onCycleSegmentMode: (segmentId: string) => void;
  /** 点地点 chip → 打开右侧详情栏。 */
  onSelectPlace: (dayNo: number, placeKey: string) => void;
}

/** `attachInlineEdit` 的入参。 */
export interface AttachInlineEditOptions extends InlineEditHandlers {
  /** 是否启用（无 itinerary:write 时为 `false`：不挂监听、不注入任何节点）。 */
  enabled: boolean;
  /** 取当前渲染所用数据（回调里读**最新**值，禁止缓存）。 */
  getData: () => TripData | null;
}

/** 拖拽源的描述。 */
interface DragSource {
  dayNo: number;
  placeKey: string;
  index: number;
}

/** 注入节点的统一外观（内联样式，不新增 `<style>` 块，不污染渲染器 CSS）。 */
const INJECTED_STYLE =
  'font:inherit;font-size:12px;line-height:18px;padding:0 8px;margin-left:6px;' +
  'border:1px dashed currentColor;border-radius:8px;background:transparent;' +
  'color:inherit;opacity:.7;cursor:pointer;';

/** 文字编辑输入框的外观（尽量贴近正文，避免"跳一下"）。 */
const INPUT_STYLE =
  'font:inherit;color:inherit;background:var(--card);border:1px solid color-mix(in srgb, var(--air) 55%, var(--card));' +
  'border-radius:6px;padding:1px 6px;width:100%;box-sizing:border-box;outline:none;';

/**
 * 取「文字宿主的上一级元素」——也就是要被 `<input>` 原地替换掉的那个节点。
 *
 * `li.slot` 的正文在子元素 `<p>` 里；`h2` / `.daynote` 自己就是文本宿主。
 *
 * @param anchor 带 `data-eid` 的元素
 * @returns 文本宿主元素（找不到时返回 `null`）
 */
function textHostOf(anchor: Element): HTMLElement | null {
  if (anchor.tagName === 'LI') {
    const paragraph = anchor.querySelector('p');
    return paragraph instanceof HTMLElement ? paragraph : null;
  }
  return anchor instanceof HTMLElement ? anchor : null;
}

/**
 * 从某个 DOM 节点解析出「第几天 / 哪个地点 / 第几个」。
 *
 * @param target 事件目标
 * @param getData 取当前数据
 * @returns 拖拽源描述（不在地点 chip 上、或数据里找不到该 key 时返回 `null`）
 */
function resolveSpot(target: Element | null, getData: () => TripData | null): DragSource | null {
  const spot = target?.closest?.('.spot[data-key]');
  if (!spot) return null;
  const placeKey = spot.getAttribute('data-key') ?? '';
  if (placeKey === '') return null;
  const card = spot.closest('article.daycard[data-d]');
  if (!card) return null;
  const dayNo = Number(card.getAttribute('data-d'));
  if (!Number.isInteger(dayNo) || dayNo < 1) return null;
  const day = getData()?.days.find((item) => item.day_no === dayNo);
  const index = day ? day.place_keys.indexOf(placeKey) : -1;
  return { dayNo, placeKey, index };
}

/**
 * 给已挂载的行程 DOM 挂上就地编辑交互。
 *
 * @param root 冒泡起点（= `TripSurface` 的宿主元素，`innerHTML` 会被整体替换但自身常在）
 * @param options 见 {@link AttachInlineEditOptions}
 * @returns cleanup（卸载 / `enabled` 变化时必须调用）
 */
export function attachInlineEdit(
  root: HTMLElement,
  options: AttachInlineEditOptions,
): () => void {
  // 无权限：一个监听器都不挂、一个节点都不注入（participant / 匿名访客完全无感）。
  if (!options.enabled) return () => undefined;

  let dragSource: DragSource | null = null;
  let suppressClick = false;
  let activeInput: HTMLInputElement | null = null;
  let addInput: HTMLInputElement | null = null;
  let observer: MutationObserver | null = null;
  let disposed = false;

  /** 关掉「+」展开的输入框（幂等）。 */
  const closeAddInput = (): void => {
    if (!addInput) return;
    const input = addInput;
    addInput = null;
    input.remove();
  };

  /**
   * 给一天卡片补上「可拖拽」与页脚「+」按钮（幂等：已存在就跳过）。
   *
   * @param card 日卡片
   */
  const decorateCard = (card: Element): void => {
    for (const spot of card.querySelectorAll('.spot[data-key]')) {
      if (spot.getAttribute('draggable') !== 'true') spot.setAttribute('draggable', 'true');
      spot.setAttribute(DRAGGABLE_ATTRIBUTE, 'spot');
    }

    const dayNo = Number(card.getAttribute('data-d'));
    if (!Number.isInteger(dayNo) || dayNo < 1) return;
    // 「+」挂在当天卡片页脚（行程没有单独的「看点」区块）。
    const box = card.querySelector('.dayfoot');
    if (!box) return;
    if (box.querySelector(`[data-testid="${ADD_PLACE_TESTID}"]`)) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ti-edit-add';
    button.setAttribute('data-testid', ADD_PLACE_TESTID);
    button.setAttribute(INJECTED_ATTRIBUTE, 'add');
    button.setAttribute('data-day-no', String(dayNo));
    button.setAttribute('title', '加一个地点');
    button.setAttribute('aria-label', `给第 ${dayNo} 天加一个地点`);
    button.textContent = '+';
    button.style.cssText = INJECTED_STYLE;
    box.appendChild(button);
  };

  /** 装饰整份行程（补 draggable 与「+」）。 */
  const decorate = (): void => {
    if (disposed) return;
    const list = root.querySelector('#daylist');
    if (!list) return;
    for (const card of list.querySelectorAll('article.daycard')) decorateCard(card);
  };

  /**
   * 重连观察器（装饰过程会改 DOM，先断开再改再连，避免自触发死循环）。
   *
   * 【为什么观察 `root` 而不是 `#daylist`】宿主每次换 data 都会把 `host.innerHTML`
   * 整体替换 —— `#daylist` 会变成**另一个**元素，盯着被替换节点的观察器再也收不到消息，
   * 于是「改完一处之后 + 按钮与可拖拽属性全没了」。根节点本身始终存在，盯它才可靠。
   */
  const reconnect = (): void => {
    if (!observer) return;
    observer.observe(root, { childList: true, subtree: true });
  };

  /** 用「断开 → 装饰 → 重连」跑一次装饰。 */
  const decorateSafely = (): void => {
    if (disposed) return;
    const reconnectNeeded = observer !== null;
    if (observer) observer.disconnect();
    decorate();
    if (reconnectNeeded) reconnect();
  };

  /**
   * 进入文字级编辑：把文本宿主原地换成输入框。
   *
   * @param anchor 带 `data-eid` 的元素
   * @param eid 锚点
   */
  const startTextEdit = (anchor: Element, eid: string): void => {
    if (activeInput) return;
    const host = textHostOf(anchor);
    if (!host) return;

    const original = host.textContent ?? '';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = original;
    input.className = 'ti-edit-input';
    input.setAttribute('data-testid', TEXT_INPUT_TESTID);
    input.setAttribute(INJECTED_ATTRIBUTE, 'input');
    input.style.cssText = INPUT_STYLE;
    activeInput = input;

    let finished = false;
    const finish = (commit: boolean): void => {
      if (finished) return;
      finished = true;
      activeInput = null;
      input.removeEventListener('keydown', onKeyDown);
      input.removeEventListener('blur', onBlur);

      const value = input.value;
      // 输入框是自己插进去的；把它换回原宿主元素（保留 `<p>` / `h2` 的样式与层级）。
      if (input.parentNode) input.replaceWith(host);
      if (!commit) return;

      // 乐观更新：先让界面立刻看到新文本，再走数据层（数据一变渲染器会整体重画）。
      const previous = host.textContent ?? '';
      if (value === previous) return;
      host.textContent = value;
      try {
        options.onTextCommit(eid, value);
      } catch {
        // 校验失败（如标题被清空）：还原 DOM，用户看到的就是"没改成"。
        host.textContent = previous;
      }
    };

    function onKeyDown(event: KeyboardEvent): void {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        // 取消：把原宿主放回去，值保持原样。
        finish(false);
      }
    }

    function onBlur(): void {
      finish(true);
    }

    input.addEventListener('keydown', onKeyDown);
    input.addEventListener('blur', onBlur);

    host.replaceWith(input);
    input.focus();
    if (typeof input.select === 'function') input.select();
  };

  /**
   * 展开行内「+」的输入框（回车提交，Esc 关闭）。
   *
   * @param button 被点击的「+」按钮
   */
  const openAddInput = (button: HTMLElement): void => {
    closeAddInput();
    const dayNo = Number(button.getAttribute('data-day-no'));
    if (!Number.isInteger(dayNo) || dayNo < 1) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '地点名称';
    input.className = 'ti-edit-add-input';
    input.setAttribute('data-testid', ADD_PLACE_INPUT_TESTID);
    input.setAttribute(INJECTED_ATTRIBUTE, 'add-input');
    input.style.cssText = INPUT_STYLE + 'margin-left:0;flex:1 1 100%;width:100%;min-width:0;max-width:none;';
    addInput = input;

    const commit = (): void => {
      const name = input.value.trim();
      closeAddInput();
      if (name !== '') options.onAddPlace(dayNo, name);
    };

    for (const type of ['click', 'mousedown', 'pointerdown', 'input', 'keyup', 'keypress'] as const) {
      input.addEventListener(type, (event) => event.stopPropagation());
    }
    input.addEventListener('keydown', (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        commit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeAddInput();
      }
    });
    input.addEventListener('blur', () => {
      // 回车提交会先 remove 再 blur；`addInput` 已被置空 → 这里自然跳过。
      if (addInput !== input) return;
      const name = input.value.trim();
      closeAddInput();
      if (name !== '') options.onAddPlace(dayNo, name);
    });

    (button.parentElement ?? root).appendChild(input);
    input.focus();
  };

  /**
   * 点击分派：注入 UI → 交通方式标签 → 地点 chip → 文字锚点（顺序即优先级）。
   *
   * @param event 鼠标事件
   */
  const onClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const addButton = target.closest(`[data-testid="${ADD_PLACE_TESTID}"]`);
    if (addButton instanceof HTMLElement) {
      event.preventDefault();
      openAddInput(addButton);
      return;
    }
    // 自己注入的其它 UI（输入框等）不参与分派。
    if (target.closest(`[${INJECTED_ATTRIBUTE}]`)) return;

    // 交通方式标签：点一下循环切换（就地编辑，不用进"详情"）。
    const modeLabel = target.closest('.mini .mini-mode');
    if (modeLabel) {
      const mini = modeLabel.closest('.mini[data-segment-id]');
      const segmentId = mini?.getAttribute('data-segment-id') ?? '';
      if (segmentId !== '') {
        event.preventDefault();
        event.stopPropagation();
        options.onCycleSegmentMode(segmentId);
        return;
      }
    }

    // 地点 chip：拖拽结束后的那次 click 不算"点选"，否则一拖就弹详情栏。
    const spot = resolveSpot(target, options.getData);
    if (spot && spot.index >= 0) {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      options.onSelectPlace(spot.dayNo, spot.placeKey);
      return;
    }

    // 文字级：只有 `describeEid.editable === true` 的锚点才进输入框
    //（地点 chip / 交通段是结构·属性级，不许当文本改）。
    const anchor = target.closest(`[${EID_ATTRIBUTE}]`);
    if (!anchor) return;
    const eid = anchor.getAttribute(EID_ATTRIBUTE) ?? '';
    if (eid === '') return;
    const data = options.getData();
    if (!data) return;
    const description = describeEid(data, eid);
    if (!description || !description.editable) return;
    event.preventDefault();
    startTextEdit(anchor, eid);
  };

  /** 开始拖拽：记录源位置（同天重排 / 跨天移动都要它）。 */
  const onDragStart = (event: DragEvent): void => {
    const source = resolveSpot(event.target as Element | null, options.getData);
    if (!source || source.index < 0) return;
    dragSource = source;
    suppressClick = true;
    const transfer = event.dataTransfer;
    if (transfer) {
      try {
        transfer.effectAllowed = 'move';
        transfer.setData('text/plain', source.placeKey);
      } catch {
        // jsdom / 只读 DataTransfer：留空即可，源信息本来就在闭包里。
      }
    }
    const spot = (event.target as Element).closest('.spot[data-key]');
    spot?.classList.add(DRAGGING_CLASS);
  };

  /** 拖到合法落点时允许放置。 */
  const onDragOver = (event: DragEvent): void => {
    if (!dragSource) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const overSpot = target.closest('.spot[data-key]');
    const overCard = target.closest('article.daycard[data-d]');
    if (!overSpot && !overCard) return;
    event.preventDefault();
    const transfer = event.dataTransfer;
    if (transfer) {
      try {
        transfer.dropEffect = 'move';
      } catch {
        // 同上：拿不到 DataTransfer 也能继续。
      }
    }
  };

  /** 落点：同天 → 重排；跨天 → 移动。 */
  const onDrop = (event: DragEvent): void => {
    const source = dragSource;
    dragSource = null;
    if (!source) return;
    const target = event.target;
    if (!(target instanceof Element)) return;

    const overSpot = target.closest('.spot[data-key]');
    const card = overSpot?.closest('article.daycard[data-d]') ?? target.closest('article.daycard[data-d]');
    if (!card) return;
    const toDayNo = Number(card.getAttribute('data-d'));
    if (!Number.isInteger(toDayNo) || toDayNo < 1) return;
    event.preventDefault();

    if (toDayNo !== source.dayNo) {
      options.onMoveToDay(source.dayNo, source.placeKey, toDayNo);
      return;
    }

    const data = options.getData();
    const day = data?.days.find((item) => item.day_no === toDayNo);
    if (!day) return;
    const targetKey = overSpot?.getAttribute('data-key') ?? '';
    // 落在卡片空白处 = 挪到当天末尾。
    const toIndex = targetKey === '' ? day.place_keys.length - 1 : day.place_keys.indexOf(targetKey);
    if (toIndex < 0 || toIndex === source.index) return;
    options.onReorder(toDayNo, source.index, toIndex);
  };

  /**
   * 拖拽收尾：清掉临时态（无论成功与否）。
   *
   * 【为什么不在这里清 `suppressClick`】浏览器在拖拽结束后可能给源 chip 补一次
   * `click`（Chrome 会），那一次必须被吞掉，否则一拖就弹详情栏。
   * 真正的下一次点击一定先来 `mousedown`，在 `onMouseDown` 里清标记即可。
   */
  const onDragEnd = (): void => {
    dragSource = null;
    for (const spot of root.querySelectorAll(`.${DRAGGING_CLASS}`)) {
      spot.classList.remove(DRAGGING_CLASS);
    }
  };

  /** 任何一次新的按下都意味着「上一轮拖拽已经结束」→ 清掉吞点击标记。 */
  const onMouseDown = (): void => {
    if (dragSource === null) suppressClick = false;
  };

  root.addEventListener('click', onClick);
  root.addEventListener('mousedown', onMouseDown);
  root.addEventListener('dragstart', onDragStart);
  root.addEventListener('dragover', onDragOver);
  root.addEventListener('drop', onDrop);
  root.addEventListener('dragend', onDragEnd);

  // 首次装饰 + 渲染器重画后自动重装（筛选 / 编辑都会整体替换 `#daylist`）。
  decorate();
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => decorateSafely());
    observer.observe(root, { childList: true, subtree: true });
  }

  return () => {
    disposed = true;
    root.removeEventListener('click', onClick);
    root.removeEventListener('mousedown', onMouseDown);
    root.removeEventListener('dragstart', onDragStart);
    root.removeEventListener('dragover', onDragOver);
    root.removeEventListener('drop', onDrop);
    root.removeEventListener('dragend', onDragEnd);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    closeAddInput();
    if (activeInput) {
      activeInput.remove();
      activeInput = null;
    }
    // 注入节点与临时属性全部撤掉（不留下"能拖但拖不动"的死属性）。
    for (const node of root.querySelectorAll(`[${INJECTED_ATTRIBUTE}]`)) node.remove();
    for (const spot of root.querySelectorAll('.spot[data-key]')) {
      spot.removeAttribute('draggable');
      spot.removeAttribute(DRAGGABLE_ATTRIBUTE);
      spot.classList.remove(DRAGGING_CLASS);
    }
  };
}

export default attachInlineEdit;
