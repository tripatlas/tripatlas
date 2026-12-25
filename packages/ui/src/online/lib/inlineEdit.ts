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
 * | 当天备注 | 点卡片底部的备注条或页脚「添加备注」→ 多行编辑（失焦保存，可删除），无备注也可新增 |
 * | 结构级 | 地点 chip 拖拽（同天重排 / 跨天移动）、「添加地点」（回调宿主打开平台添加弹层，默认时段未定）、交通方式标签循环切换 |
 * | 属性级 | 点击地点 chip → 回调宿主打开详情抽屉 |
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

import { effectiveStepSlot, type Trip, type TripSlot, type TripStep } from '@tripatlas/core';
import { describeEid, EID_ATTRIBUTE } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core/types';
import {
  ensureRowActions,
  trimRowActions,
  ROW_ACTIONS_CLASS,
  ROW_CARD_CLASS,
  ROW_EDITING_CLASS,
} from './rowActions.js';

/** 页脚「+ 添加地点」按钮的 `data-testid`（测试与样式都靠它）。 */
export const ADD_PLACE_TESTID = 'ti-edit-add-place';

/** 添加地点弹层里的名称输入框 `data-testid`。 */
export const ADD_PLACE_INPUT_TESTID = 'ti-edit-add-input';

/** 添加地点弹层里的时段选择 `data-testid`。 */
export const ADD_PLACE_SLOT_TESTID = 'ti-edit-add-slot';

/** 添加地点弹层里的确认按钮 `data-testid`。 */
export const ADD_PLACE_CONFIRM_TESTID = 'ti-edit-add-confirm';

/** 添加地点弹层里的备注输入框 `data-testid`。 */
export const ADD_PLACE_NOTE_TESTID = 'ti-edit-add-note-input';

/** 文字级编辑输入框 `data-testid`。 */
export const TEXT_INPUT_TESTID = 'ti-edit-text-input';

/** 多步骤时段逐步骤编辑器容器 `data-testid`。 */
export const SLOT_STEPS_EDITOR_TESTID = 'ti-edit-slot-editor';

/** 多步骤时段每一步的输入框 `data-testid`（另带 `data-step-id`）。 */
export const SLOT_STEP_INPUT_TESTID = 'ti-edit-slot-step';

/** 多步骤时段逐步骤编辑器的保存按钮 `data-testid`。 */
export const SLOT_STEP_SAVE_TESTID = 'ti-edit-slot-save';

/** 多步骤时段逐步骤编辑器的取消按钮 `data-testid`。 */
export const SLOT_STEP_CANCEL_TESTID = 'ti-edit-slot-cancel';

/** 多步骤时段逐步骤编辑器的错误提示 `data-testid`。 */
export const SLOT_STEP_ERROR_TESTID = 'ti-edit-slot-error';

/** 行内「+ 备注」按钮 `data-testid`。 */
export const DAY_NOTE_ADD_TESTID = 'ti-edit-add-note';

/** 当天备注编辑器容器 `data-testid`。 */
export const DAY_NOTE_EDITOR_TESTID = 'ti-edit-note-editor';

/** 当天备注多行输入框 `data-testid`。 */
export const DAY_NOTE_INPUT_TESTID = 'ti-edit-note-input';

/** 当天备注删除按钮 `data-testid`。 */
export const DAY_NOTE_DELETE_TESTID = 'ti-edit-note-delete';

/** 地点 / 交通行右上角的编辑图标 `data-testid`（仅编辑模式注入）。 */
export const EDIT_ROW_TESTID = 'ti-edit-row-edit';

/** 拖拽排序把手标记（实例注入，cleanup 时按属性移除）。 */
export const DRAG_HANDLE_ATTRIBUTE = 'data-ti-edit-drag-handle';
export const DRAG_HANDLE_TESTID = 'ti-edit-drag-handle';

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

/** 逐步骤提交的一项：步骤 id 与它的新正文。 */
export interface StepTextCommit {
  stepId: string;
  do: string;
}

/** 本模块的事件回调（全部由宿主翻译成 `TripData` 变换）。 */
export interface InlineEditHandlers {
  /** 文字级提交（`Enter` / 失焦）。 */
  onTextCommit: (eid: string, text: string) => void;
  /** 多步骤时段逐步骤编辑的批量提交（一次应用，一条撤销记录）。 */
  onStepTextsCommit?: (updates: StepTextCommit[]) => void;
  /** 同一天内重排地点。 */
  onReorder: (dayNo: number, fromIndex: number, toIndex: number) => void;
  /** 同一天内按稳定地点 key 重排（优先于 onReorder，不受合成地点影响）。 */
  onReorderPlaces?: (dayNo: number, fromKey: string, targetKey: string) => void;
  /** 跨天移动地点。 */
  onMoveToDay: (fromDayNo: number, placeKey: string, toDayNo: number) => void;
  /** 点页脚「+ 添加地点」→ 宿主打开平台添加弹层（名称与时段由弹层收集）。 */
  onRequestAddPlace?: (dayNo: number) => void;
  /** 点交通方式标签 → 循环切换该段方式。 */
  onCycleSegmentMode: (segmentId: string) => void;
  /** 点地点行编辑图标 → 打开右侧详情栏。 */
  onSelectPlace: (dayNo: number, placeKey: string) => void;
  /** 点交通行编辑图标 → 打开交通段详情栏。 */
  onSelectSegment?: (dayNo: number, segmentId: string) => void;
}

/** `attachInlineEdit` 的入参。 */
export interface AttachInlineEditOptions extends InlineEditHandlers {
  /** 是否启用（无 itinerary:write 时为 `false`：不挂监听、不注入任何节点）。 */
  enabled: boolean;
  /** 取当前渲染所用数据（回调里读**最新**值，禁止缓存）。 */
  getData: () => TripData | null;
  /** 取当前作者态行程（多步骤时段总览据此展开逐步骤编辑；不传时退回单文本编辑）。 */
  getTrip?: () => Trip | null;
}

/** 拖拽源的描述。 */
interface DragSource {
  dayNo: number;
  placeKey: string;
  index: number;
}

/** 创建内联图标（与定位图标同一套描边参数）。 */
function createRowIcon(paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ti-edit-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

/** 铅笔（编辑）图标。 */
function createEditIcon(): SVGSVGElement {
  return createRowIcon(['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'm15 5 4 4']);
}

/** 加号（添加地点）图标。 */
function createPlusIcon(): SVGSVGElement {
  return createRowIcon(['M12 5v14', 'M5 12h14']);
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

/** 当天备注编辑器容器外观（与渲染器 `.daynote-row` 保持同一块视觉区域）。 */
const NOTE_EDITOR_STYLE =
  'flex:1;min-width:0;margin:0;padding:8px 12px;background:var(--soft);border-radius:10px;display:grid;gap:8px;';

/** 当天备注多行输入框外观。 */
const NOTE_TEXTAREA_STYLE =
  'font:inherit;font-size:13px;line-height:1.6;color:var(--body-ink);background:var(--card);' +
  'border:1px solid color-mix(in srgb, var(--air) 55%, var(--card));border-radius:8px;' +
  'padding:8px 10px;width:100%;min-height:76px;resize:vertical;box-sizing:border-box;outline:none;';

/** 当天备注编辑器的操作按钮外观。 */
const NOTE_ACTION_STYLE =
  'font:inherit;font-size:12px;line-height:18px;padding:2px 12px;border-radius:8px;' +
  'border:1px solid color-mix(in srgb, currentColor 55%, transparent);background:transparent;' +
  'color:inherit;cursor:pointer;';

/** 多步骤时段逐步骤编辑器容器外观（嵌在 `.livebody` 内，替换被隐藏的总览段）。 */
const SLOT_EDITOR_STYLE =
  'min-width:0;width:100%;margin-top:4px;padding:8px 10px;background:var(--soft);border-radius:10px;' +
  'display:grid;gap:6px;box-sizing:border-box;';

/** 多步骤时段逐步骤编辑器标题外观。 */
const SLOT_TITLE_STYLE = 'font-size:13px;font-weight:600;line-height:1.4;';

/** 多步骤时段逐步骤编辑器说明 / 步骤标签外观。 */
const SLOT_HINT_STYLE = 'font-size:12px;line-height:1.45;opacity:.75;';

/** 多步骤时段每一步输入框外观（自动增高，贴近正文排版）。 */
const SLOT_TEXTAREA_STYLE =
  'font:inherit;font-size:13px;line-height:1.55;color:var(--body-ink);background:var(--card);' +
  'border:1px solid color-mix(in srgb, var(--air) 55%, var(--card));border-radius:8px;' +
  'padding:6px 8px;width:100%;min-height:34px;resize:none;overflow:hidden;box-sizing:border-box;outline:none;';

/** 多步骤时段逐步骤编辑器错误提示外观。 */
const SLOT_ERROR_STYLE = 'font-size:12px;line-height:1.45;color:var(--warn-ink);';

/** 时段 key → 中文标签。 */
const SLOT_LABELS: Readonly<Record<TripSlot, string>> = {
  morning: '上午',
  afternoon: '下午',
  evening: '晚上',
};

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
/** 把编译器为当晚住宿自动补出的地点节点标记为不可排序（它不是用户步骤，没有可移动的 step）。 */
function markSyntheticStayRows(card: Element): void {
  for (const mini of card.querySelectorAll('.mini[data-segment-id^="__stay-"]')) {
    const toKey = mini.getAttribute('data-to') ?? '';
    const segNode = mini.closest('.livenode');
    let next = segNode?.nextElementSibling ?? null;
    while (next) {
      if (next.getAttribute('data-kind') === 'spot') {
        const row = next.querySelector('.nodebody[data-place-key]');
        if (row && toKey !== '' && row.getAttribute('data-place-key') === toKey) {
          next.setAttribute('data-ti-synthetic-stay', '1');
        }
        break;
      }
      if (next.getAttribute('data-kind') !== 'slot') break;
      next = next.nextElementSibling;
    }
  }
  for (const node of card.querySelectorAll('.livenode[data-kind="spot"]')) {
    const key = node.getAttribute('data-live-node') ?? '';
    if (key.includes('-__stay-')) node.setAttribute('data-ti-synthetic-stay', '1');
  }
}

/** 卡片内真实地点 chip 元素（按 DOM 顺序，排除住宿自动节点、合成地点与重复 key）。 */
function realSpotElements(card: Element | null): HTMLElement[] {
  if (!card) return [];
  const out: HTMLElement[] = [];
  const seen = new Set<string>();
  for (const spot of card.querySelectorAll<HTMLElement>('.nodebody[data-place-key] .spot[data-key]')) {
    const key = spot.getAttribute('data-key') ?? '';
    if (key === '' || key.startsWith('__') || seen.has(key)) continue;
    const node = spot.closest('.livenode');
    if (node?.hasAttribute('data-ti-synthetic-stay') || spot.closest('[data-ti-synthetic-stay]')) continue;
    seen.add(key);
    out.push(spot);
  }
  return out;
}

/** 卡片内真实地点 chip 的 key 顺序（只取可排序的地点行，排除住宿自动节点、交通段端点与合成地点）。 */
function realSpotKeys(card: Element | null): string[] {
  return realSpotElements(card)
    .map((spot) => spot.getAttribute('data-key') ?? '')
    .filter((key) => key !== '');
}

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
  /** 拖拽结束后短暂吞掉补发的 click（时间戳毫秒）。 */
  let pointerSuppressClickUntil = 0;
  /** 按住拖拽状态（鼠标、触屏、手写笔统一走指针事件，不再使用可见的上下按钮）。 */
  let pointerDrag: {
    pointerId: number;
    source: DragSource;
    spot: HTMLElement | null;
    startX: number;
    startY: number;
    x: number;
    y: number;
    active: boolean;
    handle: boolean;
    pointerType: string;
    timer: unknown;
    autoScrollTimer: unknown;
    ghost: HTMLElement | null;
    dropLine: HTMLElement | null;
    dropCard: Element | null;
  } | null = null;
  const POINTER_HOLD_MS = 280;
  const POINTER_SLOP_PX = 8;
  const POINTER_MOUSE_SLOP_PX = 4;
  let activeInput: HTMLInputElement | HTMLTextAreaElement | null = null;
  let activeNote: {
    dayNo: number;
    editor: HTMLElement;
    textarea: HTMLTextAreaElement;
    originalNote: string;
    hiddenHost: HTMLElement | null;
    previousDisplay: string;
  } | null = null;
  let activeSlotEditor: {
    dayNo: number;
    slot: TripSlot;
    editor: HTMLElement;
    host: HTMLElement;
    previousDisplay: string;
  } | null = null;
  let observer: MutationObserver | null = null;
  let disposed = false;

  /**
   * 给一天卡片补上「可拖拽」与页脚「+」按钮（幂等：已存在就跳过）。
   *
   * @param card 日卡片
   */
  const decorateCard = (card: Element): void => {
    markSyntheticStayRows(card);
    for (const spot of card.querySelectorAll('.spot[data-key]')) {
      if (spot.closest('[data-ti-synthetic-stay]')) continue;
      spot.removeAttribute('draggable');
      spot.setAttribute(DRAGGABLE_ATTRIBUTE, 'spot');
    }

    const dayNo = Number(card.getAttribute('data-d'));
    if (!Number.isInteger(dayNo) || dayNo < 1) return;
    // 「+」挂在当天卡片页脚（行程没有单独的「看点」区块）。
    const box = card.querySelector('.dayfoot');
    if (!box) return;
    // 每天只有一个带可见文字标签的「添加地点」入口（不做仅图标「+」）。
    if (!box.querySelector(`[data-testid="${ADD_PLACE_TESTID}"]`)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ti-edit-add';
      button.setAttribute('data-testid', ADD_PLACE_TESTID);
      button.setAttribute(INJECTED_ATTRIBUTE, 'add');
      button.setAttribute('data-day-no', String(dayNo));
      button.setAttribute('title', '添加地点');
      button.setAttribute('aria-label', `给第 ${dayNo} 天添加地点`);
      button.appendChild(createPlusIcon());
      const label = document.createElement('span');
      label.className = 'ti-edit-add__label';
      label.textContent = '添加地点';
      button.appendChild(label);
      box.appendChild(button);
    }
    // 没有当天备注时，在页脚提供「添加备注」入口（有备注时点击备注条本身即可编辑）。
    if (
      !card.querySelector('.daynote') &&
      !box.querySelector(`[data-testid="${DAY_NOTE_ADD_TESTID}"]`)
    ) {
      const noteButton = document.createElement('button');
      noteButton.type = 'button';
      noteButton.className = 'ti-edit-add-note';
      noteButton.setAttribute('data-testid', DAY_NOTE_ADD_TESTID);
      noteButton.setAttribute(INJECTED_ATTRIBUTE, 'add-note');
      noteButton.setAttribute('data-day-no', String(dayNo));
      noteButton.setAttribute('title', '添加备注');
      noteButton.setAttribute('aria-label', `给第 ${dayNo} 天添加备注`);
      noteButton.textContent = '添加备注';
      noteButton.style.cssText = INJECTED_STYLE;
      box.appendChild(noteButton);
    }

    // 顺序索引只统计真实地点：渲染器会在卡片里插入起点 `__origin`、住宿等合成 spot，
    // 直接按 `.spot` 全量取序号会让传给核心的索引整体错位，重排时报「拖拽位置无效」。
    const spots = realSpotKeys(card);

    // 每行右上角（定位图标旁）注入编辑图标：地点行打开地点详情，交通行打开交通详情。
    // 编译器生成的合成地点 / 接驳段不提供编辑入口。
    for (const row of card.querySelectorAll<HTMLElement>('.nodebody[data-place-key]')) {
      const placeKey = row.getAttribute('data-place-key') ?? '';
      if (placeKey === '' || placeKey.startsWith('__')) continue;
      const syntheticStay = Boolean(row.closest('[data-ti-synthetic-stay]'));
      if (!syntheticStay && spots.includes(placeKey)) decorateRowDragHandle(row, dayNo, placeKey);
      decorateRowEdit(row, dayNo, 'spot', placeKey, '编辑地点');
    }
    for (const row of card.querySelectorAll<HTMLElement>('.nodebody[data-place-key]')) {
      if (!row.closest('[data-ti-synthetic-stay]')) continue;
      row.querySelector(`[${DRAG_HANDLE_ATTRIBUTE}]`)?.remove();
    }
    for (const mini of card.querySelectorAll<HTMLElement>('.mini[data-segment-id]')) {
      const segmentId = mini.getAttribute('data-segment-id') ?? '';
      if (segmentId === '' || segmentId.startsWith('__')) continue;
      decorateRowEdit(mini, dayNo, 'segment', segmentId, '编辑交通');
    }
  };

  /** 在地点 chip 前补一个拖拽把手（仅真实地点；按住拖动或键盘上下键排序）。 */
  const decorateRowDragHandle = (row: HTMLElement, dayNo: number, placeKey: string): void => {
    if (row.querySelector(`[${DRAG_HANDLE_ATTRIBUTE}]`)) return;
    const spot = row.querySelector('.spot[data-key]');
    if (!spot) return;
    const handle = document.createElement('span');
    handle.className = 'ti-edit-drag-handle';
    handle.setAttribute(DRAG_HANDLE_ATTRIBUTE, '1');
    handle.setAttribute('data-testid', DRAG_HANDLE_TESTID);
    handle.setAttribute('data-place-key', placeKey);
    handle.setAttribute('data-day-no', String(dayNo));
    handle.setAttribute('role', 'button');
    handle.setAttribute('tabindex', '0');
    handle.setAttribute('aria-label', `拖动排序：${spot.textContent?.trim() || placeKey}（也可按上下方向键移动）`);
    handle.setAttribute('title', '按住拖动排序');
    const dots = document.createElement('span');
    dots.className = 'ti-edit-drag-dots';
    dots.setAttribute('aria-hidden', 'true');
    handle.appendChild(dots);
    // 放在地点 chip 内部最前面：跟随 chip 的行内布局，不会把整行撑成两块。
    spot.insertBefore(handle, spot.firstChild);
  };

  /** 在卡片右上角操作槽里补上编辑图标（幂等）。 */
  const decorateRowEdit = (
    card: HTMLElement,
    dayNo: number,
    kind: 'spot' | 'segment',
    key: string,
    label: string,
  ): void => {
    card.classList.add(ROW_CARD_CLASS, ROW_EDITING_CLASS);
    let button = card.querySelector<HTMLButtonElement>(`[data-testid="${EDIT_ROW_TESTID}"]`);
    if (!button) {
      const bar = ensureRowActions(card);
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'ta-row-action ta-row-action--edit';
      button.setAttribute('data-testid', EDIT_ROW_TESTID);
      button.setAttribute(INJECTED_ATTRIBUTE, 'edit-row');
      button.setAttribute('data-ta-row-action', 'edit');
      button.setAttribute('data-row-kind', kind);
      button.setAttribute('data-row-key', key);
      button.setAttribute('data-day-no', String(dayNo));
      button.setAttribute('title', label);
      button.setAttribute('aria-label', label);
      button.appendChild(createEditIcon());
      bar.appendChild(button);
    } else if (button.parentElement?.classList.contains(ROW_ACTIONS_CLASS) !== true) {
      ensureRowActions(card).appendChild(button);
    }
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
    if (activeSlotEditor && !activeSlotEditor.editor.isConnected) activeSlotEditor = null;
    const reconnectNeeded = observer !== null;
    if (observer) observer.disconnect();
    decorate();
    if (reconnectNeeded) reconnect();
  };

  /** 关闭多步骤时段的逐步骤编辑器并恢复被隐藏的总览段。 */
  const closeSlotEditor = (): void => {
    const current = activeSlotEditor;
    if (!current) return;
    activeSlotEditor = null;
    current.editor.remove();
    if (current.host.isConnected) current.host.style.display = current.previousDisplay;
  };

  /**
   * 打开多步骤时段的「逐步骤编辑器」：每个步骤一个输入框，保存时把有变化的步骤一次性提交。
   *
   * 时段总览是把多个步骤用「；」拼成的合成文案；多步骤时不再整段替换，
   * 而是分别编辑每一步的 `do`，避免拆分回填时复用旧文案或重复。
   *
   * @param anchor 时段总览节点（`[data-eid="day:N:slot:<slot>"]`）
   * @param dayNo 行程日
   * @param slot 时段 key
   * @param steps 该时段的步骤（按行程顺序）
   * @returns 是否已打开（或聚焦到已有编辑器）
   */
  const openSlotStepsEditor = (
    anchor: Element,
    dayNo: number,
    slot: TripSlot,
    steps: readonly TripStep[],
  ): boolean => {
    const current = activeSlotEditor;
    if (current) {
      if (!current.editor.isConnected) {
        activeSlotEditor = null;
      } else if (current.dayNo === dayNo && current.slot === slot) {
        current.editor.querySelector<HTMLTextAreaElement>(`[data-testid="${SLOT_STEP_INPUT_TESTID}"]`)?.focus();
        return true;
      } else {
        closeSlotEditor();
      }
    }
    if (activeInput?.isConnected) activeInput.blur();
    const host = textHostOf(anchor);
    const parent = host?.parentElement;
    if (!host || !parent) return false;

    const label = SLOT_LABELS[slot];
    const errorId = 'ti-edit-slot-error';
    const editor = document.createElement('div');
    editor.className = 'ti-edit-slot-editor';
    editor.setAttribute('data-testid', SLOT_STEPS_EDITOR_TESTID);
    editor.setAttribute(INJECTED_ATTRIBUTE, 'slot-editor');
    editor.setAttribute('data-day-no', String(dayNo));
    editor.setAttribute('data-slot', slot);
    editor.setAttribute('role', 'group');
    editor.setAttribute('aria-label', `编辑${label}安排`);
    editor.style.cssText = SLOT_EDITOR_STYLE;

    const title = document.createElement('div');
    title.textContent = `编辑${label}安排`;
    title.style.cssText = SLOT_TITLE_STYLE;
    editor.appendChild(title);

    const hint = document.createElement('div');
    hint.textContent = `共 ${steps.length} 步，每步分开修改，保存后一起生效。`;
    hint.style.cssText = SLOT_HINT_STYLE;
    editor.appendChild(hint);

    // 错误提示元素先创建、在步骤字段之后插入，便于输入框在编辑时清掉校验态。
    const error = document.createElement('div');
    error.id = errorId;
    error.setAttribute('data-testid', SLOT_STEP_ERROR_TESTID);
    error.setAttribute('role', 'alert');
    error.style.cssText = SLOT_ERROR_STYLE;
    error.hidden = true;

    const data = options.getData();
    const inputs: HTMLTextAreaElement[] = [];
    const initialValues: string[] = [];
    const grow = (input: HTMLTextAreaElement): void => {
      input.style.height = 'auto';
      if (input.scrollHeight > 0) input.style.height = `${Math.max(input.scrollHeight, 34)}px`;
    };
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index] as TripStep;
      const initial = String(step.do ?? '');
      const placeName = data?.places.find((place) => place.key === step.place)?.name ?? step.place ?? '';
      const field = document.createElement('div');
      field.style.cssText = 'display:grid;gap:4px;min-width:0;';
      const fieldId = `${errorId}-${dayNo}-${slot}-${index}`;
      const stepLabel = document.createElement('label');
      stepLabel.htmlFor = fieldId;
      stepLabel.textContent = `第 ${index + 1} 步${placeName ? ` · ${placeName}` : ''}`;
      stepLabel.style.cssText = SLOT_HINT_STYLE;
      const input = document.createElement('textarea');
      input.id = fieldId;
      input.rows = 1;
      input.value = initial;
      input.className = 'ti-edit-slot-step-input';
      input.setAttribute('data-testid', SLOT_STEP_INPUT_TESTID);
      input.setAttribute(INJECTED_ATTRIBUTE, 'slot-step-input');
      input.setAttribute('data-step-id', step.id);
      input.setAttribute('aria-describedby', errorId);
      input.style.cssText = SLOT_TEXTAREA_STYLE;
      input.addEventListener('input', () => {
        grow(input);
        // 用户开始修正后立刻撤销校验态，错误提示随之收起；再次保存时重新校验。
        input.removeAttribute('aria-invalid');
        error.hidden = true;
        error.textContent = '';
      });
      input.addEventListener('keydown', (event: KeyboardEvent) => {
        // 只阻断冒泡到行程根节点；输入法组合中的 Enter 用于上屏，不提交。
        event.stopPropagation();
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (index < inputs.length - 1) {
          const next = inputs[index + 1];
          next?.focus();
          next?.select?.();
        } else {
          finish(true);
        }
      });
      field.appendChild(stepLabel);
      field.appendChild(input);
      editor.appendChild(field);
      inputs.push(input);
      initialValues.push(initial.trim());
    }

    editor.appendChild(error);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
    const saveButton = document.createElement('button');
    saveButton.type = 'button';
    saveButton.textContent = '保存';
    saveButton.setAttribute('data-testid', SLOT_STEP_SAVE_TESTID);
    saveButton.setAttribute(INJECTED_ATTRIBUTE, 'slot-save');
    saveButton.style.cssText = `${NOTE_ACTION_STYLE}font-weight:600;`;
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.textContent = '取消';
    cancelButton.setAttribute('data-testid', SLOT_STEP_CANCEL_TESTID);
    cancelButton.setAttribute(INJECTED_ATTRIBUTE, 'slot-cancel');
    cancelButton.style.cssText = NOTE_ACTION_STYLE;
    // 按下按钮时不让 textarea 先失焦（否则 click 前就提交/关闭了）。
    for (const button of [saveButton, cancelButton]) {
      for (const type of ['mousedown', 'pointerdown'] as const) {
        button.addEventListener(type, (event) => event.preventDefault());
      }
    }
    saveButton.addEventListener('click', (event) => {
      event.preventDefault();
      finish(true);
    });
    cancelButton.addEventListener('click', (event) => {
      event.preventDefault();
      finish(false);
    });
    actions.appendChild(saveButton);
    actions.appendChild(cancelButton);
    editor.appendChild(actions);

    // 编辑器内部点击/输入不参与根节点的事件分派（避免被当成行程正文点击）。
    for (const type of ['click', 'mousedown', 'pointerdown', 'input', 'keyup', 'keypress'] as const) {
      editor.addEventListener(type, (event) => event.stopPropagation());
    }
    // 失焦保存：焦点移到编辑器外时保存；字段间切换与点击按钮不触发。
    editor.addEventListener('focusout', (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && editor.contains(next)) return;
      finish(true);
    });

    const showError = (message: string, invalid: HTMLTextAreaElement | null): void => {
      error.textContent = message;
      error.hidden = false;
      for (const input of inputs) input.removeAttribute('aria-invalid');
      if (invalid) {
        invalid.setAttribute('aria-invalid', 'true');
        invalid.focus();
      }
    };

    function finish(commit: boolean): void {
      if (activeSlotEditor?.editor !== editor) return;
      if (!commit) {
        closeSlotEditor();
        return;
      }
      const values = inputs.map((input) => input.value.trim());
      const emptyIndex = values.findIndex((value) => value === '');
      if (emptyIndex >= 0) {
        showError('步骤正文不能为空', inputs[emptyIndex] ?? null);
        return;
      }
      const updates: StepTextCommit[] = [];
      for (let index = 0; index < steps.length; index += 1) {
        const value = values[index] ?? '';
        if (value !== initialValues[index]) {
          updates.push({ stepId: (steps[index] as TripStep).id, do: value });
        }
      }
      if (updates.length === 0) {
        closeSlotEditor();
        return;
      }
      try {
        options.onStepTextsCommit?.(updates);
      } catch (failure) {
        // 数据层拒绝（如步骤已过期）：保留用户输入和编辑器，就近显示原因。
        showError(
          failure instanceof Error && failure.message ? failure.message : '保存失败，请稍后重试',
          null,
        );
        return;
      }
      closeSlotEditor();
    }

    const previousDisplay = host.style.display;
    host.style.display = 'none';
    parent.insertBefore(editor, host.nextSibling);
    activeSlotEditor = { dayNo, slot, editor, host, previousDisplay };
    for (const input of inputs) grow(input);
    const first = inputs[0];
    first?.focus();
    if (first && typeof first.setSelectionRange === 'function') {
      first.setSelectionRange(first.value.length, first.value.length);
    }
    return true;
  };

  /**
   * 进入文字级编辑：把文本宿主原地换成输入框。
   *
   * @param anchor 带 `data-eid` 的元素
   * @param eid 锚点
   */
  const startTextEdit = (anchor: Element, eid: string): void => {
    if (activeSlotEditor) closeSlotEditor();
    if (activeInput) {
      if (activeInput.isConnected) return;
      activeInput = null;
    }
    const host = textHostOf(anchor);
    if (!host) return;

    const original = host.textContent ?? '';
    const input = document.createElement('textarea');
    input.value = original;
    input.rows = 1;
    input.className = 'ti-edit-input';
    input.setAttribute('data-testid', TEXT_INPUT_TESTID);
    input.setAttribute(INJECTED_ATTRIBUTE, 'input');
    const hostStyle = typeof window !== 'undefined' ? window.getComputedStyle(host) : null;
    const hostHeight = typeof host.getBoundingClientRect === 'function' ? host.getBoundingClientRect().height : 0;
    const lineHeight = hostStyle ? Number.parseFloat(hostStyle.lineHeight) : Number.NaN;
    const minHeight = Math.ceil(Math.max(hostHeight, Number.isFinite(lineHeight) ? lineHeight : 0));
    const typography = hostStyle
      ? `font-family:${hostStyle.fontFamily};font-size:${hostStyle.fontSize};font-weight:${hostStyle.fontWeight};line-height:${hostStyle.lineHeight};`
      : '';
    input.style.cssText =
      INPUT_STYLE +
      typography +
      'resize:none;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;display:block;' +
      (minHeight > 0 ? `min-height:${minHeight}px;` : '');
    const autoGrow = (): void => {
      input.style.height = 'auto';
      const nextHeight = Math.max(minHeight, input.scrollHeight);
      if (nextHeight > 0) input.style.height = `${nextHeight}px`;
    };
    activeInput = input;

    let finished = false;
    const finish = (commit: boolean): void => {
      if (finished) return;
      finished = true;
      activeInput = null;
      input.removeEventListener('keydown', onKeyDown);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('input', autoGrow);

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
      // 单行文字：Enter 提交；输入法组合中的 Enter 只用于上屏，不提交。
      if (event.key !== 'Enter') return;
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      finish(true);
      // Esc 不再取消或还原文本：Esc 只用于关闭顶层弹层 / 菜单，已输入内容走 Enter 或失焦提交。
    }

    function onBlur(): void {
      finish(true);
    }

    input.addEventListener('keydown', onKeyDown);
    input.addEventListener('blur', onBlur);
    input.addEventListener('input', autoGrow);

    host.replaceWith(input);
    autoGrow();
    input.focus();
    if (typeof input.select === 'function') input.select();
  };

  /** 关闭当天备注编辑器并恢复被隐藏的原备注条。 */
  const closeNoteEditor = (): void => {
    const current = activeNote;
    if (!current) return;
    activeNote = null;
    current.editor.remove();
    if (current.hiddenHost && current.hiddenHost.isConnected) {
      current.hiddenHost.style.display = current.previousDisplay;
    }
  };

  /**
   * 打开某一天的备注编辑器（多行文本，失焦自动保存，可删除）。
   *
   * 不提供「保存 / 取消」按钮与 Ctrl/⌘+Enter、Esc 快捷键：离开输入框即保存；
   * Esc 只用于关闭顶层弹层 / 菜单，不会还原已保存文本。
   *
   * @param dayNo 行程日
   * @param host 已存在的备注条元素（无备注时为 `null`，编辑器追加到日卡片底部）
   */
  const openNoteEditor = (dayNo: number, host: HTMLElement | null): void => {
    if (activeSlotEditor) closeSlotEditor();
    if (activeNote) closeNoteEditor();
    if (activeInput) activeInput.blur();
    const card = root.querySelector<HTMLElement>(`article.daycard[data-d="${dayNo}"]`);
    if (!card) return;
    const originalNote = options.getData()?.days.find((item) => item.day_no === dayNo)?.note ?? '';
    const noteHost = host ?? card.querySelector<HTMLElement>('.daynote');
    const previousDisplay = noteHost ? noteHost.style.display : '';

    const editor = document.createElement('div');
    editor.className = 'ti-edit-note-editor';
    editor.setAttribute('data-testid', DAY_NOTE_EDITOR_TESTID);
    editor.setAttribute(INJECTED_ATTRIBUTE, 'note-editor');
    editor.setAttribute('data-day-no', String(dayNo));
    editor.style.cssText = NOTE_EDITOR_STYLE;

    const textarea = document.createElement('textarea');
    textarea.value = originalNote;
    textarea.placeholder = '写点当天备注，例如集合时间、预约码、穿衣提醒…';
    textarea.rows = 3;
    textarea.className = 'ti-edit-note-input';
    textarea.setAttribute('data-testid', DAY_NOTE_INPUT_TESTID);
    textarea.setAttribute(INJECTED_ATTRIBUTE, 'note-input');
    textarea.style.cssText = NOTE_TEXTAREA_STYLE;
    editor.appendChild(textarea);

    let lastCommitted = originalNote.trim();
    if (lastCommitted !== '') {
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.setAttribute('data-testid', DAY_NOTE_DELETE_TESTID);
      deleteButton.setAttribute(INJECTED_ATTRIBUTE, 'note-action');
      deleteButton.textContent = '删除备注';
      deleteButton.style.cssText = NOTE_ACTION_STYLE;
      // 按下时不让 textarea 先失焦关闭编辑器（否则 click 落不到按钮上）。
      for (const type of ['mousedown', 'pointerdown'] as const) {
        deleteButton.addEventListener(type, (event) => event.preventDefault());
      }
      deleteButton.addEventListener('click', (event) => {
        event.preventDefault();
        finish(true);
      });
      actions.appendChild(deleteButton);
      editor.appendChild(actions);
    }

    // 编辑器内部点击/输入不参与根节点的事件分派（避免被当成行程正文点击）。
    for (const type of ['click', 'mousedown', 'pointerdown', 'input', 'keyup', 'keypress'] as const) {
      editor.addEventListener(type, (event) => event.stopPropagation());
    }

    function finish(remove = false): void {
      if (activeNote?.editor !== editor) return;
      const value = remove ? '' : textarea.value.trim();
      if (value === lastCommitted) {
        closeNoteEditor();
        return;
      }
      try {
        options.onTextCommit(`day:${dayNo}:note`, value);
        lastCommitted = value;
      } catch {
        // 校验失败时保持原数据，下面关闭编辑器会恢复被隐藏的原备注条。
      } finally {
        closeNoteEditor();
      }
    }

    textarea.addEventListener('keydown', (event: KeyboardEvent) => {
      // 只阻断冒泡到行程根节点；不拦截 Esc / 组合键，Esc 不取消已输入内容。
      event.stopPropagation();
    });
    textarea.addEventListener('blur', (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && editor.contains(next)) return;
      finish();
    });

    if (noteHost) {
      noteHost.style.display = 'none';
      noteHost.parentElement?.insertBefore(editor, noteHost.nextSibling);
    } else {
      const label = document.createElement('span');
      label.className = 'daynote-label';
      label.textContent = '备注';
      label.style.paddingTop = '0';
      editor.insertBefore(label, textarea);
      card.appendChild(editor);
    }
    activeNote = { dayNo, editor, textarea, originalNote, hiddenHost: noteHost, previousDisplay };
    textarea.focus();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  };

  let editTrigger: HTMLButtonElement | null = null;

  const removeEditTrigger = (): void => {
    editTrigger?.remove();
    editTrigger = null;
  };

  /** 用户主动点「编辑」后才进入文字编辑，避免浏览时误触。 */
  const beginTextEdit = (anchor: Element, eid: string): void => {
    const anchorEl = anchor instanceof HTMLElement ? anchor : null;
    const noteMatch = /^day:(\d+):note$/.exec(eid);
    if (noteMatch) {
      const dayNo = Number(noteMatch[1]);
      if (!Number.isInteger(dayNo) || dayNo < 1) return;
      if (activeNote) {
        if (activeNote.dayNo === dayNo && activeNote.editor.isConnected) {
          activeNote.textarea.focus();
          return;
        }
        if (!activeNote.editor.isConnected) closeNoteEditor();
        else if (activeNote.dayNo === dayNo) return;
      }
      openNoteEditor(dayNo, anchorEl);
      return;
    }
    const slotMatch = /^day:(\d+):slot:([a-z]+)$/.exec(eid);
    if (slotMatch && options.onStepTextsCommit && options.getTrip) {
      const dayNo = Number(slotMatch[1]);
      const slot = slotMatch[2] as TripSlot;
      // v1 作者态的 `days` 按下标对应天数（没有 `day_no` 字段）。
      const day = dayNo >= 1 ? options.getTrip()?.days[dayNo - 1] : undefined;
      if (day && slot in SLOT_LABELS) {
        const steps = day.steps.filter((_, index) => effectiveStepSlot(day, index) === slot);
        if (steps.length > 1 && openSlotStepsEditor(anchor, dayNo, slot, steps)) return;
      }
    }
    startTextEdit(anchor, eid);
  };

  const showEditTrigger = (anchor: Element, eid: string): void => {
    removeEditTrigger();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ta-inline-edit-trigger';
    button.setAttribute('data-testid', 'ti-inline-edit-trigger');
    button.setAttribute(INJECTED_ATTRIBUTE, '');
    button.setAttribute('aria-label', '编辑文字');
    button.setAttribute('title', '编辑文字');
    button.appendChild(createEditIcon());
    const rect = anchor.getBoundingClientRect();
    const left = Math.min(Math.max(rect.left + rect.width / 2, 36), Math.max(36, window.innerWidth - 36));
    const top = rect.top >= 44 ? rect.top - 8 : rect.bottom + 8;
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;
    button.style.transform = top > rect.top ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
    button.addEventListener('click', (triggerEvent) => {
      triggerEvent.preventDefault();
      triggerEvent.stopPropagation();
      removeEditTrigger();
      beginTextEdit(anchor, eid);
    });
    document.body.appendChild(button);
    editTrigger = button;
  };

  /**
   * 点击分派：注入 UI → 交通方式标签 → 地点 chip → 文字锚点（顺序即优先级）。
   *
   * @param event 鼠标事件
   */
  const onClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (editTrigger && target !== editTrigger && !editTrigger.contains(target)) removeEditTrigger();

    const addButton = target.closest(`[data-testid="${ADD_PLACE_TESTID}"]`);
    if (addButton instanceof HTMLElement) {
      event.preventDefault();
      event.stopPropagation();
      const dayNo = Number(addButton.getAttribute('data-day-no'));
      if (!Number.isInteger(dayNo) || dayNo < 1) return;
      options.onRequestAddPlace?.(dayNo);
      return;
    }
    const editRowButton = target.closest(`[data-testid="${EDIT_ROW_TESTID}"]`);
    if (editRowButton instanceof HTMLElement) {
      event.preventDefault();
      event.stopPropagation();
      const dayNo = Number(editRowButton.getAttribute('data-day-no'));
      const kind = editRowButton.getAttribute('data-row-kind');
      const key = editRowButton.getAttribute('data-row-key') ?? '';
      if (!Number.isInteger(dayNo) || dayNo < 1 || key === '') return;
      if (kind === 'spot') options.onSelectPlace(dayNo, key);
      else if (kind === 'segment') options.onSelectSegment?.(dayNo, key);
      return;
    }
    const addNoteButton = target.closest(`[data-testid="${DAY_NOTE_ADD_TESTID}"]`);
    if (addNoteButton instanceof HTMLElement) {
      event.preventDefault();
      const dayNo = Number(addNoteButton.getAttribute('data-day-no'));
      if (!Number.isInteger(dayNo) || dayNo < 1) return;
      if (activeNote) {
        if (activeNote.dayNo === dayNo && activeNote.editor.isConnected) {
          activeNote.textarea.focus();
          return;
        }
        if (!activeNote.editor.isConnected) closeNoteEditor();
        else if (activeNote.dayNo === dayNo) return;
      }
      openNoteEditor(dayNo, null);
      return;
    }
    // 自己注入的其它 UI（输入框等）不参与分派；拖拽把手轻点不打开详情。
    if (target.closest(`[${INJECTED_ATTRIBUTE}]`)) return;
    if (target.closest(`[${DRAG_HANDLE_ATTRIBUTE}]`)) return;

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

    // 地点 chip：点击只做原生定位/查看，不隐式打开编辑栏；编辑由显式铅笔按钮触发。
    const spot = resolveSpot(target, options.getData);
    if (spot && spot.index >= 0) {
      if (suppressClick || Date.now() < pointerSuppressClickUntil) {
        suppressClick = false;
        pointerSuppressClickUntil = 0;
      }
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
    // 单击先出现「编辑」按钮，双击或点按钮才进入输入；避免阅读/滚动时误触。
    if (event.detail >= 2) {
      removeEditTrigger();
      beginTextEdit(anchor, eid);
    } else {
      showEditTrigger(anchor, eid);
    }
  };

  /** 开始拖拽：记录源位置（同天重排 / 跨天移动都要它）。 */
  const onDragStart = (event: DragEvent): void => {
    const source = resolveSpot(event.target as Element | null, options.getData);
    if (!source || source.index < 0 || source.placeKey.startsWith('__')) return;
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

  interface DropPlan {
    card: Element;
    toDayNo: number;
    keys: string[];
    fromIndex: number;
    finalIndex: number;
    targetKey: string;
    crossDay: boolean;
    noop: boolean;
    lineTop: number;
    lineLeft: number;
    lineWidth: number;
  }

  /**
   * 根据指针位置算出落点与插入线：指针在目标地点上半部 → 插到它前面，下半部 → 后面。
   * 同天重排最终位置与 core 的 key 重排语义（目标 key 最终落在目标原索引）一致。
   */
  const computeDropPlan = (source: DragSource, target: Element | null, y: number): DropPlan | null => {
    if (!target) return null;
    const hitSpot = target.closest<HTMLElement>('.spot[data-key]');
    const card = hitSpot?.closest('article.daycard[data-d]') ?? target.closest('article.daycard[data-d]');
    if (!card) return null;
    const toDayNo = Number(card.getAttribute('data-d'));
    if (!Number.isInteger(toDayNo) || toDayNo < 1) return null;
    const els = realSpotElements(card);
    const keys = els.map((el) => el.getAttribute('data-key') ?? '').filter((key) => key !== '');
    const rect = card.getBoundingClientRect();
    const blockRect = (el: Element): DOMRect =>
      (el.closest('.nodebody, .mini') ?? el).getBoundingClientRect();
    const lineLeft = els.length > 0 ? blockRect(els[0]!).left : rect.left + 16;
    const lineWidth =
      els.length > 0 ? Math.max(0, blockRect(els[0]!).width) : Math.max(0, rect.width - 32);
    if (keys.length === 0) {
      if (toDayNo === source.dayNo) return null;
      return {
        card,
        toDayNo,
        keys,
        fromIndex: -1,
        finalIndex: -1,
        targetKey: '',
        crossDay: true,
        noop: false,
        lineTop: rect.top + 16,
        lineLeft,
        lineWidth,
      };
    }
    let boundary: number;
    const hitKey = hitSpot?.getAttribute('data-key') ?? '';
    const hitIndex = keys.indexOf(hitKey);
    if (hitIndex >= 0) {
      const spotRect = els[hitIndex]!.getBoundingClientRect();
      boundary = y >= spotRect.top + spotRect.height / 2 ? hitIndex + 1 : hitIndex;
    } else {
      boundary = keys.length;
      for (let i = 0; i < keys.length; i += 1) {
        const spotRect = els[i]!.getBoundingClientRect();
        if (y < spotRect.top + spotRect.height / 2) {
          boundary = i;
          break;
        }
      }
    }
    const before = boundary <= 0;
    const after = boundary >= keys.length;
    const firstRect = blockRect(els[0]!);
    const lastRect = blockRect(els[els.length - 1]!);
    const lineTop = before
      ? firstRect.top - 3
      : after
        ? lastRect.bottom + 3
        : (blockRect(els[boundary - 1]!).bottom + blockRect(els[boundary]!).top) / 2;
    if (toDayNo !== source.dayNo) {
      return {
        card,
        toDayNo,
        keys,
        fromIndex: -1,
        finalIndex: -1,
        targetKey: '',
        crossDay: true,
        noop: false,
        lineTop,
        lineLeft,
        lineWidth,
      };
    }
    const fromIndex = keys.indexOf(source.placeKey);
    if (fromIndex < 0) return null;
    const finalIndex = boundary - (fromIndex < boundary ? 1 : 0);
    const noop = finalIndex === fromIndex || finalIndex < 0 || finalIndex >= keys.length;
    return {
      card,
      toDayNo,
      keys,
      fromIndex,
      finalIndex,
      targetKey: keys[finalIndex] ?? '',
      crossDay: false,
      noop,
      lineTop,
      lineLeft,
      lineWidth,
    };
  };

  const applyDropPlan = (source: DragSource, plan: DropPlan | null): void => {
    if (!plan) return;
    if (plan.crossDay) {
      if (plan.toDayNo !== source.dayNo) options.onMoveToDay(source.dayNo, source.placeKey, plan.toDayNo);
      return;
    }
    if (plan.noop || plan.targetKey === '' || plan.targetKey === source.placeKey) return;
    if (options.onReorderPlaces) {
      options.onReorderPlaces(plan.toDayNo, source.placeKey, plan.targetKey);
      return;
    }
    options.onReorder(plan.toDayNo, plan.fromIndex, plan.finalIndex);
  };

  /** 兼容旧 HTML5 drag/drop 事件（渲染器不再设置 draggable，仅作兜底）。 */
  const onDrop = (event: DragEvent): void => {
    const source = dragSource;
    dragSource = null;
    if (!source) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // jsdom 或未提供指针坐标的拖放：按「拖到目标地点位置上」处理。
    if (!(event.clientY > 0)) {
      const targetSpot = target.closest('.spot[data-key]');
      const card = target.closest('article.daycard[data-d]');
      if (targetSpot && card) {
        const toDayNo = Number(card.getAttribute('data-d'));
        const targetKey = targetSpot.getAttribute('data-key') ?? '';
        event.preventDefault();
        if (toDayNo !== source.dayNo) {
          options.onMoveToDay(source.dayNo, source.placeKey, toDayNo);
        } else if (targetKey && targetKey !== source.placeKey) {
          const keys = realSpotKeys(card);
          const fromIndex = keys.indexOf(source.placeKey);
          const toIndex = keys.indexOf(targetKey);
          if (fromIndex >= 0 && toIndex >= 0) {
            if (options.onReorderPlaces) options.onReorderPlaces(toDayNo, source.placeKey, targetKey);
            else options.onReorder(toDayNo, fromIndex, toIndex);
          }
        }
        return;
      }
    }
    const rect = target.getBoundingClientRect?.();
    const y = event.clientY > 0 ? event.clientY : (rect ? rect.bottom - 1 : 0);
    const plan = computeDropPlan(source, target, y);
    if (!plan) return;
    event.preventDefault();
    applyDropPlan(source, plan);
  };

  /** 清掉落点指示线与跨天高亮。 */
  const clearDropIndicator = (state: NonNullable<typeof pointerDrag>): void => {
    state.dropCard?.classList.remove('ti-edit-drop-target');
    state.dropCard = null;
    state.dropLine?.remove();
    state.dropLine = null;
  };

  /** 拖拽收尾：清掉高亮、ghost、插入线、计时器与拖拽 class。 */
  const clearPointerDragVisuals = (state: NonNullable<typeof pointerDrag>): void => {
    if (state.timer !== null) {
      globalThis.clearTimeout(state.timer as ReturnType<typeof globalThis.setTimeout>);
      state.timer = null;
    }
    if (state.autoScrollTimer !== null) {
      globalThis.clearInterval(state.autoScrollTimer as ReturnType<typeof globalThis.setInterval>);
      state.autoScrollTimer = null;
    }
    state.ghost?.remove();
    state.ghost = null;
    state.spot?.classList.remove(DRAGGING_CLASS, 'ti-edit-pressing');
    clearDropIndicator(state);
    document.body.classList.remove('ti-edit-drag-active');
    try {
      if (state.spot?.hasPointerCapture?.(state.pointerId)) {
        state.spot.releasePointerCapture(state.pointerId);
      }
    } catch {
      // 某些环境不支持 pointer capture：忽略。
    }
  };

  const cancelPointerDrag = (): void => {
    if (!pointerDrag) return;
    const state = pointerDrag;
    pointerDrag = null;
    clearPointerDragVisuals(state);
  };

  /** 在插入位置画一条跟手的落点线；跨天时同时高亮目标日卡片。 */
  const renderDropIndicator = (state: NonNullable<typeof pointerDrag>, plan: DropPlan | null): void => {
    if (!plan || (!plan.crossDay && plan.noop)) {
      clearDropIndicator(state);
      return;
    }
    if (!state.dropLine) {
      const line = document.createElement('div');
      line.className = 'ti-edit-drop-line';
      line.setAttribute('aria-hidden', 'true');
      document.body.appendChild(line);
      state.dropLine = line;
    }
    state.dropLine.style.left = `${plan.lineLeft}px`;
    state.dropLine.style.top = `${plan.lineTop}px`;
    state.dropLine.style.width = `${plan.lineWidth}px`;
    if (plan.crossDay) {
      if (state.dropCard !== plan.card) {
        state.dropCard?.classList.remove('ti-edit-drop-target');
        state.dropCard = plan.card;
        plan.card.classList.add('ti-edit-drop-target');
      }
    } else if (state.dropCard) {
      state.dropCard.classList.remove('ti-edit-drop-target');
      state.dropCard = null;
    }
  };

  /** 拖拽中根据指针下方元素更新落点线与高亮。 */
  const setPointerDropTarget = (state: NonNullable<typeof pointerDrag>, x: number, y: number): void => {
    const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    const plan = computeDropPlan(state.source, hit, y);
    renderDropIndicator(state, plan);
  };

  /** 找到指针所在位置最近的可滚动容器（渲染器移动端滚动的是宿主本身，桌面是 aside）。 */
  const findScrollableAncestor = (start: Element | null): Element | null => {
    let node: Element | null = start;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      if (/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`) && node.scrollHeight > node.clientHeight + 4) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  };

  /** 拖拽靠近上下边缘时自动滚动页面/行程容器。 */
  const autoScrollForPointer = (state: NonNullable<typeof pointerDrag>): void => {
    const edge = 84;
    const y = state.y;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    let delta = 0;
    if (y < edge) delta = -12;
    else if (viewportHeight > 0 && y > viewportHeight - edge) delta = 12;
    if (delta === 0) return;
    const scroller = findScrollableAncestor(state.spot) ?? document.scrollingElement;
    if (scroller && typeof scroller.scrollBy === 'function') scroller.scrollBy(0, delta);
    else if (scroller) scroller.scrollTop += delta;
  };

  /** 开始拖拽：创建跟手 ghost、标记源 chip、启动自动滚动。 */
  const activatePointerDrag = (state: NonNullable<typeof pointerDrag>): void => {
    state.active = true;
    state.timer = null;
    suppressClick = true;
    state.spot?.classList.remove('ti-edit-pressing');
    state.spot?.classList.add(DRAGGING_CLASS);
    document.body.classList.add('ti-edit-drag-active');
    try {
      state.spot?.setPointerCapture?.(state.pointerId);
    } catch {
      // 拿不到 pointer capture 时仍可按坐标判定落点。
    }
    try {
      navigator.vibrate?.(8);
    } catch {
      // 不支持震动：忽略。
    }
    const ghost = document.createElement('div');
    ghost.className = 'ti-edit-drag-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    const labelSource = state.spot?.cloneNode(true) as HTMLElement | undefined;
    labelSource?.querySelectorAll('.st, .vd').forEach((node) => node.remove());
    ghost.textContent = labelSource?.textContent?.trim() || state.spot?.textContent?.trim() || state.source.placeKey;
    positionGhost(ghost, state.x, state.y);
    document.body.appendChild(ghost);
    state.ghost = ghost;
    setPointerDropTarget(state, state.x, state.y);
    state.autoScrollTimer = globalThis.setInterval(() => {
      if (pointerDrag !== state || !state.active) return;
      autoScrollForPointer(state);
      setPointerDropTarget(state, state.x, state.y);
    }, 50);
  };

  const positionGhost = (ghost: HTMLElement, x: number, y: number): void => {
    ghost.style.left = `${x}px`;
    ghost.style.top = `${y}px`;
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.pointerType === 'pen' && event.button !== 0) return;
    if (event.isPrimary === false) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(`[${INJECTED_ATTRIBUTE}]`)) return;

    const handleEl = target.closest(`[${DRAG_HANDLE_ATTRIBUTE}]`);
    let spot: HTMLElement | null = null;
    let source: DragSource | null = null;
    if (handleEl) {
      const row = handleEl.closest('.nodebody[data-place-key]');
      spot = row?.querySelector<HTMLElement>('.spot[data-key]') ?? null;
      const dayNo = Number(handleEl.getAttribute('data-day-no'));
      const placeKey = handleEl.getAttribute('data-place-key') ?? '';
      if (!spot || !Number.isInteger(dayNo) || dayNo < 1 || placeKey === '' || placeKey.startsWith('__')) return;
      const day = options.getData()?.days.find((item) => item.day_no === dayNo);
      const index = day ? day.place_keys.indexOf(placeKey) : -1;
      source = { dayNo, placeKey, index };
    } else {
      spot = target.closest<HTMLElement>('.spot[data-key]');
      if (!spot || spot.closest('[data-ti-synthetic-stay]')) return;
      source = resolveSpot(target, options.getData);
      if (!source || source.index < 0 || source.placeKey.startsWith('__')) return;
    }

    cancelPointerDrag();
    // 新手势开始：清掉上一轮吞点击标记，避免误吞本次轻点。
    suppressClick = false;
    pointerSuppressClickUntil = 0;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    const pointerType = event.pointerType || 'mouse';
    const handle = Boolean(handleEl);
    const state: NonNullable<typeof pointerDrag> = {
      pointerId: event.pointerId ?? 1,
      source,
      spot,
      startX: x,
      startY: y,
      x,
      y,
      active: false,
      handle,
      pointerType,
      timer: null,
      autoScrollTimer: null,
      ghost: null,
      dropLine: null,
      dropCard: null,
    };
    pointerDrag = state;
    // 触屏在正文上按住约 0.28 秒进入拖拽（普通滑动仍用于滚动页面）；把手/鼠标在移动时激活。
    if (pointerType === 'touch' && !handle) {
      spot?.classList.add('ti-edit-pressing');
      state.timer = globalThis.setTimeout(() => {
        if (pointerDrag !== state) return;
        activatePointerDrag(state);
      }, POINTER_HOLD_MS);
    }
  };

  const onPointerMove = (event: PointerEvent): void => {
    const state = pointerDrag;
    if (!state || (event.pointerId !== undefined && event.pointerId !== state.pointerId)) return;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    if (!state.active) {
      const moved = Math.hypot(x - state.startX, y - state.startY);
      if (state.pointerType === 'touch' && !state.handle) {
        if (moved > POINTER_SLOP_PX) cancelPointerDrag();
        return;
      }
      const threshold = state.pointerType === 'mouse' && !state.handle ? POINTER_MOUSE_SLOP_PX : 3;
      if (moved <= threshold) return;
      state.x = x;
      state.y = y;
      activatePointerDrag(state);
      if (event.cancelable) event.preventDefault();
      return;
    }
    if (event.cancelable) event.preventDefault();
    state.x = x;
    state.y = y;
    if (state.ghost) positionGhost(state.ghost, x, y);
    setPointerDropTarget(state, x, y);
  };

  const onPointerEnd = (event: PointerEvent): void => {
    const state = pointerDrag;
    if (!state || (event.pointerId !== undefined && event.pointerId !== state.pointerId)) return;
    const wasActive = state.active;
    const x = event.clientX ?? state.x;
    const y = event.clientY ?? state.y;
    pointerDrag = null;
    clearPointerDragVisuals(state);
    if (!wasActive) return;
    pointerSuppressClickUntil = Date.now() + 800;
    suppressClick = true;
    if (event.type === 'pointercancel') return;
    const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    applyDropPlan(state.source, computeDropPlan(state.source, hit, y));
  };

  /** 拖动中按 Esc 取消，不改动行程顺序。 */
  const onDragKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && pointerDrag?.active) {
      event.preventDefault();
      cancelPointerDrag();
      pointerSuppressClickUntil = Date.now() + 400;
    }
  };

  /** 把手键盘排序：聚焦把手后按 ↑/↓ 与相邻地点交换，不依赖拖拽（无可见按钮）。 */
  const onKeyboardReorder = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const handle = target.closest(`[${DRAG_HANDLE_ATTRIBUTE}]`);
    if (!handle) return;
    const card = handle.closest('article.daycard[data-d]');
    const dayNo = Number(handle.getAttribute('data-day-no'));
    const placeKey = handle.getAttribute('data-place-key') ?? '';
    const keys = realSpotKeys(card);
    const fromIndex = keys.indexOf(placeKey);
    if (!Number.isInteger(dayNo) || dayNo < 1 || fromIndex < 0) return;
    const toIndex = fromIndex + (event.key === 'ArrowUp' ? -1 : 1);
    if (toIndex < 0 || toIndex >= keys.length) return;
    event.preventDefault();
    event.stopPropagation();
    const targetKey = keys[toIndex]!;
    if (options.onReorderPlaces) options.onReorderPlaces(dayNo, placeKey, targetKey);
    else options.onReorder(dayNo, fromIndex, toIndex);
    // 顺序更新后 DOM 会重建，焦点留在同一地点的把手上，方便连续调整。
    const focusHandle = (): void => {
      const next = root.querySelector<HTMLElement>(
        `[${DRAG_HANDLE_ATTRIBUTE}][data-day-no="${dayNo}"][data-place-key="${placeKey}"]`,
      );
      next?.focus();
    };
    globalThis.setTimeout(focusHandle, 0);
    globalThis.requestAnimationFrame?.(focusHandle);
  };

  /** 触屏拖拽期间阻止页面滚动（仅激活后；普通滑动不受影响）。 */
  const onTouchMove = (event: TouchEvent): void => {
    if (pointerDrag?.active && event.cancelable) event.preventDefault();
  };

  /** 长按弹出的浏览器菜单在拖拽期间屏蔽。 */
  const onContextMenu = (event: Event): void => {
    if (pointerDrag?.active) event.preventDefault();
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
  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('pointermove', onPointerMove);
  root.addEventListener('pointerup', onPointerEnd);
  root.addEventListener('pointercancel', onPointerEnd);
  root.addEventListener('touchmove', onTouchMove, { passive: false });
  root.addEventListener('contextmenu', onContextMenu);
  root.addEventListener('keydown', onKeyboardReorder);
  document.addEventListener('keydown', onDragKeyDown);

  // 首次装饰 + 渲染器重画后自动重装（筛选 / 编辑都会整体替换 `#daylist`）。
  decorate();
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => decorateSafely());
    observer.observe(root, { childList: true, subtree: true });
  }

  return () => {
    disposed = true;
    cancelPointerDrag();
    removeEditTrigger();
    root.removeEventListener('click', onClick);
    root.removeEventListener('mousedown', onMouseDown);
    root.removeEventListener('dragstart', onDragStart);
    root.removeEventListener('dragover', onDragOver);
    root.removeEventListener('drop', onDrop);
    root.removeEventListener('dragend', onDragEnd);
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('pointermove', onPointerMove);
    root.removeEventListener('pointerup', onPointerEnd);
    root.removeEventListener('pointercancel', onPointerEnd);
    root.removeEventListener('touchmove', onTouchMove);
    root.removeEventListener('contextmenu', onContextMenu);
    root.removeEventListener('keydown', onKeyboardReorder);
    document.removeEventListener('keydown', onDragKeyDown);
    document.body.classList.remove('ti-edit-drag-active');
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    closeNoteEditor();
    closeSlotEditor();
    if (activeInput) {
      activeInput.remove();
      activeInput = null;
    }
    // 注入节点与临时属性全部撤掉（不留下"能拖但拖不动"的死属性）。
    for (const node of root.querySelectorAll(`[${INJECTED_ATTRIBUTE}], [${DRAG_HANDLE_ATTRIBUTE}], .ti-edit-drop-line`)) {
      node.remove();
    }
    for (const spot of root.querySelectorAll('.spot[data-key]')) {
      spot.removeAttribute('draggable');
      spot.removeAttribute(DRAGGABLE_ATTRIBUTE);
      spot.classList.remove(DRAGGING_CLASS, 'ti-edit-drop-target', 'ti-edit-pressing');
    }
    // 编辑图标已撤掉；操作容器若还留着定位图标就保留，否则回收并去掉编辑态留白。
    for (const card of root.querySelectorAll(`.${ROW_EDITING_CLASS}`)) {
      card.classList.remove(ROW_EDITING_CLASS);
    }
    for (const card of root.querySelectorAll(`.${ROW_CARD_CLASS}`)) trimRowActions(card);
    for (const bar of root.querySelectorAll(`.${ROW_ACTIONS_CLASS}`)) {
      if (bar.childElementCount === 0) bar.remove();
    }
  };
}

export default attachInlineEdit;
