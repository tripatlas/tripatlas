/**
 * 「记一笔」叠加层（**不重画行程内容，只叠 DOM**）。
 * ---------------------------------------------------------------
 * 【为什么是叠加层而不是 React 重画】
 * 同源渲染红线：行程内容只能由 `@tripatlas/core/renderer` 产出。
 * Web 端不能在 React 里再画一套时间线，只能像 `inlineEdit` 那样往已挂载的真实 DOM 上
 * **找按钮、小计**，面板本体用 `createPortal` 塞到节点下方的容器里。
 *
 * 【为什么需要 MutationObserver】
 * 渲染器重渲染（筛选 / 切换 chip）会把 `#daylist` 的 innerHTML 整体换掉，
 * 注入的按钮 / 小计随之消失。因此观察 `host`，重新装饰；装饰过程「先断开 → 改 DOM → 重连」，
 * 避免观察器被自己的改动再次触发形成死循环。
 *
 * 【与就地编辑不冲突】
 * 注入的节点统一带 `data-ti-edit="rec"`（`inlineEdit` 的点击分派会跳过）
 * 与 `data-ta-overlay`（渲染器运行时的点击分派会跳过）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import TextField from '@mui/material/TextField';
import { billMoney, money } from '../lib/format.js';
import { ADD_PLACE_TESTID } from '../lib/inlineEdit.js';
import { trimRowActions } from '../lib/rowActions.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { useCustomModal } from '../hooks/useCustomModal.js';
import { useBackOverlay } from './BackOverlays.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';
import type { LiveNode, LiveSlot } from '@tripatlas/core/live';
import {
  EXPENSE_CATEGORIES,
  type LiveRecordInput,
  type LiveRecordResult,
  type Spend,
} from '../hooks/useLiveRecord.js';
import type { Expense, ExpenseCategory, TripData } from '@tripatlas/core/types';

/** 注入节点标记属性（inlineEdit / 运行时据此跳过，cleanup 时整体扫掉）。 */
const INJECTED_ATTRIBUTE = 'data-ti-edit';

/** 「记一笔」按钮 `data-testid`。 */
export const RECORD_BUTTON_TESTID = 'record-button';

/** 当天视角的「记一笔」按钮（没有具体节点）。 */
export const RECORD_DAY_BUTTON_TESTID = 'record-day-button';

/** 节点小计 `data-testid`。 */
export const RECORD_SPEND_TESTID = 'record-spend';

/** 记账面板 `data-testid`。 */
export const RECORD_PANEL_TESTID = 'record-panel';

/** 当天小计 `data-testid`。 */
export const RECORD_DAY_SPEND_TESTID = 'record-day-sum';

/** 叠加层属性。 */
export interface RecordOverlayProps {
  /** 渲染宿主的元素（`TripSurface` 的根，`innerHTML` 被替换但元素常在）。 */
  host: HTMLElement | null;
  /** 行程数据（节点归属已由共享投影算好，这里只读类型）。 */
  trip: TripData;
  /** 节点序列。 */
  nodes: LiveNode[];
  /** 是否授权「记一笔」（expense:create）；无权限时不注入按钮，只显示小计。 */
  canRecord: boolean;
  /** 当前节点 key（高亮「当前在哪一步」）。 */
  currentKey?: string | null;
  /** 节点小计（按备注前缀归集，分）。 */
  spendOfNode: (key: string) => Spend;
  /** 当天小计（按 occurred_on 归集，分）。 */
  spendOfDay: (dayNo: number) => Spend;
  /** 某天某时段小计（时段内各节点之和，分）。 */
  spendOfGroup: (dayNo: number, slot: LiveSlot | undefined) => Spend;
  /** 某节点下已记账单（有效归属口径；用于面板内查看 / 纠错）。 */
  billsOfNode?: (key: string) => Expense[];
  /** 某天已记账单（按 occurred_on；当天视角面板用）。 */
  billsOfDay?: (dayNo: number) => Expense[];
  /** 修改已有账单的类别 / 关联预算项。 */
  onUpdateBill?: (
    expenseId: string,
    patch: { category?: ExpenseCategory; budget_item_id?: string | null },
  ) => Promise<LiveRecordResult>;
  /** 删除已有账单。 */
  onDeleteBill?: (expenseId: string) => Promise<LiveRecordResult>;
  /** 当前展开面板的节点 key（空 = 全部收起；`day:<n>` = 当天视角）。 */
  openKey: string;
  /** 开 / 收起某节点（`''` = 收起全部）。 */
  onOpenChange: (key: string) => void;
  /** 提交一笔。 */
  onRecord: (node: LiveNode, input: LiveRecordInput) => Promise<LiveRecordResult>;
  /** 提交当天视角的一笔（不绑定具体节点）。 */
  onRecordDay?: (dayNo: number, input: LiveRecordInput) => Promise<LiveRecordResult>;
  /** 本地 UI 态：出行方式 / 跳过 / 其他说明。 */
  modes?: Record<string, string>;
  skipped?: Record<string, boolean>;
  others?: Record<string, string>;
  /** 选择出行方式。 */
  onMode?: (key: string, mode: string) => void;
  /** 切换景点跳过态（仅真实景点节点）。 */
  onToggleSkip?: (key: string) => void;
  /** 写「其他」说明。 */
  onOther?: (key: string, text: string) => void;
}

/** 表单初始值。 */
const EMPTY_FORM: LiveRecordInput = {
  category: '其他',
  amount: '',
  qty: '1',
  unitPrice: '',
  note: '',
  budgetItemId: '',
};

/**
 * 按「当天 + 类别 + 节点」推荐预算项：
 * 只在有具体行程节点时推荐 —— 优先绑定到当前节点的预算项（`node_key === nodeKey`），
 * 其次当天同类别里未绑定节点的预算项；没有就不关联。
 * 当天视角（无节点）默认不自动关联预算项，避免把随手账挂在早餐等某个节点预算上。
 */
function suggestBudgetItemId(
  trip: TripData,
  dayNo: number,
  category: string | undefined,
  nodeKey?: string,
): string {
  if (!category || !Number.isInteger(dayNo) || !nodeKey) return '';
  const items = (trip.budget_items ?? []).filter(
    (item) => item.day_no === dayNo && item.category === category && typeof item.id === 'string' && item.id !== '',
  );
  const bound = items.find((item) => item.node_key === nodeKey);
  if (bound?.id) return bound.id;
  // 有节点视角时不要退回到「绑定在别的节点」的预算项（否则免费景点会挂到另一景点的门票预算上）。
  const unbound = items.find((item) => !item.node_key);
  return unbound?.id ?? '';
}

/** 节点短名（预算项选项里标注对应行程节点）。 */
function nodeShortLabel(nodes: readonly LiveNode[], key: string | undefined): string {
  if (!key) return '';
  const hit = nodes.find((node) => node.key === key);
  if (!hit) return key;
  if (hit.kind === 'spot') return hit.text;
  if (hit.kind === 'segment') return `${hit.label} ${hit.text.split(' · ')[0] ?? ''}`.trim();
  return hit.label;
}

/** 只有真实景点节点可「跳过景点」，车站 / 酒店 / 餐饮 / 片区不显示此操作。 */
function isSkippableSpot(node: LiveNode | null | undefined): node is LiveNode {
  return Boolean(node && node.kind === 'spot' && node.place_type === 'spot');
}

/** 预算区间文本（元）。 */
function budgetRangeLabel(low: number, high: number): string {
  const yuan = (value: number): string => `¥${value.toLocaleString('zh-CN')}`;
  return low === high ? yuan(low) : `${yuan(low)}–${yuan(high)}`;
}

/**
 * 「记一笔」叠加层。
 *
 * @param props 见 {@link RecordOverlayProps}
 */
export function RecordOverlay({
  host,
  trip,
  nodes,
  canRecord,
  currentKey = null,
  spendOfNode,
  spendOfDay,
  spendOfGroup,
  billsOfNode,
  billsOfDay,
  onUpdateBill,
  onDeleteBill,
  openKey,
  onOpenChange,
  onRecord,
  onRecordDay,
  modes = {},
  skipped = {},
  others = {},
  onMode,
  onToggleSkip,
  onOther,
}: RecordOverlayProps): JSX.Element | null {
  const narrow = useIsNarrowViewport();
  /** 面板挂载点（每次重建 / 换节点后重新解析；React Portal 渲染进去）。 */
  const [panelHost, setPanelHost] = useState<HTMLElement | null>(null);
  /** 表单状态（按节点 key 切换时重置）。 */
  const [form, setForm] = useState<LiveRecordInput>(EMPTY_FORM);
  /** 当前表单对应的 openKey：切换节点时在渲染期同步重置，避免先画出上一个节点的内容再跳变。 */
  const [formForKey, setFormForKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<(LiveRecordResult & { retry?: boolean }) | null>(null);
  const [viewing, setViewing] = useState<Expense | null>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const returnRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const session = useRef(0);
  useEffect(() => {
    session.current += 1;
  }, [openKey]);
  useEffect(() => {
    if (viewing) returnRef.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      amountRef.current?.focus();
    }
  }, [viewing]);
  const back = (): void => {
    if (busy) return;
    if (!viewing) return onOpenChange('');
    setViewing(null);
    restoreFocus.current = true;
  };
  const [dayPanelHost, setDayPanelHost] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  /**
   * 当天视角的展开态：`openKey` 以 `day:` 开头（如 `day:3`），否则是节点 key。
   * 合成一个 key 是为了筛选重画后只用一个「当前展开项」状态（组件内部不另存一套）。
   */
  const dayOpen = openKey.startsWith('day:') ? Number(openKey.slice('day:'.length)) : null;

  /** 最新回调 / 数据：装饰器只挂一次，回调与状态从 ref 取，避免频繁重挂。 */
  const latest = useRef({
    canRecord,
    spendOfNode,
    spendOfDay,
    spendOfGroup,
    onOpenChange,
    nodes,
    openKey,
    currentKey,
    skipped,
    narrow,
  });
  latest.current = {
    canRecord,
    spendOfNode,
    spendOfDay,
    spendOfGroup,
    onOpenChange,
    nodes,
    openKey,
    currentKey,
    skipped,
    narrow,
  };

  // 切换节点（或重新打开）时清空表单，预填分类并按「当天 + 分类」推荐预算项。
  const openNode = openKey === '' || openKey.startsWith('day:') ? null : nodes.find((node) => node.key === openKey) ?? null;
  // 在渲染期同步调整（React 官方「props 变化时调整 state」模式）：同一帧提交的就已经是新节点的默认值，
  // 不会出现“先用上一个节点的分类/金额画一帧，再由 effect 重置”的内容闪烁。
  // 只在 openKey 变化时重置；trip 数据局部更新不应覆盖用户正在填的表单。
  if (formForKey !== openKey) {
    const category = openNode?.category ?? '其他';
    const dayNo = openNode ? openNode.day_no : dayOpen ?? 0;
    setFormForKey(openKey);
    setViewing(null);
    setForm({
      ...EMPTY_FORM,
      category,
      budgetItemId: suggestBudgetItemId(trip, dayNo, category, openNode?.key),
    });
    setMessage(null);
  }

  /** 装饰一次 DOM（幂等，只写变化的文本与属性，避免观察器自触发）。 */
  const decorate = useCallback((): void => {
    if (!host) return;
    const api = latest.current;

    /* 1) 节点行：小计 + 「记一笔」按钮 + 当前 / 跳过标记 */
    const nodeByKey = new Map(api.nodes.map((node) => [node.key, node]));
    for (const el of host.querySelectorAll<HTMLElement>('[data-live-node]')) {
      const key = el.getAttribute('data-live-node') ?? '';
      if (key === '') continue;
      const row = el.querySelector<HTMLElement>('.noderow') ?? el;
      // 历史约定：节点级「记一笔」统一放在节点行（noderow）最右侧，作为独立一列紧跟正文/卡片右侧。
      // 卡片内的编辑 / 定位按钮走共享操作槽（卡片内），两者分列两栏：既不叠压，
      // 也不会出现「有的在卡片里、有的在卡片外」的错位。
      const skippable = isSkippableSpot(nodeByKey.get(key));
      const skipped = skippable && api.skipped[key] === true;
      el.classList.toggle('ta-rec__node--current', key === api.currentKey);
      el.classList.toggle('ta-rec__node--skipped', skipped);
      const spend = api.spendOfNode(key);

      const skippedBadge =
        el.querySelector<HTMLElement>('[data-testid="record-skipped"]') ??
        (() => {
          const badge = document.createElement('span');
          badge.className = 'ta-rec__skipped';
          badge.setAttribute('data-testid', 'record-skipped');
          badge.setAttribute('data-ta-overlay', 'act');
          badge.setAttribute(INJECTED_ATTRIBUTE, 'rec');
          badge.textContent = '已跳过';
          return badge;
        })();
      if (skipped) {
        if (!skippedBadge.parentElement) el.appendChild(skippedBadge);
      } else if (skippedBadge.parentElement) {
        skippedBadge.remove();
      }

      let spendEl = el.querySelector<HTMLElement>(`[data-testid="${RECORD_SPEND_TESTID}"]`);
      if (spend.count > 0) {
        if (!spendEl) {
          spendEl = document.createElement('span');
          spendEl.className = 'ta-rec__spend';
          spendEl.setAttribute('data-testid', RECORD_SPEND_TESTID);
          spendEl.setAttribute('data-ta-overlay', 'slotspend');
          spendEl.setAttribute(INJECTED_ATTRIBUTE, 'rec');
          el.appendChild(spendEl);
        }
        const text = `${spend.count} 笔 · ${money(spend.cents)}`;
        if (spendEl.textContent !== text) spendEl.textContent = text;
      } else if (spendEl) {
        spendEl.remove();
      }

      if (api.canRecord) {
        const slot = row;
        let button = el.querySelector<HTMLButtonElement>(`[data-testid="${RECORD_BUTTON_TESTID}"]`);
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.className = 'ta-rec__act ta-rec__node-act';
          button.setAttribute('data-testid', RECORD_BUTTON_TESTID);
          button.setAttribute('data-live-record', key);
          button.setAttribute('data-ta-overlay', 'act');
          button.setAttribute(INJECTED_ATTRIBUTE, 'rec');
          // 直接在按钮上捕获冒泡：渲染器的「节点选中」点击处理挂在更外层，
          // 这里只负责打开记账面板，不改变定位。
          button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const next = key === latest.current.openKey ? '' : key;
            latest.current.onOpenChange(next);
          });
        }
        if (button.parentElement !== slot) slot.appendChild(button);
        const isOpen = key === latest.current.openKey;
        const label = isOpen ? '收起' : '记一笔';
        if (button.textContent !== label) button.textContent = label;
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        if (button.getAttribute('title') !== label) button.setAttribute('title', label);
        const expanded = isOpen ? 'true' : 'false';
        if (button.getAttribute('aria-expanded') !== expanded) button.setAttribute('aria-expanded', expanded);
        button.classList.toggle('on', isOpen);
      } else {
        const stale = el.querySelector<HTMLButtonElement>(`[data-testid="${RECORD_BUTTON_TESTID}"]`);
        if (stale) stale.remove();
      }
    }

    /* 2) 时段小计（组头右侧） */
    for (const group of host.querySelectorAll<HTMLElement>('.livegrp[data-live-group]')) {
      const slotName = group.getAttribute('data-live-group') ?? '';
      const card = group.closest<HTMLElement>('article.daycard[data-d]');
      const dayNo = Number(card?.getAttribute('data-d'));
      const sum = group.querySelector<HTMLElement>('[data-live-group-sum]');
      if (!sum || !Number.isInteger(dayNo)) continue;
      const slot = slotName === 'other' ? undefined : (slotName as LiveSlot);
      const spend = api.spendOfGroup(dayNo, slot);
      const text = spend.count > 0 ? `${spend.count} 笔 · ${money(spend.cents)}` : '';
      if (sum.textContent !== text) sum.textContent = text;
      sum.setAttribute('data-ta-overlay', 'slotspend');
    }

    /* 3) 当天小计 + 当天视角的「记一笔」 */
    for (const card of host.querySelectorAll<HTMLElement>('article.daycard[data-d]')) {
      const dayNo = Number(card.getAttribute('data-d'));
      if (!Number.isInteger(dayNo)) continue;
      const foot = card.querySelector<HTMLElement>('.dayfoot') ?? card;
      const sum = card.querySelector<HTMLElement>('[data-live-day-sum]');
      const spend = api.spendOfDay(dayNo);
      if (sum) {
        const text = `当天共 ${spend.count} 笔 · ${money(spend.cents)}`;
        if (sum.textContent !== text) sum.textContent = text;
        sum.setAttribute('data-ta-overlay', 'dayspend');
      }
      if (!api.canRecord) {
        foot.querySelector(`[data-testid="${RECORD_DAY_BUTTON_TESTID}"]`)?.remove();
        continue;
      }
      let dayButton = foot.querySelector<HTMLButtonElement>(`[data-testid="${RECORD_DAY_BUTTON_TESTID}"]`);
      if (!dayButton) {
        dayButton = document.createElement('button');
        dayButton.type = 'button';
        dayButton.className = 'ta-rec__act';
        dayButton.setAttribute('data-testid', RECORD_DAY_BUTTON_TESTID);
        dayButton.setAttribute('data-day-record', String(dayNo));
        dayButton.setAttribute('data-ta-overlay', 'act');
        dayButton.setAttribute(INJECTED_ATTRIBUTE, 'rec');
        dayButton.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const tag = `day:${dayNo}`;
          latest.current.onOpenChange(latest.current.openKey === tag ? '' : tag);
        });
        // 「记一笔（当天）」固定在「添加地点」之前，避免两个叠加层注入顺序不同导致按钮左右互换。
        const addPlaceButton = foot.querySelector(`[data-testid="${ADD_PLACE_TESTID}"]`);
        if (addPlaceButton) foot.insertBefore(dayButton, addPlaceButton);
        else foot.appendChild(dayButton);
      }
      const dayOpen = latest.current.openKey === `day:${dayNo}`;
      const dayLabel = dayOpen ? '收起当天' : '记一笔（当天）';
      if (dayButton.textContent !== '＋ 当天') dayButton.textContent = '＋ 当天';
      if (dayButton.getAttribute('aria-label') !== dayLabel) dayButton.setAttribute('aria-label', dayLabel);
      if (dayButton.getAttribute('title') !== dayLabel) dayButton.setAttribute('title', dayLabel);
      if (dayButton.getAttribute('aria-expanded') !== (dayOpen ? 'true' : 'false')) {
        dayButton.setAttribute('aria-expanded', dayOpen ? 'true' : 'false');
      }
      dayButton.classList.toggle('on', dayOpen);
    }

    /* 4) 节点面板挂载点：跟着已展开（且还在当前 DOM 里的）节点走 */
    // 窄屏面板不注入宿主 DOM，直接 Portal 到 body 做底部抽屉，避免被宿主容器裁剪/随重画丢失。
    if (api.narrow) {
      setPanelHost((prev) => (prev === null ? prev : null));
      setDayPanelHost((prev) => (prev === null ? prev : null));
      return;
    }
    const openKey = api.openKey;
    const dayOpen = openKey.startsWith('day:') ? Number(openKey.slice('day:'.length)) : null;
    const nodeHost = openKey === '' || openKey.startsWith('day:')
      ? null
      : host.querySelector<HTMLElement>(`[data-live-node="${cssEscape(openKey)}"]`);
    let nextPanel: HTMLElement | null = null;
    if (nodeHost) {
      nextPanel = nodeHost.querySelector<HTMLElement>(`[data-testid="${RECORD_PANEL_TESTID}"]`);
      if (!nextPanel) {
        nextPanel = document.createElement('div');
        nextPanel.className = 'ta-rec__panel';
        nextPanel.setAttribute('data-testid', RECORD_PANEL_TESTID);
        nextPanel.setAttribute('data-ta-overlay', 'panel');
        nextPanel.setAttribute(INJECTED_ATTRIBUTE, 'rec');
        nodeHost.appendChild(nextPanel);
      }
    }
    // 收起或切换节点时清掉旧挂载点，避免留下空面板占位或撑开布局。
    for (const old of host.querySelectorAll<HTMLElement>(`[data-testid="${RECORD_PANEL_TESTID}"]`)) {
      if (old !== nextPanel) old.remove();
    }
    setPanelHost((prev) => (prev === nextPanel ? prev : nextPanel));

    /* 5) 当天视角面板挂载点：跟随当天卡片（渲染器重画 #daylist 后要靠这里重挂） */
    let nextDayPanel: HTMLElement | null = null;
    if (dayOpen !== null && Number.isInteger(dayOpen)) {
      const card = host.querySelector<HTMLElement>(`article.daycard[data-d="${dayOpen}"]`);
      if (card) {
        nextDayPanel = card.querySelector<HTMLElement>('[data-testid="record-day-panel"]');
        if (!nextDayPanel) {
          nextDayPanel = document.createElement('div');
          nextDayPanel.className = 'ta-rec__panel';
          nextDayPanel.setAttribute('data-testid', 'record-day-panel');
          nextDayPanel.setAttribute('data-ta-overlay', 'panel');
          nextDayPanel.setAttribute(INJECTED_ATTRIBUTE, 'rec');
          // 挂在整天卡片末尾（不是 `.dayfoot` 这个 flex 行内部），桌面端才能在当天小计下方原地展开。
          card.appendChild(nextDayPanel);
        }
      }
    }
    for (const old of host.querySelectorAll<HTMLElement>('[data-testid="record-day-panel"]')) {
      if (old !== nextDayPanel) old.remove();
    }
    setDayPanelHost((prev) => (prev === nextDayPanel ? prev : nextDayPanel));
  }, [host]);

  useEffect(() => {
    if (!host) return undefined;
    let disposed = false;
    let observer: MutationObserver | null = null;

    const run = (): void => {
      if (disposed) return;
      if (observer) observer.disconnect();
      decorate();
      if (observer) observer.observe(host, { childList: true, subtree: true });
    };

    run();
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => run());
      observer.observe(host, { childList: true, subtree: true });
    }

    return () => {
      disposed = true;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      // 宿主 DOM 里的注入节点全部撤掉，不留「点不动的按钮」。
      for (const node of host.querySelectorAll(`[${INJECTED_ATTRIBUTE}="rec"]`)) node.remove();
      for (const bar of host.querySelectorAll<HTMLElement>('.ta-row-actions')) {
        if (bar.parentElement) trimRowActions(bar.parentElement);
      }
      setPanelHost(null);
      setDayPanelHost(null);
    };
  }, [host, decorate]);

  // 状态变化（花销更新 / 出行方式 / 跳过 / 当前节点）时，直接重跑一次装饰刷新 DOM。
  const decorateRef = useRef(decorate);
  decorateRef.current = decorate;
  useEffect(() => {
    decorateRef.current();
  }, [canRecord, spendOfNode, spendOfDay, spendOfGroup, currentKey, skipped, modes, others, nodes, openKey, narrow]);

  const submit = async (node: LiveNode | null, dayNo: number): Promise<void> => {
    const current = session.current;
    setBusy(true);
    setMessage(null);
    try {
      const result = node ? await onRecord(node, form) : await onRecordDay?.(dayNo, form);
      if (!result || current !== session.current) return;
      setMessage({ ...result, retry: !result.ok });
      if (result.ok) {
        // 保留本次选的分类与预算项，只清空金额 / 数量 / 备注，方便继续记同类下一笔。
        setForm((prev) => prev !== form ? prev : ({
          ...EMPTY_FORM,
          category: prev.category,
          budgetItemId: prev.budgetItemId ?? '',
        }));
      }
    } catch (cause) {
      if (current === session.current) {
        setMessage({ ok: false, retry: true, message: cause instanceof Error ? cause.message : '记账失败' });
      }
    } finally {
      setBusy(false);
    }
  };

  /** 面板内容（节点 / 当天共用一个表单）。 */
  const panelBody = (node: LiveNode | null, dayNo: number): JSX.Element => {
    const selectedMode = node ? modes[node.key] : undefined;
    const skipNode = isSkippableSpot(node) ? node : null;
    const isSkipped = skipNode ? skipped[skipNode.key] === true : false;
    const dayBudgetItems = (trip.budget_items ?? []).filter(
      (item) => item.day_no === dayNo && typeof item.id === 'string' && item.id !== '',
    );
    /** 当前分类下的预算项（切换分类后联动换到对应类别）。 */
    const categoryItems = dayBudgetItems.filter((item) => item.category === form.category);
    const bills = node ? (billsOfNode?.(node.key) ?? []) : (billsOfDay?.(dayNo) ?? []);
    const dayBills = viewing ? [bills.find((bill) => bill.id === viewing.id) ?? viewing] : bills;
    const saved = message?.saved;
    const notice = message?.ok ? (
      <FloatingNotice
        open
        tone="success"
        testId="record-message"
        onClose={() => setMessage(null)}
        action={saved && (
          <Button size="small" onClick={() => { setViewing(saved); setMessage(null); }}>
            查看这笔
          </Button>
        )}
      >
        {message.message}
      </FloatingNotice>
    ) : null;
    const changeBillCategory = async (bill: Expense, nextCategory: ExpenseCategory): Promise<void> => {
      if (!onUpdateBill) return;
      const bound = dayBudgetItems.find(
        (item) =>
          item.category === nextCategory &&
          typeof item.node_key === 'string' &&
          item.node_key !== '' &&
          item.node_key === bill.node_key,
      );
      setBusy(true);
      setMessage(null);
      try {
        const result = await onUpdateBill(bill.id, {
          category: nextCategory,
          budget_item_id: bound?.id ?? null,
        });
        setMessage(result);
      } finally {
        setBusy(false);
      }
    };
    const removeBill = async (bill: Expense): Promise<void> => {
      if (!onDeleteBill) return;
      setBusy(true);
      setMessage(null);
      try {
        const result = await onDeleteBill(bill.id);
        setMessage(result);
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="ta-rec__form">
        <div className="ta-rec__head">
          <span className="ta-rec__title" title={node ? node.text : `第 ${dayNo} 天`}>
            {node ? node.text : `第 ${dayNo} 天`}
          </span>
          <div className="ta-rec__head-actions">
            {skipNode && !viewing ? (
              <button
                type="button"
                className={isSkipped ? 'ta-rec__chip on' : 'ta-rec__chip'}
                data-testid="record-skip"
                onClick={() => onToggleSkip?.(skipNode.key)}
              >
                {isSkipped ? '取消跳过' : '跳过景点'}
              </button>
            ) : null}
            <button
              type="button"
              className="ta-rec__close"
              data-testid="record-close"
              ref={returnRef}
              disabled={busy}
              onClick={back}
            >
              {viewing ? (node ? '返回原地点' : '返回当天') : '收起'}
            </button>
          </div>
        </div>
        {!viewing && <>
        {node?.modes && node.modes.length > 0 ? (
          <div className="ta-rec__modes" data-testid="record-modes">
            <div className="ta-rec__chips">
              {node.modes.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={selectedMode === item ? 'ta-rec__chip on' : 'ta-rec__chip'}
                  data-testid={`record-mode-${item}`}
                  onClick={() => onMode?.(node.key, item)}
                >
                  {item}
                </button>
              ))}
            </div>
            {selectedMode === '其他' ? (
              <input
                className="ta-rec__input ta-rec__other"
                data-testid="record-other"
                placeholder="补充交通方式"
                value={others[node.key] ?? ''}
                onChange={(event) => onOther?.(node.key, event.target.value)}
              />
            ) : null}
          </div>
        ) : null}
        <div className="ta-rec__grid">
          <TextField
            select
            fullWidth
            size="small"
            label="分类"
            value={form.category}
            onChange={(event) => {
              const next = event.target.value as ExpenseCategory;
              setForm((prev) => ({
                ...prev,
                category: next,
                budgetItemId: suggestBudgetItemId(trip, dayNo, next, node?.key),
              }));
            }}
            SelectProps={{ inputProps: { 'data-testid': 'record-category' } }}
          >
            {EXPENSE_CATEGORIES.map((item) => (
              <MenuItem key={item} value={item}>
                {item}
              </MenuItem>
            ))}
          </TextField>
          <label className="ta-rec__field">
            <span className="ta-rec__label">金额（元）</span>
            <input
              className="ta-rec__input"
              data-testid="record-amount"
              ref={amountRef}
              inputMode="decimal"
              placeholder="0.00"
              value={form.amount}
              onChange={(event) => setForm((prev) => ({ ...prev, amount: event.target.value }))}
            />
          </label>
        </div>
        {categoryItems.length > 0 ? (
          <TextField
            select
            fullWidth
            size="small"
            label="关联预算项"
            value={form.budgetItemId ?? ''}
            onChange={(event) => {
              const nextId = event.target.value;
              const nextItem = dayBudgetItems.find((item) => item.id === nextId);
              setForm((prev) => ({
                ...prev,
                budgetItemId: nextId,
                category: nextItem ? (nextItem.category as ExpenseCategory) : prev.category,
              }));
            }}
            SelectProps={{
              displayEmpty: true,
              renderValue: (selected) => {
                if (selected === '') return '不关联';
                const item = categoryItems.find((candidate) => candidate.id === selected);
                return item
                  ? `${item.item} · ${budgetRangeLabel(item.low, item.high)}${
                      item.node_key ? ` · ${nodeShortLabel(nodes, item.node_key)}` : ''
                    }`
                  : '';
              },
              inputProps: { 'data-testid': 'record-budget-item' },
            }}
            // 「不关联」时值为空串，但界面显示「不关联」；不固定收起标签，标签会盖在显示值上。
            InputLabelProps={{ shrink: true }}
            sx={{ mb: 1 }}
          >
            <MenuItem value="">不关联</MenuItem>
            {categoryItems.map((item) => (
              <MenuItem key={item.id} value={item.id}>
                {item.item} · {budgetRangeLabel(item.low, item.high)}
                {item.node_key ? ` · ${nodeShortLabel(nodes, item.node_key)}` : ''}
              </MenuItem>
            ))}
          </TextField>
        ) : null}
        <div className="ta-rec__extra">
          <input
            className="ta-rec__input"
            data-testid="record-qty"
            aria-label="数量"
            inputMode="numeric"
            placeholder="数量"
            value={form.qty}
            onChange={(event) => setForm((prev) => ({ ...prev, qty: event.target.value }))}
          />
          <input
            className="ta-rec__input"
            data-testid="record-unit-price"
            aria-label="单价（可选）"
            inputMode="decimal"
            placeholder="单价"
            value={form.unitPrice}
            onChange={(event) => setForm((prev) => ({ ...prev, unitPrice: event.target.value }))}
          />
          <input
            className="ta-rec__input ta-rec__note"
            data-testid="record-note"
            aria-label="备注（可选）"
            placeholder="备注（可选）"
            value={form.note}
            onChange={(event) => setForm((prev) => ({ ...prev, note: event.target.value }))}
          />
        </div>
        <div className="ta-rec__actions">
          <span className="ta-rec__hint">付款人：自己 · 参与者：全体</span>
          <Button
            size="small"
            variant="contained"
            data-testid="record-submit"
            disabled={busy || (!node && !onRecordDay)}
            onClick={() => void submit(node, dayNo)}
          >
            {busy ? '记录中…' : message?.retry ? '重试' : '记一笔'}
          </Button>
        </div>
        {notice && (narrow ? (
          <div style={{ position: 'fixed', top: 'calc(12px + env(safe-area-inset-top))', insetInline: 8 }}>
            {notice}
          </div>
        ) : <FloatingNotices>{notice}</FloatingNotices>)}
        {message && !message.ok ? (
          <p
            role="alert"
            className="ta-small"
            data-testid="record-message"
            style={{ margin: 0, color: 'var(--warn-ink)' }}
          >
            {message.message}
          </p>
        ) : null}
        </>}
        {dayBills.length > 0 ? (
          <div className="ta-rec__bills" data-testid="record-bills">
            <span className="ta-rec__label">
              {viewing ? '刚记的账单' : `${node ? '该节点已记' : '当天已记'} ${dayBills.length} 笔`}
            </span>
            <ul className="ta-rec__billlist">
              {dayBills.map((bill) => (
                <li
                  key={bill.id}
                  className="ta-rec__bill"
                  data-testid="record-bill"
                  data-expense-id={bill.id}
                >
                  <Select
                    size="small"
                    variant="standard"
                    className="ta-rec__billcat"
                    value={bill.category}
                    disabled={busy || !!viewing || !onUpdateBill}
                    onChange={(event) =>
                      void changeBillCategory(bill, event.target.value as ExpenseCategory)
                    }
                    inputProps={{
                      'data-testid': 'record-bill-category',
                      'aria-label': '账单分类',
                    }}
                    disableUnderline
                    sx={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: 'var(--accent)',
                      '& .MuiSelect-select': { py: 0, pl: 0.5, pr: 2.5 },
                      '& .MuiSvgIcon-root': { right: 0, width: 16, height: 16 },
                    }}
                  >
                    {EXPENSE_CATEGORIES.map((item) => (
                      <MenuItem key={item} value={item} sx={{ fontSize: 12 }}>
                        {item}
                      </MenuItem>
                    ))}
                  </Select>
                  <span className="ta-rec__billnote" style={viewing ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>
                    {bill.note?.trim() || '未填写备注'}
                  </span>
                  <span className="ta-rec__billamt">
                    {billMoney(bill.amount_cny ?? bill.amount)}
                  </span>
                  {viewing ? null : <button
                    type="button"
                    className="ta-rec__billdel"
                    data-testid="record-bill-delete"
                    title="删除这笔账单"
                    aria-label="删除这笔账单"
                    disabled={busy || !onDeleteBill}
                    onClick={() => void removeBill(bill)}
                  >
                    删
                  </button>}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    );
  };

  /* 当天视角的面板（窄屏 Portal 到 body 做底部抽屉；桌面挂在当天小计下方） */
  const panelOpen = narrow
    ? Boolean(openNode || dayOpen !== null)
    : Boolean((panelHost && openNode) || (dayPanelHost && dayOpen !== null));
  // 窄屏面板是 fixed 底部抽屉：不再滚页面（会被 fixed 面板挡住且打断浏览），并锁住底层滚动。
  useEffect(() => {
    if (narrow) return;
    panelHost?.scrollIntoView?.({ block: 'nearest' });
  }, [panelHost, narrow]);
  useEffect(() => {
    if (narrow) return;
    dayPanelHost?.scrollIntoView?.({ block: 'nearest' });
  }, [dayPanelHost, narrow]);
  useEffect(() => {
    if (!panelOpen || !narrow || !host) return undefined;
    const body = document.body;
    const root = document.documentElement;
    const prevBody = body.style.overflow;
    const prevRoot = root.style.overflow;
    const prevHost = host.style.overflow;
    body.style.overflow = 'hidden';
    root.style.overflow = 'hidden';
    host.style.overflow = 'hidden';
    return () => {
      body.style.overflow = prevBody;
      root.style.overflow = prevRoot;
      host.style.overflow = prevHost;
    };
  }, [panelOpen, narrow, host]);

  useCustomModal(panelOpen && narrow, panelRef, back, {
    id: openNode ? `record-overlay-${openNode.key}` : dayOpen !== null ? `record-overlay-day-${dayOpen}` : 'record-overlay',
  });
  useBackOverlay(panelOpen && !narrow, back, 'record-overlay-inline');

  if (!host) return null;

  const hasPortal = typeof document !== 'undefined';
  return (
    <>
      {panelOpen && hasPortal
        ? createPortal(
            <div
              className="ta-rec__backdrop"
              data-testid="record-backdrop"
              data-ta-overlay="backdrop"
              // 属于模态自身的一部分：useCustomModal 的兄弟 inert 处理会跳过它，点遮罩才能关闭抽屉。
              data-ta-modal-root="true"
              aria-hidden="true"
              onClick={back}
            />,
            document.body,
          )
        : null}
      {narrow && openNode && hasPortal
        ? createPortal(
            <div
              ref={panelRef}
              className="ta-rec__panel ta-rec__panel--sheet"
              data-testid={RECORD_PANEL_TESTID}
              data-ta-overlay="panel"
              data-ti-edit="rec"
              role="dialog"
              aria-modal="true"
              aria-label={`记一笔：${openNode.text}`}
              tabIndex={-1}
            >
              {panelBody(openNode, openNode.day_no)}
            </div>,
            document.body,
          )
        : null}
      {narrow && dayOpen !== null && hasPortal
        ? createPortal(
            <div
              ref={panelRef}
              className="ta-rec__panel ta-rec__panel--sheet"
              data-testid="record-day-panel"
              data-ta-overlay="panel"
              data-ti-edit="rec"
              role="dialog"
              aria-modal="true"
              aria-label={`记一笔：第 ${dayOpen} 天`}
              tabIndex={-1}
            >
              {panelBody(null, dayOpen)}
            </div>,
            document.body,
          )
        : null}
      {!narrow && panelHost && openNode
        ? createPortal(panelBody(openNode, openNode.day_no), panelHost)
        : null}
      {!narrow && dayPanelHost && dayOpen !== null
        ? createPortal(panelBody(null, dayOpen), dayPanelHost)
        : null}
    </>
  );
}

/**
 * 最小选择器转义（节点 key 里可能有 `/` 等字符）。
 *
 * @param value 原始值
 */
function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

export default RecordOverlay;
