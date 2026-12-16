/** 账单 / 票据 / 结算视图类型。 */
import type { Expense as ExpenseEntity } from '@tripatlas/shared/types';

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
  balances: Array<{ member_id: string; due: number; paid: number; net: number }>;
  transfers: Array<{ from: string; to: string; amount: number }>;
  team_total?: number;
}

/** 个人账务视图。 */
export interface MyExpenseResponse {
  balances: SettlementResponse['balances'];
  my_expenses: ExpenseEntity[];
  to_pay: number;
  to_receive: number;
}
