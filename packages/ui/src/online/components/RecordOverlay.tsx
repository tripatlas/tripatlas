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

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Button from '@mui/material/Button';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import TextField from '@mui/material/TextField';
import { todayIso } from '@tripatlas/core/format';
import { resolveExpenseAttribution, type LiveNode, type LiveSlot } from '@tripatlas/core/live';
import { billMoney, money } from '../lib/format.js';
import { ADD_PLACE_TESTID } from '../lib/inlineEdit.js';
import { trimRowActions } from '../lib/rowActions.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { ExpenseSheet } from './ExpenseSheet.js';
import './expenseEntry.css';
import { BackDialog, useBackOverlay } from './BackOverlays.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';
import { RecordPaymentDetails, RecordPaymentSummary } from './RecordPaymentDetails.js';
import {
  EXPENSE_CATEGORIES,
  liveRecordAmountCents,
  type LiveRecordInput,
  type LiveRecordResult,
  type Spend,
} from '../hooks/useLiveRecord.js';
import type { Expense, ExpenseCategory, Member, TripData } from '@tripatlas/core/types';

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
  canReadOthersDetail: boolean;
  canEditBill: (bill: Expense) => boolean;
  canDeleteBill: (bill: Expense) => boolean;
  expenseMembers: readonly Member[];
  expenseSelfMemberId: string;
  expenseRecordBlockedReason: string | null;
  expensePayerId: string;
  setExpensePayerId: (id: string) => void;
  expenseParticipantIds: readonly string[];
  setExpenseParticipantIds: (ids: string[]) => void;
  /** 来自当前计划/账号的快记会话；同一会话内引用稳定。 */
  resetExpenseDraft: () => void;
  /** 当前节点 key（高亮「当前在哪一步」）。 */
  currentKey?: string | null;
  /** 节点小计（按备注前缀归集，分）。 */
  spendOfNode: (key: string) => Spend;
  /** 有日期按发生日、无日期按有效关联归集的小计（分）。 */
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
  /** 无日期时打开计划资料；无编辑权限时不传。 */
  onSetDate?: () => void;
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
  canReadOthersDetail,
  canEditBill,
  canDeleteBill,
  expenseMembers,
  expenseSelfMemberId,
  expenseRecordBlockedReason,
  expensePayerId,
  setExpensePayerId,
  expenseParticipantIds,
  setExpenseParticipantIds,
  resetExpenseDraft,
  currentKey = null,
  spendOfNode,
  spendOfDay,
  spendOfGroup,
  billsOfNode,
  billsOfDay,
  onUpdateBill,
  onDeleteBill,
  openKey: requestedKey,
  onOpenChange,
  onRecord,
  onRecordDay,
  onSetDate,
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
  // 只在新建草稿或保存成功时更新基准，停放后恢复仍需保护原输入。
  const [originalForm, setOriginalForm] = useState<LiveRecordInput>(EMPTY_FORM);
  const [formTarget, setFormTarget] = useState<{ key: string; id: string; parked?: boolean } | null>(null);
  const [draftSession, setDraftSession] = useState(() => resetExpenseDraft);
  const [invalidKey, setInvalidKey] = useState('');
  const [message, setMessage] = useState<LiveRecordResult | null>(null);
  const [pending, setPending] = useState<{ currentKey: string; retryable: boolean; message: string } | null>(null);
  const [confirmNewDraft, setConfirmNewDraft] = useState<string | null>(null);
  const confirmationId = useId();
  const currencyId = useId();
  const [viewing, setViewing] = useState<Expense | null>(null);
  const canReadBill = (bill: Pick<Expense, 'payer_id'>): boolean => canReadOthersDetail || (
    expenseSelfMemberId !== '' && expenseSelfMemberId === bill.payer_id
  );
  const [details, setDetails] = useState(false);
  const [recordDate, setRecordDate] = useState(todayIso);
  const amountRef = useRef<HTMLInputElement>(null);
  const revealAmount = useRef(false);
  useEffect(() => {
    if (!revealAmount.current) return;
    revealAmount.current = false;
    amountRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [message]);
  const returnRef = useRef<HTMLButtonElement>(null);
  const modifyRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<'amount' | 'modify' | null>(null);
  const [dayPanelHost, setDayPanelHost] = useState<HTMLElement | null>(null);

  // 删除日期后天号可能被复用。用行程数据识别原目标，不把渲染器的筛选当成删除。
  const dayKey = requestedKey.startsWith('day:');
  const requestedNode = dayKey ? null : nodes.find((node) => node.key === requestedKey) ?? null;
  const requestedDayNo = dayKey ? Number(requestedKey.slice('day:'.length)) : requestedNode?.day_no;
  const day = trip.days.find((item) => item.day_no === requestedDayNo);
  const targetId = day ? JSON.stringify([day.day_no, day.date, requestedNode?.kind, requestedNode?.ref]) : '';
  const switchedSession = draftSession !== resetExpenseDraft;
  const invalid = requestedKey !== '' && (
    switchedSession || !canRecord || requestedKey === invalidKey || !targetId || (dayKey && (!day?.date || !onRecordDay)) ||
    (formTarget?.key === requestedKey && !formTarget.parked && formTarget.id !== targetId)
  );
  const openKey = invalid ? '' : requestedKey;
  const openNode = openKey ? requestedNode : null;
  const dayOpen = openKey !== '' && dayKey ? day?.day_no ?? null : null;

  // 同步清理不可读的账单快照，不动用户仍可编辑的草稿。
  if (viewing && !canReadBill(viewing)) setViewing(null);
  if (message?.saved && !canReadBill(message.saved)) setMessage({ ...message, saved: undefined });
  if (invalid && invalidKey !== requestedKey) {
    setInvalidKey(requestedKey);
    if (!switchedSession && formTarget?.key === requestedKey) setFormTarget({ ...formTarget, parked: true });
    setViewing(null);
    setMessage(null);
    setConfirmNewDraft(null);
  } else if (!invalid && invalidKey) {
    setInvalidKey('');
  }
  // 仅在用户明确重开且能识别原目标时恢复草稿。无日期的当天不能仅凭天号恢复。
  const resume = formTarget?.parked && openKey === formTarget.key && targetId === formTarget.id &&
    (openNode || day?.date);
  if (switchedSession || (openKey ? !resume && (
    formTarget?.key !== openKey || formTarget.parked
  ) : formTarget && !formTarget.parked && !invalid)) {
    const category = openNode?.category ?? '其他';
    setDraftSession(() => resetExpenseDraft);
    setFormTarget(openKey ? { key: openKey, id: targetId } : null);
    setViewing(null);
    setPending(null);
    setConfirmNewDraft(null);
    setDetails(false);
    setRecordDate((openKey && day?.date) || todayIso());
    const defaults: LiveRecordInput = {
      ...EMPTY_FORM,
      category,
      budgetItemId: suggestBudgetItemId(trip, day?.day_no ?? 0, category, openNode?.key),
    };
    setForm(defaults);
    setOriginalForm(defaults);
    setMessage(null);
  } else if (resume) {
    setFormTarget({ key: openKey, id: targetId });
  }
  // 目标失效时保留原草稿对应的付款人、参与者和重试标识。
  const draftKey = formTarget?.key ?? '';
  const draftTargetId = formTarget?.id;
  useEffect(() => resetExpenseDraft(), [draftKey, draftTargetId, resetExpenseDraft]);
  useEffect(() => {
    if (invalid) onOpenChange('');
  }, [invalid, onOpenChange]);

  const panelContext = useMemo(() => ({}), [openKey, resetExpenseDraft, canRecord]);
  const draftContext = useMemo(() => ({}), [draftKey, draftTargetId, resetExpenseDraft]);
  const detailAccess = useMemo(() => ({ canReadOthersDetail, expenseSelfMemberId }), [canReadOthersDetail, expenseSelfMemberId]);
  const activeContext = useRef<{ panel: typeof panelContext; draft: typeof draftContext; access: typeof detailAccess } | null>(null);
  useLayoutEffect(() => {
    activeContext.current = { panel: panelContext, draft: draftContext, access: detailAccess };
    return () => { activeContext.current = null; };
  }, [panelContext, draftContext, detailAccess]);
  const [busyContext, setBusyContext] = useState<typeof panelContext | null>(null);
  const busy = openKey !== '' && (busyContext === panelContext || busyContext === draftContext);
  const submitLock = useRef<typeof panelContext | null>(null);
  const isLocked = (): boolean => submitLock.current === panelContext || submitLock.current === draftContext;
  const begin = (context = panelContext): boolean => {
    if (!openKey || !canRecord || busy || isLocked() || activeContext.current?.panel !== panelContext) return false;
    submitLock.current = context;
    setBusyContext(context);
    setMessage(null);
    return true;
  };
  const finish = (context = panelContext): void => {
    if (submitLock.current !== context) return;
    submitLock.current = null;
    setBusyContext((current) => current === context ? null : current);
  };

  const viewingBill = viewing && canReadBill(viewing) ? viewing : null;
  useEffect(() => {
    if (viewingBill) returnRef.current?.focus();
    else if (restoreFocus.current && !details) {
      const target = restoreFocus.current === 'modify' ? modifyRef : amountRef;
      restoreFocus.current = null;
      target.current?.focus();
    }
  }, [viewingBill, details]);
  const specialPricing = form.unitPrice.trim() !== '';
  const returnToQuick = (): void => {
    if (busy || specialPricing) return;
    restoreFocus.current = 'modify';
    setDetails(false);
  };
  const close = (): void => {
    if (busy || isLocked()) return;
    if (!narrow && openKey) {
      const trigger = openKey.startsWith('day:')
        ? `[data-day-record="${cssEscape(openKey.slice('day:'.length))}"]`
        : `[data-live-record="${cssEscape(openKey)}"]`;
      host?.querySelector<HTMLButtonElement>(trigger)?.focus();
    }
    onOpenChange('');
  };
  const back = (): void => {
    if (busy || isLocked()) return;
    if (viewingBill) {
      restoreFocus.current = 'amount';
      setViewing(null);
    } else if (details) {
      returnToQuick();
    } else {
      close();
    }
  };
  /** 最新回调 / 数据：装饰器只挂一次，回调与状态从 ref 取，避免频繁重挂。 */
  const latest = useRef({
    days: trip.days, onSetDate, onRecordDay,
    canRecord,
    spendOfNode,
    spendOfDay,
    spendOfGroup,
    onOpenChange,
    busy,
    nodes,
    openKey,
    currentKey,
    skipped,
    narrow,
    panelContext,
    draftContext,
  });
  latest.current = {
    days: trip.days, onSetDate, onRecordDay,
    canRecord,
    spendOfNode,
    spendOfDay,
    spendOfGroup,
    onOpenChange,
    busy,
    nodes,
    openKey,
    currentKey,
    skipped,
    narrow,
    panelContext,
    draftContext,
  };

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
            const { panelContext, draftContext, busy } = latest.current;
            if (busy || submitLock.current === panelContext || (latest.current.openKey && submitLock.current === draftContext)) return;
            const next = key === latest.current.openKey ? '' : key;
            latest.current.onOpenChange(next);
          });
        }
        if (button.parentElement !== slot) slot.appendChild(button);
        button.disabled = api.busy;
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

    /* 3) 无日期时只展示关联小计，不能把今天当作行程日期。 */
    const days = new Map(api.days.map((day) => [day.day_no, day]));
    for (const card of host.querySelectorAll<HTMLElement>('article.daycard[data-d]')) {
      const dayNo = Number(card.getAttribute('data-d'));
      if (!Number.isInteger(dayNo)) continue;
      const foot = card.querySelector<HTMLElement>('.dayfoot') ?? card;
      const sum = card.querySelector<HTMLElement>('[data-live-day-sum]');
      const spend = api.spendOfDay(dayNo);
      const day = days.get(dayNo);
      const date = day?.date ?? '';
      if (sum) {
        const text = `${date ? '当天共' : '已关联'} ${spend.count} 笔 · ${money(spend.cents)}`;
        if (sum.textContent !== text) sum.textContent = text;
        sum.setAttribute('data-ta-overlay', 'dayspend');
      }
      let dayButton = foot.querySelector<HTMLButtonElement>('[data-day-record], [data-set-date]');
      const enabled = day && (date ? api.canRecord && api.onRecordDay : api.onSetDate);
      if (dayButton && (!enabled || dayButton.dataset.recordDate !== date ||
        (dayButton.dataset.dayRecord ?? dayButton.dataset.setDate) !== String(dayNo))) {
        dayButton.remove();
        dayButton = null;
      }
      if (!enabled) continue;
      if (!dayButton) {
        dayButton = document.createElement('button');
        dayButton.type = 'button';
        dayButton.className = 'ta-rec__act';
        dayButton.dataset.recordDate = date;
        if (date) {
          dayButton.setAttribute('data-testid', RECORD_DAY_BUTTON_TESTID);
          dayButton.setAttribute('data-day-record', String(dayNo));
        } else {
          dayButton.setAttribute('data-set-date', String(dayNo));
          dayButton.textContent = '设置日期';
        }
        dayButton.setAttribute('data-ta-overlay', 'act');
        dayButton.setAttribute(INJECTED_ATTRIBUTE, 'rec');
        dayButton.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const { panelContext, draftContext, busy, days, onSetDate, canRecord, onRecordDay } = latest.current;
          const currentDay = days.find((item) => item.day_no === dayNo);
          if (!host.contains(event.currentTarget as Node) || !currentDay || (currentDay.date ?? '') !== date) return;
          if (busy || submitLock.current === panelContext || (latest.current.openKey && submitLock.current === draftContext)) return;
          if (!date) {
            onSetDate?.();
            return;
          }
          if (!canRecord || !onRecordDay) return;
          const tag = `day:${dayNo}`;
          latest.current.onOpenChange(latest.current.openKey === tag ? '' : tag);
        });
        // 「记一笔（当天）」固定在「添加地点」之前，避免两个叠加层注入顺序不同导致按钮左右互换。
        const addPlaceButton = foot.querySelector(`[data-testid="${ADD_PLACE_TESTID}"]`);
        if (addPlaceButton) foot.insertBefore(dayButton, addPlaceButton);
        else foot.appendChild(dayButton);
      }
      const dayOpen = latest.current.openKey === `day:${dayNo}`;
      dayButton.disabled = api.busy;
      if (!date) continue;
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
    const openKey = api.canRecord ? api.openKey : '';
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
  }, [canRecord, trip.days, onRecordDay, onSetDate, spendOfNode, spendOfDay, spendOfGroup, currentKey, skipped, modes, others, nodes, openKey, narrow, busy]);

  const payer = expenseMembers.find((member) => member.id === expensePayerId);
  const participantIds = expenseParticipantIds.filter((id) => expenseMembers.some((member) => member.id === id));
  const paymentError = expenseRecordBlockedReason;

  const submit = async (node: LiveNode | null, dayNo: number, draftKey: string): Promise<void> => {
    if (paymentError || !begin(draftContext)) return;
    try {
      const input = { ...form, date: recordDate };
      const result = node ? await onRecord(node, input) : await onRecordDay?.(dayNo, input);
      const current = activeContext.current;
      if (!result || current?.draft !== draftContext) return;
      if (result.pending) {
        setPending({ currentKey: draftKey, retryable: true, message: result.message });
      } else {
        // 代记权限不变。期间失去过读权限的账单快照，即使权限已恢复也不再补回。
        const canKeepSaved = result.saved && (current.access === detailAccess && canReadBill(result.saved) ||
          current.access.expenseSelfMemberId !== '' && current.access.expenseSelfMemberId === result.saved.payer_id &&
          detailAccess.expenseSelfMemberId === result.saved.payer_id);
        if (current.panel === panelContext) {
          setMessage(result.saved && !canKeepSaved ? { ...result, saved: undefined } : result);
        }
        // Another draft may have replaced the hook's retry target even if it failed.
        // Keep the old warning, without claiming the original request can still be retried.
        setPending((prev) => result.ok ? null : !prev || prev.currentKey === draftKey ? prev : {
          currentKey: draftKey,
          retryable: false,
          message: '上一笔可能已经记账。请先在账单中核对，避免重复记录。',
        });
      }
      if (result.ok) {
        revealAmount.current = narrow && current.panel === panelContext;
        resetExpenseDraft();
        setDetails(false);
        // 保留本次选的分类与预算项，只清空金额 / 数量 / 备注，方便继续记同类下一笔。
        const cleared = { ...EMPTY_FORM, category: form.category, budgetItemId: form.budgetItemId ?? '' };
        setOriginalForm(cleared);
        setForm((prev) => prev !== form ? prev : cleared);
      }
    } catch (cause) {
      if (activeContext.current?.panel === panelContext) {
        setMessage({ ok: false, retry: true, message: cause instanceof Error ? cause.message : '记账失败' });
      }
    } finally {
      finish(draftContext);
    }
  };

  /** 面板内容（节点 / 当天共用一个表单）。 */
  const panelBody = (node: LiveNode | null, dayNo: number): JSX.Element => {
    const selectedMode = node ? modes[node.key] : undefined;
    // Compare the submitted draft rather than marking it dirty on edit: restoring all
    // fields exactly must still use the hook's original retry, even after a round trip.
    const draftKey = JSON.stringify([
      openKey, dayNo, recordDate, form, expensePayerId,
      expenseMembers.filter((member) => participantIds.includes(member.id)).map((member) => member.id),
      node?.label, node?.text, selectedMode, selectedMode === '其他' && node ? (others[node.key] ?? '').trim() : '',
    ]);
    const changedAfterPending = Boolean(pending && pending.currentKey !== draftKey);
    const skipNode = isSkippableSpot(node) ? node : null;
    const isSkipped = skipNode ? skipped[skipNode.key] === true : false;
    const dayBudgetItems = (trip.budget_items ?? []).filter(
      (item) => item.day_no === dayNo && typeof item.id === 'string' && item.id !== '',
    );
    /** 当前分类下的预算项（切换分类后联动换到对应类别）。 */
    const categoryItems = dayBudgetItems.filter((item) => item.category === form.category);
    const attribution = resolveExpenseAttribution(dayBudgetItems, {
      category: form.category,
      budget_item_id: form.budgetItemId ?? null,
      node_key: node?.key ?? null,
    });
    const attributedNode = attribution.nodeKey ? nodes.find((item) => item.key === attribution.nodeKey) : null;
    const locationLabel = attributedNode
      ? `第 ${attributedNode.day_no} 天 · ${attributedNode.key === node?.key ? attributedNode.label : attributedNode.text}`
      : attribution.nodeKey ?? '不关联具体行程节点';
    const missingBudgetItem = Boolean(form.budgetItemId && !categoryItems.some((item) => item.id === form.budgetItemId));
    const changeDraft = (patch: Partial<LiveRecordInput>): void => {
      setForm((prev) => ({ ...prev, ...patch }));
      if (message && !message.ok) setMessage(null);
    };
    const changePayer = (id: string): void => {
      setExpensePayerId(id);
      if (message && !message.ok) setMessage(null);
    };
    const changeParticipants = (ids: string[]): void => {
      setExpenseParticipantIds(ids);
      if (message && !message.ok) setMessage(null);
    };
    const bills = (node ? (billsOfNode?.(node.key) ?? []) : (billsOfDay?.(dayNo) ?? [])).filter(canReadBill);
    const dayBills = viewingBill ? [bills.find((bill) => bill.id === viewingBill.id) ?? viewingBill] : bills;
    const saved = message?.saved;
    const notice = message?.ok ? (
      <FloatingNotice
        open
        tone="success"
        testId="record-message"
        onClose={() => setMessage(null)}
        action={saved && canReadBill(saved) && (
          <Button size="small" onClick={() => {
            if (activeContext.current?.panel !== panelContext || activeContext.current.access !== detailAccess) return;
            setViewing(saved);
            setMessage(null);
          }}>
            查看这笔
          </Button>
        )}
      >
        {message.message}
      </FloatingNotice>
    ) : null;
    const changeBillCategory = async (bill: Expense, nextCategory: ExpenseCategory): Promise<void> => {
      if (!onUpdateBill || !canReadBill(bill) || !canEditBill(bill) ||
        activeContext.current?.access !== detailAccess || !begin()) return;
      const bound = dayBudgetItems.find(
        (item) =>
          item.category === nextCategory &&
          typeof item.node_key === 'string' &&
          item.node_key !== '' &&
          item.node_key === bill.node_key,
      );
      try {
        const result = await onUpdateBill(bill.id, {
          category: nextCategory,
          budget_item_id: bound?.id ?? null,
        });
        if (activeContext.current?.panel === panelContext && activeContext.current.access === detailAccess) setMessage(result);
      } finally {
        finish();
      }
    };
    const removeBill = async (bill: Expense): Promise<void> => {
      if (!onDeleteBill || !canReadBill(bill) || !canDeleteBill(bill) ||
        activeContext.current?.access !== detailAccess || !begin()) return;
      try {
        const result = await onDeleteBill(bill.id);
        if (activeContext.current?.panel === panelContext && activeContext.current.access === detailAccess) setMessage(result);
      } finally {
        finish();
      }
    };
    const actions = (
        <div className={narrow ? 'ta-expense-form__actions' : 'ta-rec__actions'}>
          {details || narrow ? (
            <Button variant="outlined" disabled={busy} onClick={close}>取消</Button>
          ) : null}
          <Button
            size="small"
            variant="contained"
            data-testid="record-submit"
            disabled={busy || Boolean(paymentError) || missingBudgetItem || (!node && !onRecordDay)}
            onClick={() => {
              if (changedAfterPending) setConfirmNewDraft(draftKey);
              else void submit(node, dayNo, draftKey);
            }}
          >
            {busy ? '记录中…' : changedAfterPending ? '另记一笔' : (pending?.retryable || message?.retry) ? '重试' : narrow ? '保存' : '记一笔'}
          </Button>
        </div>
    );
    const confirmation = confirmNewDraft !== null ? (
      <BackDialog
        open
        onClose={() => setConfirmNewDraft(null)}
        maxWidth="xs"
        aria-labelledby={`${confirmationId}-title`}
        aria-describedby={`${confirmationId}-text`}
        PaperProps={{ role: 'alertdialog' }}
      >
        <DialogTitle id={`${confirmationId}-title`}>另记一笔？</DialogTitle>
        <DialogContent>
          <DialogContentText id={`${confirmationId}-text`}>
            上一笔可能已经记账。用修改后的内容提交会另建一笔账单，不会更新上一笔。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button autoFocus onClick={() => setConfirmNewDraft(null)}>继续修改</Button>
          <Button variant="contained" onClick={() => {
            setConfirmNewDraft(null);
            if (confirmNewDraft === draftKey) void submit(node, dayNo, draftKey);
          }}>确认另记一笔</Button>
        </DialogActions>
      </BackDialog>
    ) : null;
    const fields = (
      <div className={narrow ? 'ta-expense-form__body ta-rec__form' : 'ta-rec__form'}>
        <div className="ta-rec__head">
          <span className="ta-rec__title" title={node ? node.text : `第 ${dayNo} 天`}>
            {node ? node.text : `第 ${dayNo} 天`}
          </span>
          <div className="ta-rec__head-actions">
            {skipNode && !viewingBill ? (
              <button
                type="button"
                className={isSkipped ? 'ta-rec__chip on' : 'ta-rec__chip'}
                data-testid="record-skip"
                disabled={busy}
                onClick={() => onToggleSkip?.(skipNode.key)}
              >
                {isSkipped ? '取消跳过' : '跳过景点'}
              </button>
            ) : null}
            {!narrow && <button
              type="button"
              className="ta-rec__close"
              data-testid="record-close"
              ref={returnRef}
              disabled={busy || (details && specialPricing)}
              onClick={back}
            >
              {viewingBill ? (node ? '返回原地点' : '返回当天') : details ? '返回快记' : '收起'}
            </button>}
          </div>
        </div>
        {!viewingBill && <>
        <span className="ta-rec__hint" data-testid="record-context">
          入账日期：{recordDate} · 关联位置：{locationLabel}
        </span>
        {details ? <RecordPaymentDetails
          members={expenseMembers}
          payerId={payer?.id ?? ''}
          participantIds={participantIds}
          onPayerChange={changePayer}
          onParticipantsChange={changeParticipants}
          disabled={busy || !expenseSelfMemberId}
        /> : null}
        {node?.modes && node.modes.length > 0 ? (
          <div className="ta-rec__modes" data-testid="record-modes">
            <div className="ta-rec__chips">
              {node.modes.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={selectedMode === item ? 'ta-rec__chip on' : 'ta-rec__chip'}
                  data-testid={`record-mode-${item}`}
                  disabled={busy}
                  onClick={() => {
                    onMode?.(node.key, item);
                    if (message && !message.ok) setMessage(null);
                  }}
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
                disabled={busy}
                value={others[node.key] ?? ''}
                onChange={(event) => {
                  onOther?.(node.key, event.target.value);
                  if (message && !message.ok) setMessage(null);
                }}
              />
            ) : null}
          </div>
        ) : null}
        <div className="ta-rec__grid ta-entry-quick">
          <label className="ta-rec__field ta-entry-amount">
            <span className="ta-rec__label">
              金额（元）
              <span id={currencyId} aria-hidden="true" className="ta-rec__hint">人民币（CNY）</span>
            </span>
            <span aria-hidden="true" className="ta-entry-yen">¥</span>
            <input
              className="ta-rec__input"
              data-testid="record-amount"
              aria-describedby={currencyId}
              ref={amountRef}
              inputMode="decimal"
              placeholder="0.00"
              disabled={busy || specialPricing}
              value={form.amount}
              onChange={(event) => changeDraft({ amount: event.target.value })}
            />
          </label>
          <div className="ta-entry-rows">
            <TextField
              select
              fullWidth
              size="small"
              label="分类"
              disabled={busy}
              value={form.category}
              onChange={(event) => {
                const next = event.target.value as ExpenseCategory;
                changeDraft({
                  category: next,
                  budgetItemId: suggestBudgetItemId(trip, dayNo, next, node?.key),
                });
              }}
              SelectProps={{ inputProps: { 'data-testid': 'record-category' } }}
            >
              {EXPENSE_CATEGORIES.map((item) => (
                <MenuItem key={item} value={item}>
                  {item}
                </MenuItem>
              ))}
            </TextField>
          </div>
        </div>
        {categoryItems.length > 0 || missingBudgetItem ? (
          <TextField
            className="ta-entry-budget"
            select
            fullWidth
            size="small"
            label="关联预算项"
            disabled={busy}
            error={missingBudgetItem}
            helperText={missingBudgetItem ? '原预算项已不可用，请重新选择或取消关联。' : undefined}
            value={form.budgetItemId ?? ''}
            onChange={(event) => {
              const nextId = event.target.value;
              const nextItem = dayBudgetItems.find((item) => item.id === nextId);
              changeDraft({
                budgetItemId: nextId,
                category: nextItem ? (nextItem.category as ExpenseCategory) : form.category,
              });
            }}
            SelectProps={{
              displayEmpty: true,
              renderValue: (selected) => {
                if (selected === '') return '不关联';
                if (missingBudgetItem) return '原预算项不可用';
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
            {missingBudgetItem ? <MenuItem value={form.budgetItemId} disabled>原预算项不可用</MenuItem> : null}
            {categoryItems.map((item) => (
              <MenuItem key={item.id} value={item.id}>
                {item.item} · {budgetRangeLabel(item.low, item.high)}
                {item.node_key ? ` · ${nodeShortLabel(nodes, item.node_key)}` : ''}
              </MenuItem>
            ))}
          </TextField>
        ) : null}
        {!details && <RecordPaymentSummary
          payer={payer}
          myMemberId={expenseSelfMemberId}
          memberCount={expenseMembers.length}
          participantIds={participantIds}
          totalCents={liveRecordAmountCents(form.amount)}
          disabled={busy || !expenseSelfMemberId || expenseMembers.length === 0}
          modifyRef={modifyRef}
          onModify={() => setDetails(true)}
        />}
        {payer && !canReadBill({ payer_id: payer.id }) ? (
          <span className="ta-rec__hint" role="note">你可以为他人记账，但保存后无法查看或修改这笔账单的明细。</span>
        ) : null}
        {details && <div className="ta-rec__extra">
          <input
            className="ta-rec__input"
            data-testid="record-qty"
            aria-label="数量"
            inputMode="numeric"
            placeholder="数量"
            disabled={busy}
            value={form.qty}
            onChange={(event) => changeDraft({ qty: event.target.value })}
          />
          <input
            className="ta-rec__input"
            data-testid="record-unit-price"
            aria-label="单价（可选）"
            inputMode="decimal"
            placeholder="单价"
            disabled={busy}
            value={form.unitPrice}
            onChange={(event) => changeDraft({ unitPrice: event.target.value })}
          />
        </div>}
          <input
            className="ta-rec__input ta-rec__note"
            data-testid="record-note"
            aria-label="备注（可选）"
            placeholder="备注（可选）"
            disabled={busy}
            value={form.note}
            onChange={(event) => changeDraft({ note: event.target.value })}
          />
        {details && specialPricing ? (
          <span className="ta-rec__hint" role="note">按单价 × 数量计价，请在此保存。清空单价后可返回快记。</span>
        ) : null}
        {paymentError ? <span className="ta-rec__hint" role="status">{paymentError}</span> : null}
        {!narrow && actions}
        {notice && <FloatingNotices>{notice}</FloatingNotices>}
        {pending || (message && !message.ok) ? (
          <p
            role="alert"
            className="ta-small"
            data-testid="record-message"
            style={{ margin: 0, color: 'var(--warn-ink)' }}
          >
            {pending && (changedAfterPending && pending.retryable
              ? '上一笔可能已经记账。恢复原内容可重试同一笔；提交修改后的内容将另建一笔。'
              : pending.message)}
            {pending && message && !message.ok ? ' ' : null}
            {message && !message.ok ? message.message : null}
          </p>
        ) : null}
        </>}
        {dayBills.length > 0 && !details ? (
          <div className="ta-rec__bills" data-testid="record-bills">
            <span className="ta-rec__label">
              {viewingBill ? '刚记的账单' : `${node ? '该节点可查看' : '当天可查看'} ${dayBills.length} 笔`}
            </span>
            <ul className="ta-rec__billlist">
              {dayBills.map((bill) => (
                <li
                  key={bill.id}
                  className="ta-rec__bill"
                  data-testid="record-bill"
                  data-expense-id={bill.id}
                >
                  {!viewingBill && onUpdateBill && canEditBill(bill) ? <Select
                    size="small"
                    variant="standard"
                    className="ta-rec__billcat"
                    value={bill.category}
                    disabled={busy}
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
                  </Select> : <span className="ta-rec__billcat">{bill.category}</span>}
                  <span className="ta-rec__billnote" style={viewingBill ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>
                    {bill.note?.trim() || '未填写备注'}
                  </span>
                  <span className="ta-rec__billamt">
                    {billMoney(bill.amount_cny ?? bill.amount)}
                  </span>
                  {!viewingBill && onDeleteBill && canDeleteBill(bill) ? <button
                    type="button"
                    className="ta-rec__billdel"
                    data-testid="record-bill-delete"
                    title="删除这笔账单"
                    aria-label="删除这笔账单"
                    disabled={busy}
                    onClick={() => void removeBill(bill)}
                  >
                    删
                  </button> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    );
    if (!narrow) return <>{fields}{confirmation}</>;
    return (
      <ExpenseSheet
        key={openKey}
        open
        dirty={Boolean(form.amount.trim() || form.note.trim() || form.unitPrice.trim())
          || form.qty.trim() !== originalForm.qty || form.category !== originalForm.category
          || form.budgetItemId !== originalForm.budgetItemId || expensePayerId !== expenseSelfMemberId
          || participantIds.length !== expenseMembers.length}
        title={viewingBill ? '账单详情' : details ? '付款与分摊' : '记一笔'}
        context={node ? node.text : `第 ${dayNo} 天`}
        panelId={node ? RECORD_PANEL_TESTID : 'record-day-panel'}
        backRef={returnRef}
        backLabel={viewingBill ? (node ? '返回原地点' : '返回当天') : details ? '返回快记' : '返回'}
        backDisabled={details && specialPricing}
        nested={!!viewingBill || details}
        busy={busy}
        onBack={back}
      >
        <div className="ta-expense-form">
          {fields}
          {!viewingBill && actions}
        </div>
        {confirmation}
      </ExpenseSheet>
    );
  };

  /* 当天视角的面板（窄屏 Portal 到 body 做底部抽屉；桌面挂在当天小计下方） */
  const panelOpen = canRecord && (narrow
    ? Boolean(openNode || dayOpen !== null)
    : Boolean((panelHost && openNode) || (dayPanelHost && dayOpen !== null)));
  // 窄屏面板是 fixed 底部抽屉：不再滚页面（会被 fixed 面板挡住且打断浏览），并锁住底层滚动。
  useEffect(() => {
    if (narrow) return;
    panelHost?.scrollIntoView?.({ block: 'nearest' });
  }, [panelHost, narrow]);
  useEffect(() => {
    if (narrow) return;
    dayPanelHost?.scrollIntoView?.({ block: 'nearest' });
  }, [dayPanelHost, narrow]);
  useBackOverlay(panelOpen && !narrow, back, 'record-overlay-inline');

  if (!host || !canRecord) return null;

  return (
    <>
      {narrow && openNode ? panelBody(openNode, openNode.day_no) : null}
      {narrow && dayOpen !== null ? panelBody(null, dayOpen) : null}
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
