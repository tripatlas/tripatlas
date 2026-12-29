/** 账单 / 票据 / 结算视图类型。 */
import type { Expense as ExpenseEntity } from '../types/index.js';

export type Expense = ExpenseEntity;

/** 账单查询参数。 */
export interface ExpenseQuery {
  from?: string;
  to?: string;
  phase?: string;
  category?: string;
  method?: string;
  member?: string;
  page?: number;
  pageSize?: number;
}

/** 汇总分组维度。 */
export type ExpenseSummaryGroup = 'day' | 'phase' | 'category' | 'method';

/** 票据。 */
export interface Receipt {
  id: string;
  plan_id?: string;
  expense_id: string;
  mime?: string;
  size_bytes?: number;
  url?: string;
  created_at?: string;
}

/** 结算结果。 */
export interface SettlementResponse {
  /** 已包含全部未删除账单；存在同步冲突隔离账单时为 false。 */
  complete: boolean;
  /** 参与结算的每笔账单及整本均有效、守恒。 */
  balanced: boolean;
  balances: Array<{ member_id: string; due: number; paid: number; net: number }>;
  transfers: Array<{ from: string; to: string; amount: number }>;
  /** 参与结算的共同支出总额（分）；受限成员不可见。 */
  team_total?: number;
}

/** 个人账务视图。 */
export interface MyExpenseResponse {
  balances: SettlementResponse['balances'][number];
  my_expenses: ExpenseEntity[];
  /** 结算输入整体是否有效且对平；无效时 balances 仅为诊断，不代表个人已结清。 */
  balanced: boolean;
  /** 已包含全部未删除账单；存在同步冲突隔离账单时为 false。 */
  complete: boolean;
  to_pay: number;
  to_receive: number;
}
