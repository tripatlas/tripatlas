/**
 * 行程子 Tab 的「记一笔」状态（定位 + 账单归集 + 记账）。
 * ---------------------------------------------------------------
 * 【为什么在 Web 端、而不进渲染器】
 * 节点投影（时段、顺序、归类）归 `@tripatlas/core/live`（唯一实现），
 * 但「记一笔钱」涉及的三件事 —— 谁登录、谁能记、写哪张账单 —— 是**宿主**职责：
 * 渲染器只产出静态 HTML，不知道权限，也不该知道。
 *
 * 【本文件负责】
 * 1. 维护设备本地 UI 态（定位 / 出行方式 / 跳过 / 其他说明），
 * 存储键为 `tripatlas.live.<planId>`；
 * 2. 按有效归属归集节点账单，优先按 `occurred_on` 归集当天账单；日期未命中时，
 * 仅允许有效节点唯一定位到无日期的行程日（无节点的账单不推断日期）；
 * 3. 写新账单（与「记账」Tab 同一份 `Expense`，`createExpense`），写后重新拉取。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppError } from '@tripatlas/core';
import { getHostPort } from '../host.js';
import { computeShares, sharesToRecord } from '../lib/expenseShares.js';
import {
  OnlineApiError,
  useContextAppServices,
  type OnlineKeyValueStorage,
  type OnlineServices,
} from '../services.js';
import { newId, recordedMessage } from '../lib/format.js';
import { parseYuanToCents, todayIso } from '@tripatlas/core/format';
import { EXPENSE_CATEGORIES as COST_EXPENSE_CATEGORIES } from '@tripatlas/core/constants';
import {
  buildLiveNodes,
  defaultLiveLocation,
  pickCurrentNodeKey,
  resolveExpenseAttribution,
  type LiveLocation,
  type LiveNode,
  type LiveSlot,
} from '@tripatlas/core/live';
import { useAsyncData } from './useAsyncData.js';
import type { Expense, ExpenseCategory, Member, TripData } from '@tripatlas/core/types';

const EMPTY_MEMBERS: Member[] = [];
const LIVE_EXPENSE_NOTE_MAX_LENGTH = 2000;

/** 一笔（或一组）账单的小计（分）。 */
export interface Spend {
  /** 笔数。 */
  count: number;
  /** 金额（分）。 */
  cents: number;
}

/** 零小计。 */
export const ZERO_SPEND: Spend = { count: 0, cents: 0 };

/** 记账分类（与预算共用共享包的 `CostCategory` 口径，不另写一套枚举）。 */
export const EXPENSE_CATEGORIES: readonly ExpenseCategory[] = COST_EXPENSE_CATEGORIES;

/** 本地 UI 态。 */
export interface LiveBoardState {
  /** 当前定位到的节点 key（null = 未手动选）。 */
  current: string | null;
  /** 节点 key → 选中的出行方式。 */
  modes: Record<string, string>;
  /** 节点 key → 是否跳过（景点用）。 */
  skipped: Record<string, boolean>;
  /** 节点 key → 「其他」说明。 */
  others: Record<string, string>;
  /** 三级定位（天 / 时段 / 节点），缺失时由 `current` 或「今天此刻」推断。 */
  location?: LiveLocation;
}

const EMPTY_BOARD: LiveBoardState = { current: null, modes: {}, skipped: {}, others: {} };

/** 本地存储键（按计划隔离）。 */
export function liveBoardStorageKey(planId: string): string {
  return `tripatlas.live.${planId}`;
}

/** 读取本地 UI 态。 */
export function readLiveBoardState(
  planId: string,
  storage: OnlineKeyValueStorage,
): LiveBoardState {
  try {
    const raw = storage.getItem(liveBoardStorageKey(planId));
    if (!raw) return { ...EMPTY_BOARD, modes: {}, skipped: {}, others: {} };
    const parsed = JSON.parse(raw) as Partial<LiveBoardState>;
    return {
      current: typeof parsed.current === 'string' ? parsed.current : null,
      modes: parsed.modes ?? {},
      skipped: parsed.skipped ?? {},
      others: parsed.others ?? {},
      ...(parsed.location ? { location: parsed.location } : {}),
    };
  } catch {
    return { ...EMPTY_BOARD, modes: {}, skipped: {}, others: {} };
  }
}

/** 写入本地 UI 态（失败只是不记忆，不打断记账）。 */
export function writeLiveBoardState(
  planId: string,
  state: LiveBoardState,
  storage: OnlineKeyValueStorage,
): void {
  try {
    storage.setItem(liveBoardStorageKey(planId), JSON.stringify(state));
  } catch {
    /* 隐私模式 / 存储满时忽略 */
  }
}

/** 账单归集索引（按节点 / 按天的小计）。 */
export interface LiveSpendIndex {
  /** 节点 key → 有效归属命中该节点的账单小计。 */
  byNode: Record<string, Spend>;
  /** 行程日 → 小计（与当天账单明细同口径）。 */
  byDay: Record<string, Spend>;
}

/** 账单归集索引（明细，供记账面板查看 / 纠错）。 */
export interface LiveBillIndex {
  /** 节点 key → 有效归属到该节点的账单。 */
  byNode: Record<string, Expense[]>;
  /** 行程日 → 当天账单（优先按 `occurred_on`，否则仅由无日期行程日的唯一有效节点定位）。 */
  byDay: Record<string, Expense[]>;
}

/** 账单绑定的节点 key（无绑定返回 null）。 */
function expenseNodeKey(expense: Expense): string | null {
  if (typeof expense.node_key === 'string' && expense.node_key !== '') return expense.node_key;
  return null;
}

/** 服务仅返回本人份额时会清空付款人；不能用于整笔明细或行程账单小计。 */
function isPersonalShareOnly(expense: Expense): boolean {
  return expense.payer_id === '';
}

/**
 * 把账单按「有效归属」归集成节点 / 当天两级明细。
 *
 * 有效归属由 {@link resolveExpenseAttribution} 给出：
 * - 有效预算项的绑定节点优先，否则取账单自身的 `node_key`；
 * - 有效节点指向该节点时即计入节点小计，不因类别与节点默认类别不同而丢弃
 *   （节点默认类别只用于新账单预填，用户可改记账类别）。
 * - 日期匹配时当天按日期归集，节点仍按有效归属；日期未匹配时仅在唯一有效节点所在日无日期的情况下归集。
 */
export function buildBillIndex(
  expenses: readonly Expense[] | null | undefined,
  trip: TripData,
): LiveBillIndex {
  const byNode: Record<string, Expense[]> = {};
  const byDay: Record<string, Expense[]> = {};
  const dayNoOfDate = new Map<string, number>();
  const undatedDays = new Set<number>();
  for (const day of trip.days) {
    if (day.date) dayNoOfDate.set(day.date, day.day_no);
    else undatedDays.add(day.day_no);
  }
  const nodeByKey = new Map<string, LiveNode>();
  const duplicateNodeKeys = new Set<string>();
  for (const node of buildLiveNodes(trip)) {
    if (nodeByKey.has(node.key)) duplicateNodeKeys.add(node.key);
    nodeByKey.set(node.key, node);
  }
  for (const expense of expenses ?? []) {
    if (isPersonalShareOnly(expense)) continue;
    const attr = resolveExpenseAttribution(trip.budget_items, {
      category: expense.category,
      budget_item_id: expense.budget_item_id ?? null,
      node_key: expenseNodeKey(expense),
    });
    const node = attr.nodeKey ? nodeByKey.get(attr.nodeKey) : undefined;
    let dayNo = dayNoOfDate.get(expense.occurred_on ?? '');
    if (dayNo === undefined) {
      if (!node || !undatedDays.has(node.day_no) || duplicateNodeKeys.has(node.key)) continue;
      dayNo = node.day_no;
    }
    (byDay[String(dayNo)] ??= []).push(expense);
    if (node) (byNode[node.key] ??= []).push(expense);
  }
  return { byNode, byDay };
}

/**
 * 把账单归集成节点 / 当天两级小计。
 *
 * @param expenses 账单集合（服务端已按角色裁剪）
 * @param trip 行程数据（提供日期及节点归属）
 */
export function buildSpendIndex(
  expenses: readonly Expense[] | null | undefined,
  trip: TripData,
): LiveSpendIndex {
  const bills = buildBillIndex(expenses, trip);
  const byNode: Record<string, Spend> = {};
  const byDay: Record<string, Spend> = {};
  for (const key of Object.keys(bills.byNode)) {
    let count = 0;
    let cents = 0;
    for (const expense of bills.byNode[key] ?? []) {
      count += 1;
      cents += typeof expense.amount === 'number' ? expense.amount : 0;
    }
    byNode[key] = { count, cents };
  }
  for (const key of Object.keys(bills.byDay)) {
    let count = 0;
    let cents = 0;
    for (const expense of bills.byDay[key] ?? []) {
      count += 1;
      cents += typeof expense.amount === 'number' ? expense.amount : 0;
    }
    byDay[key] = { count, cents };
  }
  return { byNode, byDay };
}

/** 「记一笔」表单输入。 */
export interface LiveRecordInput {
  /** 记账分类。 */
  category: ExpenseCategory;
  /** 金额（元，字符串；只在提交时解析）。 */
  amount: string;
  /** 数量。 */
  qty: string;
  /** 单价（元，字符串；填了按 单价 × 数量 计）。 */
  unitPrice: string;
  /** 备注。 */
  note: string;
  /** 关联的预算项 id（空串 = 不关联）。 */
  budgetItemId?: string;
  /** 发生日期（缺省 = 当天；只有筛选到别的日子时才传）。 */
  date?: string;
}

/** 快记的金额原文可以保留小数点，预览和提交使用同一份解析。 */
export function liveRecordAmountCents(input: string): number | null {
  const text = input.trim();
  return parseYuanToCents(text.endsWith('.') ? `${text}0` : text);
}

/** 记账结果（给 UI 显示的一句话）。 */
export interface LiveRecordResult {
  /** 有权查看完整明细时返回，用于按 id 定位刷新后的账单。 */
  saved?: Expense;
  /** 是否成功。 */
  ok: boolean;
  /** 给用户的一句话。 */
  message: string;
  /** 是否宜原样重试；本地校验失败应先改字段。 */
  retry?: boolean;
  /** 写入可能已发生，重试必须重用原操作编号。 */
  pending?: boolean;
}

interface ExpenseAttempt {
  key: string;
  expense: Expense;
}

interface ExpenseSession {
  attempt: ExpenseAttempt | null;
  active: { attempt: ExpenseAttempt; promise: Promise<LiveRecordResult> } | null;
}

interface ExpenseChoices {
  session: ExpenseSession;
  payerId?: string;
  participants?: string[];
}

function invalidExpense(message: string): LiveRecordResult {
  return { ok: false, retry: false, message };
}

function failedExpense(cause: unknown): LiveRecordResult {
  const message = cause instanceof Error ? cause.message : '记账失败';
  if (cause instanceof OnlineApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408) {
    const details = cause.details;
    const awaitingReceipt = typeof details === 'object' && details !== null && 'reason' in details &&
      details.reason === 'idempotency_in_progress';
    if (!awaitingReceipt) return { ok: false, retry: cause.status === 429 || cause.status === 409, message };
  }
  if (cause instanceof AppError && ['VALIDATION', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(cause.code)) {
    return invalidExpense(message);
  }
  return {
    ok: false,
    retry: true,
    pending: true,
    message: '暂未确认是否已记账。请原样重试以确认同一笔账单。',
  };
}

/** hook 入参。 */
export interface UseLiveRecordOptions {
  /** 计划 id。 */
  planId: string;
  /** 行程数据（当前版本）。 */
  trip: TripData;
  /** 当前用户 ID，用于核实付款人默认值和隔离未完成操作。 */
  userId: string;
  /** 是否授权「记一笔」（expense:create）。 */
  canRecord: boolean;
  /** 当前用户在该计划内的成员 id。 */
  myMemberId?: string;
}

/** hook 返回值。 */
export interface LiveRecord {
  /** 节点序列（共享投影）。 */
  nodes: LiveNode[];
  /** 当前定位（天 / 时段 / 节点）。 */
  location: LiveLocation;
  /** 手动设置定位。 */
  setLocation: (next: LiveLocation) => void;
  /** 当前节点（定位优先，定位不可用时按此刻时间推断）。 */
  currentNode: LiveNode | null;
  /** 节点 / 当天小计。 */
  spend: LiveSpendIndex;
  /** 某节点小计。 */
  spendOfNode: (key: string) => Spend;
  /** 某天小计（与 `billsOfDay` 同口径）。 */
  spendOfDay: (dayNo: number) => Spend;
  /** 某天某时段小计（时段内各节点之和；`undefined` = 当天其他）。 */
  spendOfGroup: (dayNo: number, slot: LiveSlot | undefined) => Spend;
  /** 账单集合（null = 尚未读取成功 / 读取失败，宿主据此决定是否渲染实际列）。 */
  expenses: Expense[] | null;
  expensesLoading: boolean;
  expensesError: Error | null;
  /** 重新拉取账单。 */
  reload: () => void;
  /** 给某个节点记一笔（写入 `Expense.node_key`）。 */
  record: (node: LiveNode, input: LiveRecordInput) => Promise<LiveRecordResult>;
  /** 给某一天记一笔（不绑定节点，只进当天合计）。 */
  recordDay: (dayNo: number, input: LiveRecordInput) => Promise<LiveRecordResult>;
  /** 某节点下已记账单（按有效归属，与节点小计同一口径）。 */
  billsOfNode: (key: string) => Expense[];
  /** 某天已记账单（与 `LiveBillIndex.byDay` 同口径）。 */
  billsOfDay: (dayNo: number) => Expense[];
  /** 修改已有账单的类别 / 关联预算项（改后归属随之迁移）。 */
  updateBill: (
    expenseId: string,
    patch: { category?: ExpenseCategory; budget_item_id?: string | null },
  ) => Promise<LiveRecordResult>;
  /** 删除已有账单。 */
  deleteBill: (expenseId: string) => Promise<LiveRecordResult>;
  /** 成员数量（默认全体均分）。 */
  memberCount: number;
  /** 成员列表（宿主把付款人 id 解析为显示名用）。 */
  members: Member[];
  /** 权限 / 成员还在加载。 */
  loading: boolean;
  /** 当前计划仍有效的成员，供快记表单选择。 */
  expenseMembers: Member[];
  /** 已核实的本人在该计划的成员 ID；未核实为空串。 */
  expenseSelfMemberId: string;
  expensePayerId: string;
  setExpensePayerId: (id: string) => void;
  expenseParticipantIds: string[];
  setExpenseParticipantIds: (ids: string[]) => void;
  /** 不满足记账前置条件时的原因，null 表示可以提交。 */
  expenseRecordBlockedReason: string | null;
  /** 真实离开当前表单时调用，切换简洁/详细步骤时保留草稿。引用按计划、账号和服务隔离。 */
  resetExpenseDraft: () => void;
  /** 本地 UI 态：出行方式 / 跳过 / 其他说明。 */
  modes: Record<string, string>;
  skipped: Record<string, boolean>;
  others: Record<string, string>;
  /** 设置某节点出行方式。 */
  setMode: (key: string, mode: string) => void;
  /** 切换某景点跳过态。 */
  toggleSkip: (key: string) => void;
  /** 写某节点的「其他」说明。 */
  setOther: (key: string, text: string) => void;
}

/**
 * 「记一笔」状态 hook。
 *
 * @param options 见 {@link UseLiveRecordOptions}
 */
export function useLiveRecord(
  {
    planId,
    trip,
    userId,
    canRecord,
    myMemberId,
  }: UseLiveRecordOptions,
  servicesOverride?: OnlineServices,
): LiveRecord {
  const contextServices = useContextAppServices();
  const services = servicesOverride ?? contextServices;
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  const localStore = services.storage.local;
  const nodes = useMemo(() => buildLiveNodes(trip), [trip]);
  const session = useMemo<ExpenseSession>(() => ({ attempt: null, active: null }), [planId, services, userId]);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const { data: memberResponse, error: membersError, loading: membersLoading } = useAsyncData(
    async () => ({ session, items: await services.members.listMembers(planId) }),
    [session],
  );
  const members = memberResponse?.session === session ? memberResponse.items : null;
  const { data: expenseResponse, reload, loading: expensesLoading, error: expensesError } = useAsyncData(
    async () => ({ session, items: await services.expenses.listExpensesAll(planId) }),
    [session],
  );
  const expenses = expenseResponse?.session === session ? expenseResponse.items : null;

  // 多端同步：页面可见时回到前台 / 网络恢复 / 定时轻量拉取账单（其他设备记的账及时反映到小计与账单列表）。
  const lastBillRefreshAtRef = useRef(0);
  useEffect(() => {
    if (!planId) return undefined;
    const refresh = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastBillRefreshAtRef.current < 2000) return;
      lastBillRefreshAtRef.current = now;
      reload();
    };
    const host = getHostPort();
    const unsubscribeForeground = host.subscribeForeground?.(refresh);
    const unsubscribeOnline = host.subscribeOnline?.(refresh);
    const interval = globalThis.setInterval(refresh, 15000);
    return () => {
      unsubscribeForeground?.();
      unsubscribeOnline?.();
      globalThis.clearInterval(interval);
    };
  }, [planId, reload]);

  const [board, setBoard] = useState<LiveBoardState>(() => readLiveBoardState(planId, localStore));

  // 计划切换：重新读属于该计划的本地 UI 态。
  useEffect(() => {
    setBoard(readLiveBoardState(planId, localStore));
  }, [planId, localStore]);

  // 状态可能只有 `current`（节点 key），也可能带 `location`；都没有则用「今天此刻」。
  const storedLocation = useMemo<LiveLocation | null>(() => {
    if (board.location && typeof board.location.day_no === 'number') return board.location;
    if (board.current) {
      const node = nodes.find((item) => item.key === board.current);
      if (node) {
        return {
          day_no: node.day_no,
          ...(node.slot ? { slot: node.slot } : {}),
          key: node.key,
        };
      }
    }
    return null;
  }, [board.location, board.current, nodes]);

  const location = useMemo<LiveLocation>(
    () => storedLocation ?? defaultLiveLocation(trip),
    [storedLocation, trip],
  );

  // 换版本 / 行程变化后，原定位的节点可能不存在 → 回到当天首个可用节点。
  useEffect(() => {
    if (!board.location) return;
    const stillExists = board.location.key
      ? nodes.some((node) => node.key === board.location?.key)
      : nodes.some((node) => node.day_no === board.location?.day_no);
    if (stillExists) return;
    const fallbackKey = pickCurrentNodeKey(trip, nodes, null);
    const hit =
      nodes.find((node) => node.day_no === board.location?.day_no) ??
      (fallbackKey ? nodes.find((node) => node.key === fallbackKey) : undefined);
    if (!hit) return;
    const next: LiveLocation = {
      day_no: hit.day_no,
      ...(hit.slot ? { slot: hit.slot } : {}),
      key: hit.key,
    };
    setBoard((prev) => {
      const updated: LiveBoardState = { ...prev, current: hit.key, location: next };
      writeLiveBoardState(planId, updated, localStore);
      return updated;
    });
  }, [board.location, nodes, planId, trip, localStore]);

  const updateBoard = useCallback(
    (patch: (prev: LiveBoardState) => LiveBoardState): void => {
      setBoard((prev) => {
        const next = patch(prev);
        writeLiveBoardState(planId, next, localStore);
        return next;
      });
    },
    [planId, localStore],
  );

  const setLocation = useCallback(
    (next: LiveLocation): void => {
      updateBoard((prev) => ({ ...prev, current: next.key ?? null, location: next }));
    },
    [updateBoard],
  );

  const setMode = useCallback(
    (key: string, mode: string): void => {
      updateBoard((prev) => ({ ...prev, modes: { ...prev.modes, [key]: mode } }));
    },
    [updateBoard],
  );

  const toggleSkip = useCallback(
    (key: string): void => {
      updateBoard((prev) => ({
        ...prev,
        skipped: { ...prev.skipped, [key]: prev.skipped[key] !== true },
      }));
    },
    [updateBoard],
  );

  const setOther = useCallback(
    (key: string, text: string): void => {
      updateBoard((prev) => ({ ...prev, others: { ...prev.others, [key]: text } }));
    },
    [updateBoard],
  );

  const currentNode = useMemo(() => {
    const key = pickCurrentNodeKey(trip, nodes, location);
    return nodes.find((node) => node.key === key) ?? null;
  }, [trip, nodes, location]);

  const spend = useMemo(() => buildSpendIndex(expenses, trip), [expenses, trip]);
  const bills = useMemo(() => buildBillIndex(expenses, trip), [expenses, trip]);

  const spendOfNode = useCallback((key: string): Spend => spend.byNode[key] ?? ZERO_SPEND, [spend]);
  const billsOfNode = useCallback((key: string): Expense[] => bills.byNode[key] ?? [], [bills]);
  const billsOfDay = useCallback((dayNo: number): Expense[] => bills.byDay[String(dayNo)] ?? [], [bills]);

  const spendOfDay = useCallback(
    (dayNo: number): Spend => spend.byDay[String(dayNo)] ?? ZERO_SPEND,
    [spend],
  );

  /**
   * 某天某时段的小计 = 时段内节点小计之和。
   * 无有效节点的账单不摊到具体时段（有日期命中时只进当天小计）。
   */
  const spendOfGroup = useCallback(
    (dayNo: number, slot: LiveSlot | undefined): Spend => {
      let count = 0;
      let cents = 0;
      for (const node of nodes) {
        if (node.day_no !== dayNo) continue;
        if ((node.slot ?? undefined) !== (slot ?? undefined)) continue;
        const item = spend.byNode[node.key];
        if (!item) continue;
        count += item.count;
        cents += item.cents;
      }
      return { count, cents };
    },
    [nodes, spend],
  );

  const teamMembers = members ?? EMPTY_MEMBERS;
  const expenseMembers = useMemo(() => teamMembers.filter((member) => member.status === 'active'), [teamMembers]);
  const activeMemberIds = useMemo(() => expenseMembers.map((member) => member.id), [expenseMembers]);
  const expenseSelfMemberId = userId && myMemberId && expenseMembers.some(
    (member) => member.id === myMemberId && member.user_id === userId,
  ) ? myMemberId : '';
  const defaultChoices = useMemo<ExpenseChoices>(() => ({ session }), [session]);
  const [choices, setChoices] = useState(defaultChoices);
  const effectiveChoices = choices.session === session ? choices : defaultChoices;
  const expensePayerId = expenseSelfMemberId ? effectiveChoices.payerId ?? expenseSelfMemberId : '';
  const expenseParticipantIds = effectiveChoices.participants ?? activeMemberIds;
  const setExpensePayerId = useCallback((payerId: string): void => {
    setChoices((prev) => ({ ...(prev.session === session ? prev : defaultChoices), payerId }));
  }, [session, defaultChoices]);
  const setExpenseParticipantIds = useCallback((ids: string[]): void => {
    setChoices((prev) => ({ ...(prev.session === session ? prev : defaultChoices), participants: [...new Set(ids)] }));
  }, [session, defaultChoices]);
  const resetExpenseDraft = useCallback((): void => {
    if (sessionRef.current !== session) return;
    session.attempt = null;
    setChoices(defaultChoices);
  }, [session, defaultChoices]);

  const loading = canRecord && !members && (membersLoading || !membersError);
  let expenseRecordBlockedReason: string | null = null;
  if (!canRecord) expenseRecordBlockedReason = '没有记账权限';
  else if (loading) expenseRecordBlockedReason = '正在核对成员，请稍候';
  else if (!members) expenseRecordBlockedReason = '未能读取成员，暂不能记账';
  else if (activeMemberIds.length === 0) expenseRecordBlockedReason = '还没有有效成员，暂不能记账';
  else if (!expenseSelfMemberId) expenseRecordBlockedReason = '无法确认你的成员身份，暂不能记账';
  else if (!activeMemberIds.includes(expensePayerId)) expenseRecordBlockedReason = '请选择有效的付款人';
  else if (!expenseParticipantIds.length) expenseRecordBlockedReason = '至少选择一位参与者';
  else if (expenseParticipantIds.some((id) => !activeMemberIds.includes(id))) {
    expenseRecordBlockedReason = '参与成员已变化，请重新选择参与者';
  }
  const latestBlockedReason = useRef(expenseRecordBlockedReason);
  latestBlockedReason.current = expenseRecordBlockedReason;

  const createBill = useCallback(
    (
      dayNo: number,
      input: LiveRecordInput,
      node: LiveNode | null,
    ): Promise<LiveRecordResult> => {
      const invalid = (message: string): Promise<LiveRecordResult> => Promise.resolve(invalidExpense(message));
      if (sessionRef.current !== session) return invalid('计划或账号已切换，请重新打开记账');
      if (latestBlockedReason.current) return invalid(latestBlockedReason.current);
      const day = trip.days.find((item) => item.day_no === dayNo);
      if (!node && !day?.date) return invalid('请先设置行程日期，再为当天记账');
      const priceCents = liveRecordAmountCents(input.unitPrice);
      const byItem = input.unitPrice.trim() !== '';
      const count = Number(input.qty.trim() || 1);
      if (byItem && (!priceCents || !Number.isSafeInteger(count) || count < 1)) {
        return invalid('请输入有效的单价与数量');
      }
      const cents = byItem && priceCents ? priceCents * count : liveRecordAmountCents(input.amount);
      if (!cents || cents <= 0 || !Number.isSafeInteger(cents)) return invalid('先输入有效金额（或单价 × 数量）');
      // 使用成员列表的稳定顺序分配尾差，不依赖选择控件的点击顺序。
      const participants = activeMemberIds.filter((id) => expenseParticipantIds.includes(id));
      const date = input.date ?? day?.date;
      const parts: string[] = [];
      if (node) {
        parts.push(`D${node.day_no} ${node.label}`, node.text);
        const mode = board.modes[node.key];
        const other = board.others[node.key] ?? '';
        const way = mode === '其他' ? other.trim() || '其他' : mode;
        if (way) parts.push(`· ${way}`);
      } else {
        parts.push(`D${dayNo} 当天`);
      }
      if (byItem && priceCents) parts.push(`· 单价 ¥${(priceCents / 100).toFixed(2)} × ${count}`);
      if (input.note.trim()) parts.push(`· 备注：${input.note.trim()}`);
      const note = parts.join(' ');
      if (note.length > LIVE_EXPENSE_NOTE_MAX_LENGTH) {
        return invalid(`备注含行程和计价信息，合计不能超过 ${LIVE_EXPENSE_NOTE_MAX_LENGTH} 字符。请缩短备注后重试。`);
      }
      const fields = {
        phase_auto: true,
        category: input.category,
        payment_method: '未指定',
        payer_id: expensePayerId,
        amount: cents,
        currency: 'CNY',
        unit_basis: byItem ? 'per_item' : 'per_group',
        ...(byItem && priceCents ? { unit_price: priceCents, quantity: count } : {}),
        split_mode: 'equal',
        participants,
        note,
        budget_item_id: input.budgetItemId?.trim() || null,
        node_key: node?.key ?? null,
      } as const;
      // 包含原文和实际落库字段；日期缺省时保留首次提交当天，跨午夜重试不改变发生日期。
      const key = JSON.stringify([dayNo, date ?? null, input.amount, input.qty, input.unitPrice, input.note, fields]);
      if (session.active) {
        return session.active.attempt.key === key
          ? session.active.promise
          : invalid('正在确认上一笔记账，请稍候再提交');
      }
      const attempt = session.attempt?.key === key ? session.attempt : {
        key,
        expense: {
          id: newId('exp'),
          occurred_on: date ?? todayIso(),
          created_at: new Date().toISOString(),
          ...fields,
          shares: sharesToRecord(computeShares(cents, 'equal', participants)),
        },
      };
      session.attempt = attempt;
      const promise = Promise.resolve().then(async (): Promise<LiveRecordResult> => {
        try {
          if (sessionRef.current !== session) return invalidExpense('计划或账号已切换，请重新打开记账');
          if (latestBlockedReason.current) return invalidExpense(latestBlockedReason.current);
          const saved = await services.expenses.createExpense(planId, attempt.expense, attempt.expense.id);
          if (session.attempt === attempt) session.attempt = null;
          if (sessionRef.current !== session) return invalidExpense('计划或账号已切换，请在原计划核对账单');
          void reload();
          if (isPersonalShareOnly(saved)) {
            return { ok: true, message: `${recordedMessage(attempt.expense)}。你没有权限查看这笔账单的完整明细。` };
          }
          return { ok: true, saved, message: recordedMessage(saved) };
        } catch (cause) {
          return failedExpense(cause);
        } finally {
          session.active = null;
        }
      });
      session.active = { attempt, promise };
      return promise;
    },
    [activeMemberIds, board.modes, board.others, expenseParticipantIds, expensePayerId, planId, reload, session, trip.days, services],
  );

  const record = useCallback(
    (node: LiveNode, input: LiveRecordInput): Promise<LiveRecordResult> =>
      createBill(node.day_no, input, node),
    [createBill],
  );

  const recordDay = useCallback(
    (dayNo: number, input: LiveRecordInput): Promise<LiveRecordResult> =>
      createBill(dayNo, input, null),
    [createBill],
  );

  const updateBill = useCallback(
    async (
      expenseId: string,
      patch: { category?: ExpenseCategory; budget_item_id?: string | null },
    ): Promise<LiveRecordResult> => {
      if (sessionRef.current !== session) return invalidExpense('计划或账号已切换，请重新打开记账');
      try {
        await services.expenses.updateExpense(planId, expenseId, patch);
        if (sessionRef.current === session) void reload();
        return { ok: true, message: '已更新账单' };
      } catch (cause) {
        return { ok: false, message: cause instanceof Error ? cause.message : '更新账单失败' };
      }
    },
    [planId, reload, services, session],
  );

  const deleteBill = useCallback(
    async (expenseId: string): Promise<LiveRecordResult> => {
      if (sessionRef.current !== session) return invalidExpense('计划或账号已切换，请重新打开记账');
      try {
        await services.expenses.deleteExpense(planId, expenseId);
        if (sessionRef.current === session) void reload();
        return { ok: true, message: '已删除账单' };
      } catch (cause) {
        return { ok: false, message: cause instanceof Error ? cause.message : '删除账单失败' };
      }
    },
    [planId, reload, services, session],
  );

  return {
    nodes,
    location,
    setLocation,
    currentNode,
    spend,
    spendOfNode,
    spendOfDay,
    spendOfGroup,
    expenses,
    expensesLoading,
    expensesError,
    reload,
    record,
    recordDay,
    billsOfNode,
    billsOfDay,
    updateBill,
    deleteBill,
    memberCount: teamMembers.length,
    members: teamMembers,
    loading,
    expenseMembers,
    expenseSelfMemberId,
    expensePayerId,
    setExpensePayerId,
    expenseParticipantIds,
    setExpenseParticipantIds,
    expenseRecordBlockedReason,
    resetExpenseDraft,
    modes: board.modes,
    skipped: board.skipped,
    others: board.others,
    setMode,
    toggleSkip,
    setOther,
  };
}

export default useLiveRecord;
