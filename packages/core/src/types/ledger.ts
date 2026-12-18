/**
 * 记账域类型（Ledger Domain）
 * ---------------------------------------------------------------
 * 本文件描述**记账**数据，与行程域（`./trip.ts`）是**不同的数据域**：
 * - 导入 AI 产出的 HTML **只覆盖行程域**，账单永远不受导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））；
 * - 预算估算（`BudgetItem`，行程域）与实际支出（`Expense`，记账域）**绝不合并**。
 *
 * 金额单位：账单一律以**整数「分」**存储与运算（禁止浮点金额）。
 */

/** 计划内成员角色（成员 Member）。**不含平台级角色**；`viewer` 为分享访客，不建 Member 记录。 */
export type MemberRole = 'owner' | 'admin' | 'participant';

/** 成员联系方式类型（仅 owner 可见，成员 Member）。 */
export type MemberContact = 'phone' | 'email' | 'none';

/** 成员状态（成员 Member）。 */
export type MemberStatus = 'active' | 'exited';

import type { CostCategory } from './trip.js';

/** 费用类别（账单 Expense，与预算共用 `CostCategory` 口径）。 */
export type ExpenseCategory = CostCategory;

/** 支付方式（账单 Expense）。 */
/**
 * 支付方式。
 *
 * `未指定` 表示「记这笔账时没填支付方式」—— 与「现金」是两件事：
 * 前者是**未知**，后者是**已知用现金**。统计时不要把它们合并。
 */
export type PaymentMethod =
  | '未指定'
  | '现金'
  | '微信'
  | '支付宝'
  | '银行卡'
  | '信用卡'
  | '平台代付';

/** 分摊方式（账单 Expense）。 */
export type SplitMode = 'equal' | 'by_amount' | 'by_ratio' | 'exclude_all';

/**
 * 口径标记。与 `BudgetItem.count_basis` **同名同义**（账单 Expense）。
 * - `per_person`：单价 × 参与人数
 * - `per_group`：整组/整间计价，不随人数翻倍
 * - `per_item`：按件计价
 */
export type UnitBasis = 'per_person' | 'per_group' | 'per_item';

/**
 * 成员（Member）。
 * 描述的是**计划内**关系；平台级角色（`platform_role`）属于 User，与本实体无关。
 */
export interface Member {
  /** 唯一标识。 */
  id: string;
  /** 关联的平台用户 id。同一用户在不同 Plan 中是不同的 Member 记录。 */
  user_id: string;
  /** 所属计划 id。 */
  plan_id: string;
  /** 在该计划内的展示名。 */
  display_name: string;
  /** 计划内角色。 */
  role: MemberRole;
  /** 头像。 */
  avatar?: string;
  /** 联系方式类型，仅 owner 可见。 */
  contact: MemberContact;
  /** 加入时间（用于"加入后账单不追溯"规则）。 */
  joined_at: string;
  /** 成员状态。 */
  status: MemberStatus;
  /** 匿名成员标记（旧数据或离线成员可缺省为 false）。 */
  is_anonymous?: boolean;
  /** 团队排序序号（旧数据可缺省）。 */
  seq?: number;
}

/**
 * 账单（Expense）。
 * `amount` 是该笔**总额**（单位：分；退款用负数）。
 */
export interface Expense {
  /** 唯一标识。 */
  id: string;
  /** 发生日期（YYYY-MM-DD）。 */
  occurred_on: string;
  /** 创建时间（ISO 8601；服务端只读字段，本地旧数据可缺省）。 */
  created_at?: string;
  /** 阶段归属（可手动覆盖推导值）。 */
  phase_id?: string;
  /** 是否为自动推导（手动覆盖后为 false）。 */
  phase_auto: boolean;
  /** 费用类别。 */
  category: ExpenseCategory;
  /** 支付方式。 */
  payment_method: PaymentMethod;
  /** 付款人（成员 id）。 */
  payer_id: string;
  /** 该笔总额，单位：分。 */
  amount: number;
  /** 折算为人民币后的总额，单位：分；服务端返回时必填，本地离线数据可缺省。 */
  amount_cny?: number;
  /** 币种，默认 CNY。 */
  currency: string;
  /** 外币汇率快照（1 外币 = N CNY）。 */
  fx_rate?: number;
  /** 口径标记。 */
  unit_basis: UnitBasis;
  /** 按人/按件时的单价，单位：分。 */
  unit_price?: number;
  /** 按人时的参与人数、按件时的件数。 */
  quantity?: number;
  /** 分摊方式。 */
  split_mode: SplitMode;
  /** 参与分摊者（含每人份额快照 `shares`）。 */
  participants: string[];
  /** 成员 id → 该人份额（**存储快照**，单位：分）。 */
  shares: Record<string, number>;
  /** 备注。 */
  note?: string;
  /** 票据。 */
  receipts?: string[];
  /** 关联退款单的原账单 id。 */
  related_expense_id?: string;
  /** 关联的预算项 id（`BudgetItem.id`，行程当前版本内解析；找不到时按未关联处理；null = 明确不关联）。 */
  budget_item_id?: string | null;
  /** 关联的行程节点 key（节点级「记一笔」写入当前节点 key）。 */
  node_key?: string | null;
}

/** 分享链接（ShareLink）。 */
export interface ShareLink {
  /** 链接标识。 */
  id: string;
  /** 凭证。 */
  token: string;
  /** 所属计划 id。 */
  plan_id: string;
  /** 是否包含预算估算（默认 true，标注"非实际支出"）。 */
  include_budget: boolean;
  /** 是否显示同行人名单（默认 false）。 */
  show_members: boolean;
  /** 是否包含备注（默认 true，但不做个人信息识别）。 */
  include_notes: boolean;
  /** 过期时间；空 = 永久。 */
  expires_at?: string;
  /** 访问密码（存哈希）。 */
  password_hash?: string;
  /** 访问次数限制。 */
  max_views?: number;
  /** 访问次数计数。 */
  view_count?: number;
  /** 是否已撤销。 */
  revoked: boolean;
  /** 创建者成员 id。 */
  created_by: string;
}

/** 结算转账建议（平台仓根 README 的「核心口径」章节（结算算法口径）中的第 5 步）。 */
export interface SettlementTransfer {
  /** 付款方成员 id（净额 < 0）。 */
  from: string;
  /** 收款方成员 id（净额 > 0）。 */
  to: string;
  /** 转账金额，单位：分。 */
  amount: number;
}

/** 结算结果（平台仓根 README 的「核心口径」章节（结算算法口径））。 */
export interface Settlement {
  /** 每人应付（Σ 其份额），单位：分。 */
  due: Record<string, number>;
  /** 每人已付（Σ 其作为付款人的账单总额），单位：分。 */
  paid: Record<string, number>;
  /** 每人净额 = paid − due；> 0 应收，< 0 应付，= 0 已结清。单位：分。 */
  net: Record<string, number>;
  /** 最少转账建议（贪心净额抵消）。 */
  transfers: SettlementTransfer[];
  /** 自检：Σ net 必须为 0。 */
  balanced: boolean;
}

/**
 * 双人均口径统计（上传 HTML 与 App 数据的双向同步（谁是真源） / 记账口径）。
 *
 * - `team_per_capita`：**团队人均** = 团队总额 ÷ 团队成员数（含未参与分摊的私有支出）
 * - `share_per_capita`：**分摊口径人均** = Σ 每人份额 ÷ 团队成员数
 * - 有排除成员时二者不等，两个值都要能算出来。
 */
export interface PersonalStats {
  /** 团队成员数 N。 */
  member_count: number;
  /** 团队总额，单位：分。 */
  team_total: number;
  /** 团队人均 = 团队总额 ÷ N，单位：分。 */
  team_per_capita: number;
  /** 分摊口径份额总额，单位：分。 */
  share_total: number;
  /** 分摊口径人均 = Σ 每人份额 ÷ N，单位：分。 */
  share_per_capita: number;
  /** 两者是否相等（无排除成员时为 true）。 */
  same: boolean;
}
