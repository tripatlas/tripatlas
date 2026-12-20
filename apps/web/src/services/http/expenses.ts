/**
 * 账单接口 + 票据接口。
 * ---------------------------------------------------------------
 * 【角色裁剪】账单列表 / 汇总 / 结算的响应由**服务端**按角色裁剪
 * （participant 只能拿到自己付款 / 自己参与的账单、自己的余额、`group=day` 汇总）。
 * 前端**不实现**裁剪逻辑，只负责按能力矩阵隐藏入口。
 *
 * 【wire ↔ DTO】服务端 `ExpenseView` 字段与共享 `Expense` 基本同名，但多出
 * `amount_cny` / `revision` / `deleted_at` / `receipts` 等**只读字段**。本模块
 * 只在返回方向 pick 出共享 `Expense` 认识的字段；请求方向**白名单**只发服务端
 * schema 认识的字段（`.strict`，多一个就 400）。
 */

import { downloadBlob, request, uploadMultipart } from './client';
import type { Expense } from '@tripatlas/ui/online';
import { COST_CATEGORIES } from '@tripatlas/core/constants';
import type {
  ExpenseCategory,
  PaymentMethod,
  SplitMode,
  UnitBasis,
} from '@tripatlas/core/types';

/** 账单查询参数。 */
export interface ExpenseQuery {
  /** 起始日期（含）。 */
  from?: string;
  /** 结束日期（含）。 */
  to?: string;
  /** 阶段 id。 */
  phase?: string;
  /** 费用类别。 */
  category?: string;
  /** 支付方式。 */
  method?: string;
  /** 成员 id。 */
  member?: string;
  /** 页码。 */
  page?: number;
  /** 每页条数（1–200）。 */
  pageSize?: number;
}

/** 汇总分组维度。 */
export type ExpenseSummaryGroup = 'day' | 'phase' | 'category' | 'method';

/** 票据。 */
export interface Receipt {
  /** 票据 id。 */
  id: string;
  /** 所属计划 id。 */
  plan_id?: string;
  /** 所属账单 id。 */
  expense_id: string;
  /** 原始文件名（附件模型）。 */
  file_name?: string;
  /** 文件类型。 */
  mime?: string;
  /** 文件大小（字节）。 */
  size_bytes?: number;
  /** 内容 SHA-256（附件模型）。 */
  sha256?: string;
  /** 票据访问路径（**绝不进入分享页**）。 */
  url?: string;
  /** 上传时间。 */
  created_at?: string;
}

/** 结算结果。 */
export interface SettlementResponse {
  balances: Array<{ member_id: string; due: number; paid: number; net: number }>;
  transfers: Array<{ from: string; to: string; amount: number }>;
  /** 团队总额（participant 的响应中**不存在**该字段）。 */
  team_total?: number;
}

/** 个人账务视图。 */
export interface MyExpenseResponse {
  balances: SettlementResponse['balances'];
  my_expenses: Expense[];
  to_pay: number;
  to_receive: number;
}

/** 服务端账单视图（wire 形状）。 */
interface ExpenseView {
  id: string;
  plan_id: string;
  occurred_on: string;
  phase_id: string | null;
  phase_auto: boolean;
  category: string;
  payment_method: string;
  payer_id: string;
  amount: number;
  amount_cny: number;
  currency: string;
  fx_rate: number | null;
  unit_basis: string;
  unit_price: number | null;
  quantity: number | null;
  split_mode: string;
  participants: string[];
  shares: Record<string, number>;
  note: string | null;
  receipts: string[];
  related_expense_id: string | null;
  budget_item_id?: string | null;
  node_key?: string | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/* ── 枚举收窄（不使用 `as` 硬转） ───────────────────────────────── */

/** 支付方式白名单。 */
const PAYMENT_METHODS: ReadonlySet<string> = new Set([
  '未指定',
  '现金',
  '微信',
  '支付宝',
  '银行卡',
  '信用卡',
  '平台代付',
]);

/** 分摊方式白名单。 */
const SPLIT_MODES: ReadonlySet<string> = new Set(['equal', 'by_amount', 'by_ratio', 'exclude_all']);

/** 口径标记白名单。 */
const UNIT_BASES: ReadonlySet<string> = new Set(['per_person', 'per_group', 'per_item']);

/** 收窄费用类别（合法类别直接取用，未知值退化为「其他」）。 */
function toCategory(value: unknown): ExpenseCategory {
  return typeof value === 'string' && (COST_CATEGORIES as readonly string[]).includes(value)
    ? (value as ExpenseCategory)
    : '其他';
}

/** 收窄支付方式（未知值退化为「未指定」）。 */
function toPaymentMethod(value: unknown): PaymentMethod {
  return typeof value === 'string' && PAYMENT_METHODS.has(value)
    ? (value as PaymentMethod)
    : '未指定';
}

/** 收窄分摊方式（未知值退化为均分）。 */
function toSplitMode(value: unknown): SplitMode {
  return typeof value === 'string' && SPLIT_MODES.has(value) ? (value as SplitMode) : 'equal';
}

/** 收窄口径标记（未知值退化为整组计价）。 */
function toUnitBasis(value: unknown): UnitBasis {
  return typeof value === 'string' && UNIT_BASES.has(value) ? (value as UnitBasis) : 'per_group';
}

/**
 * 服务端账单视图 → 共享 `Expense`（只 pick 共享类型认识的字段）。
 *
 * @param view 服务端 `ExpenseView`。
 */
export function fromExpenseWire(view: ExpenseView): Expense {
  const expense: Expense = {
    id: view.id,
    occurred_on: view.occurred_on,
    phase_auto: view.phase_auto,
    category: toCategory(view.category),
    payment_method: toPaymentMethod(view.payment_method),
    payer_id: view.payer_id,
    amount: view.amount,
    amount_cny: view.amount_cny,
    currency: view.currency,
    unit_basis: toUnitBasis(view.unit_basis),
    split_mode: toSplitMode(view.split_mode),
    participants: view.participants,
    shares: view.shares,
  };
  if (typeof view.phase_id === 'string') expense.phase_id = view.phase_id;
  if (typeof view.fx_rate === 'number') expense.fx_rate = view.fx_rate;
  if (typeof view.unit_price === 'number') expense.unit_price = view.unit_price;
  if (typeof view.quantity === 'number') expense.quantity = view.quantity;
  if (typeof view.note === 'string') expense.note = view.note;
  if (typeof view.created_at === 'string') expense.created_at = view.created_at;
  if (Array.isArray(view.receipts)) expense.receipts = view.receipts;
  if (typeof view.related_expense_id === 'string') expense.related_expense_id = view.related_expense_id;
  if (typeof view.budget_item_id === 'string') expense.budget_item_id = view.budget_item_id;
  if (typeof view.node_key === 'string') expense.node_key = view.node_key;
  return expense;
}

/** 命令层返回的账单修订值（camelCase，金额单位分，小数以十进制字符串传递）。 */
export interface ExpenseRevisionCommandValue {
  occurredOn: string;
  phaseId?: string | null;
  phaseAuto: boolean;
  category: string;
  paymentMethod: string;
  payerId: string;
  amountCents: number;
  amountCnyCents: number;
  currency: string;
  fxRate: string | null;
  unitBasis: string;
  unitPriceCents: number | null;
  quantity: string | null;
  splitMode: string;
  participants: string[];
  shares: Record<string, number>;
  note: string | null;
  attachmentIds?: string[];
  relatedExpenseId: string | null;
  budgetItemId: string | null;
  nodeKey: string | null;
  createdAt: string;
}

/** 命令层账单修订值 → 共享 `Expense`。 */
export function fromExpenseRevision(
  planId: string,
  expenseId: string,
  revision: ExpenseRevisionCommandValue,
): Expense {
  const fxRate = revision.fxRate === null ? null : Number(revision.fxRate);
  const quantity = revision.quantity === null ? null : Number(revision.quantity);
  return fromExpenseWire({
    id: expenseId,
    plan_id: planId,
    occurred_on: revision.occurredOn,
    phase_id: revision.phaseId ?? null,
    phase_auto: revision.phaseAuto,
    category: revision.category,
    payment_method: revision.paymentMethod,
    payer_id: revision.payerId,
    amount: revision.amountCents,
    amount_cny: revision.amountCnyCents,
    currency: revision.currency,
    fx_rate: typeof fxRate === 'number' && Number.isFinite(fxRate) ? fxRate : null,
    unit_basis: revision.unitBasis,
    unit_price: revision.unitPriceCents,
    quantity: typeof quantity === 'number' && Number.isFinite(quantity) ? quantity : null,
    split_mode: revision.splitMode,
    participants: revision.participants,
    shares: revision.shares,
    note: revision.note,
    receipts: revision.attachmentIds ?? [],
    related_expense_id: revision.relatedExpenseId,
    budget_item_id: revision.budgetItemId,
    node_key: revision.nodeKey,
    revision: 0,
    deleted_at: null,
    created_at: revision.createdAt,
    updated_at: revision.createdAt,
  });
}

/** 账单 → `expense.create` 命令载荷（不含幂等键、只读字段与客户端生成的 id）。 */
export function toCreateExpenseCommandPayload(expense: Expense): Record<string, unknown> {
  const body = toCreateExpenseBody(expense, '');
  delete body['client_mutation_id'];
  if (expense.amount_cny !== undefined) body['amount_cny'] = expense.amount_cny;
  return body;
}

/** 账单整修订补丁 → `expense.update` 命令载荷（附带 expense_id）。 */
export function toUpdateExpenseCommandPayload(
  expenseId: string,
  patch: Partial<Expense>,
): Record<string, unknown> {
  const body = toUpdateExpenseBody(patch);
  body['expense_id'] = expenseId;
  if (patch.amount_cny !== undefined) body['amount_cny'] = patch.amount_cny;
  return body;
}

/**
 * 账单 → 服务端创建请求体（**白名单**：剥掉只读字段）。
 *
 * 剥掉的字段：`id` / `plan_id` / `receipts` / `revision` / `deleted_at` /
 * `amount_cny` / `created_at` / `updated_at` —— 这些服务端自行管理或不认识，
 * 带上会被 `.strict` 直接 400。
 *
 * @param expense 账单（共享 DTO）。
 * @param clientMutationId 幂等键。
 */
export function toCreateExpenseBody(
  expense: Expense,
  clientMutationId: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    occurred_on: expense.occurred_on,
    category: expense.category,
    payment_method: expense.payment_method,
    payer_id: expense.payer_id,
    amount: expense.amount,
    unit_basis: expense.unit_basis,
    split_mode: expense.split_mode,
    participants: expense.participants,
    shares: expense.shares,
    client_mutation_id: clientMutationId,
  };
  if (expense.phase_id !== undefined) body['phase_id'] = expense.phase_id;
  body['phase_auto'] = expense.phase_auto;
  if (expense.currency !== undefined) body['currency'] = expense.currency;
  if (expense.fx_rate !== undefined) body['fx_rate'] = expense.fx_rate;
  if (expense.unit_price !== undefined) body['unit_price'] = expense.unit_price;
  if (expense.quantity !== undefined) body['quantity'] = expense.quantity;
  if (expense.note !== undefined) body['note'] = expense.note;
  if (expense.related_expense_id !== undefined) body['related_expense_id'] = expense.related_expense_id;
  if (expense.budget_item_id !== undefined) body['budget_item_id'] = expense.budget_item_id;
  if (expense.node_key !== undefined) body['node_key'] = expense.node_key;
  return body;
}

/**
 * 账单补丁 → 服务端更新请求体（白名单，只发出现的字段）。
 *
 * @param patch 部分账单字段。
 */
export function toUpdateExpenseBody(patch: Partial<Expense>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (patch.occurred_on !== undefined) body['occurred_on'] = patch.occurred_on;
  if (patch.phase_id !== undefined) body['phase_id'] = patch.phase_id;
  if (patch.phase_auto !== undefined) body['phase_auto'] = patch.phase_auto;
  if (patch.category !== undefined) body['category'] = patch.category;
  if (patch.payment_method !== undefined) body['payment_method'] = patch.payment_method;
  if (patch.payer_id !== undefined) body['payer_id'] = patch.payer_id;
  if (patch.amount !== undefined) body['amount'] = patch.amount;
  if (patch.currency !== undefined) body['currency'] = patch.currency;
  if (patch.fx_rate !== undefined) body['fx_rate'] = patch.fx_rate;
  if (patch.unit_basis !== undefined) body['unit_basis'] = patch.unit_basis;
  if (patch.unit_price !== undefined) body['unit_price'] = patch.unit_price;
  if (patch.quantity !== undefined) body['quantity'] = patch.quantity;
  if (patch.split_mode !== undefined) body['split_mode'] = patch.split_mode;
  if (patch.participants !== undefined) body['participants'] = patch.participants;
  if (patch.shares !== undefined) body['shares'] = patch.shares;
  if (patch.note !== undefined) body['note'] = patch.note;
  if (patch.related_expense_id !== undefined) body['related_expense_id'] = patch.related_expense_id;
  if (patch.budget_item_id !== undefined) body['budget_item_id'] = patch.budget_item_id;
  if (patch.node_key !== undefined) body['node_key'] = patch.node_key;
  return body;
}

/** 账单接口 + 票据接口。 */
export const expenseApi = {
  /** 列出账单（服务端按角色裁剪）。 */
  list: (planId: string, query: ExpenseQuery = {}) =>
    request<ExpenseView[]>(`/api/plans/${encodeURIComponent(planId)}/expenses`, {
      query: query as Record<string, string | number | undefined>,
    }).then((rows) => (Array.isArray(rows) ? rows.map(fromExpenseWire) : [])),
  /** 新增账单（幂等键）。 */
  create: (planId: string, expense: Expense, clientMutationId: string) =>
    request<ExpenseView>(`/api/plans/${encodeURIComponent(planId)}/expenses`, {
      method: 'POST',
      body: toCreateExpenseBody(expense, clientMutationId),
    }).then(fromExpenseWire),
  /** 更新账单（participant 只能改自己付款的）。 */
  update: (planId: string, expenseId: string, patch: Partial<Expense>) =>
    request<ExpenseView>(
      `/api/plans/${encodeURIComponent(planId)}/expenses/${encodeURIComponent(expenseId)}`,
      { method: 'PATCH', body: toUpdateExpenseBody(patch) },
    ).then(fromExpenseWire),
  /** 软删除账单（可由有权限的成员恢复）。 */
  remove: (planId: string, expenseId: string) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/expenses/${encodeURIComponent(expenseId)}`,
      { method: 'DELETE' },
    ),
  /** 恢复账单。 */
  restore: (planId: string, expenseId: string) =>
    request<ExpenseView>(
      `/api/plans/${encodeURIComponent(planId)}/expenses/${encodeURIComponent(expenseId)}/restore`,
      { method: 'POST' },
    ).then(fromExpenseWire),
  /** 汇总（participant 只能 `group=day` 且仅自己的）。 */
  summary: (planId: string, group: ExpenseSummaryGroup) =>
    request<{ groups: unknown[] }>(
      `/api/plans/${encodeURIComponent(planId)}/expenses/summary`,
      { query: { group } },
    ),
  /** 结算清单（participant 只能拿到自己的 balance）。 */
  settlement: (planId: string) =>
    request<SettlementResponse>(`/api/plans/${encodeURIComponent(planId)}/settlement`),
  /** 我的账务视图。 */
  mine: (planId: string) =>
    request<MyExpenseResponse>(`/api/plans/${encodeURIComponent(planId)}/expenses/mine`),
  /** 上传票据（multipart，≤5MB，≤3 张/笔）。 */
  uploadReceipt: (planId: string, expenseId: string, files: File[]) => {
    const form = new FormData();
    form.append('expense_id', expenseId);
    for (const file of files) form.append('files', file);
    return uploadMultipart<Receipt[]>(`/api/plans/${encodeURIComponent(planId)}/receipts`, form);
  },
  /** 删除未绑定计划的票据（软删除并重算账单票据投影）。 */
  deleteReceipt: (planId: string, receiptId: string) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/receipts/${encodeURIComponent(receiptId)}`,
      { method: 'DELETE' },
    ),
  /** 读取票据二进制流（**需登录**；分享永不返回票据 URL）。 */
  receiptUrl: (receiptId: string) => `/api/receipts/${encodeURIComponent(receiptId)}`,
  /** 下载票据（携带登录凭证）。 */
  downloadReceipt: (receiptId: string) => downloadBlob(`/api/receipts/${encodeURIComponent(receiptId)}`),
};
