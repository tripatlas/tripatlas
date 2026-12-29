/**
 * 记账域仓储（账单）。
 *
 * 【金额口径】一律整数「分」；`fx_rate` 为快照比例。
 * 【时间口径】一律 ISO 8601 UTC 文本（`occurred_on` 为 YYYY-MM-DD）。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { chunkValues } from '../../lib/batch.js';
import { nowIso } from '../../lib/ids.js';

/** 账单行。 */
export interface ExpenseRow extends Row {
  id: string;
  plan_id: string;
  occurred_on: string;
  phase_id: string | null;
  phase_auto: number;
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
  participants_json: string;
  shares_json: string;
  note: string | null;
  receipts_json: string | null;
  related_expense_id: string | null;
  budget_item_id: string | null;
  node_key: string | null;
  revision: number;
  field_versions_json: string;
  sync_conflict: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 账单列表筛选条件。 */
export interface ExpenseFilters {
  from?: string | undefined;
  to?: string | undefined;
  phase?: string | undefined;
  category?: string | undefined;
  method?: string | undefined;
  member?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

/** 账单仓储。 */
export class ExpenseRepository {
  constructor(private readonly db: Database) {}

  /**
   * participant 视野的 SQL 谓词：「本人付款 或 本人参与」。
   *
   * 列表、单计划合计与批量合计都复用此行级范围，
   * 避免多处 `LIKE "%id%"` 写法漂移（AGENTS §8「同一能力只允许一处实现」）。
   *
   * @param memberExpr 当前成员 id 的 SQL 表达式（一个占位符 `?` 或列引用）。
   * @returns 可直接并入 WHERE 的条件；`?` 表达式会出现两次，调用方需传两次成员 id。
   */
  private participantScope(memberExpr: string): string {
    const member = `CAST(${memberExpr} AS TEXT)`;
    return `(payer_id = ${member} OR participants_json LIKE '%"' || ${member} || '"%')`;
  }

  /** 列出计划账单（可按付款人/参与人过滤）。 */
  async listByPlan(
    planId: string,
    filters: ExpenseFilters,
    restrictedMemberId?: string,
  ): Promise<ExpenseRow[]> {
    // 并发冲突未解决的账单已从正常读模型隔离：列表、汇总、结算都不展示，也不计入金额。
    const where: string[] = ['plan_id = ?', 'deleted_at IS NULL', 'sync_conflict = 0'];
    const params: (string | number | null)[] = [planId];

    if (filters.from) {
      where.push('occurred_on >= ?');
      params.push(filters.from);
    }
    if (filters.to) {
      where.push('occurred_on <= ?');
      params.push(filters.to);
    }
    if (filters.phase !== undefined) {
      where.push('phase_id = ?');
      params.push(filters.phase);
    }
    if (filters.category) {
      where.push('category = ?');
      params.push(filters.category);
    }
    if (filters.method) {
      if (restrictedMemberId === undefined) {
        where.push('payment_method = ?');
        params.push(filters.method);
      } else {
        // 他人付款摘要没有可见的支付方式，不能通过查询还原实际字段。
        where.push('payer_id = ? AND payment_method = ?');
        params.push(restrictedMemberId, filters.method);
      }
    }
    if (filters.member) {
      // 受限视角只可按本人筛到他人付款的摘要，不能探测同一账单还有谁参与。
      if (restrictedMemberId !== undefined && filters.member !== restrictedMemberId) {
        where.push('payer_id = ?');
        params.push(restrictedMemberId);
      }
      where.push(this.participantScope('?'));
      params.push(filters.member, filters.member);
    }

    // 【角色裁剪】participant 只看「自己付款 或 自己参与」的账单（服务端接口清单）。
    if (restrictedMemberId !== undefined) {
      where.push(this.participantScope('?'));
      params.push(restrictedMemberId, restrictedMemberId);
      // 个人支出即使历史记录保留了参与人，也只属于付款人。
      where.push("(payer_id = ? OR split_mode <> 'exclude_all')");
      params.push(restrictedMemberId);
    }

    const page = Math.max(1, filters.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters.pageSize ?? 100));

    const { rows } = await this.db.query<ExpenseRow>(
      `SELECT * FROM expenses
        WHERE ${where.join(' AND ')}
        ORDER BY occurred_on DESC, created_at DESC, id ASC
        LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    return rows;
  }

  /** 列出计划全部未删除账单（结算 / 汇总用，不分页）。 */
  async listAllByPlan(planId: string): Promise<ExpenseRow[]> {
    const { rows } = await this.db.query<ExpenseRow>(
      'SELECT * FROM expenses WHERE plan_id = ? AND deleted_at IS NULL AND sync_conflict = 0 ORDER BY occurred_on ASC, id ASC',
      [planId],
    );
    return rows;
  }

  /** 同一次读取判定账本是否完整；生命周期冲突可能隔离已标记删除的行。 */
  async listSettlementByPlan(planId: string): Promise<{ records: ExpenseRow[]; complete: boolean }> {
    const { rows } = await this.db.query<ExpenseRow>(
      'SELECT * FROM expenses WHERE plan_id = ? AND (deleted_at IS NULL OR sync_conflict <> 0) ORDER BY occurred_on ASC, id ASC',
      [planId],
    );
    const records = rows.filter((row) => Number(row.sync_conflict) === 0);
    return { records, complete: records.length === rows.length };
  }

  /** 按 id 查账单。 */
  async findByPlanAndId(planId: string, expenseId: string): Promise<ExpenseRow | undefined> {
    const { rows } = await this.db.query<ExpenseRow>('SELECT * FROM expenses WHERE plan_id = ? AND id = ?', [
      planId,
      expenseId,
    ]);
    return rows[0];
  }

  /** 插入账单。 */
  async create(input: {
    id: string;
    planId: string;
    occurredOn: string;
    phaseId: string | null;
    phaseAuto: boolean;
    category: string;
    paymentMethod: string;
    payerId: string;
    amount: number;
    amountCny: number;
    currency: string;
    fxRate: number | null;
    unitBasis: string;
    unitPrice: number | null;
    quantity: number | null;
    splitMode: string;
    participants: string[];
    shares: Record<string, number>;
    note: string | null;
    receipts: string[];
    relatedExpenseId: string | null;
    budgetItemId: string | null;
    nodeKey: string | null;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO expenses (id, plan_id, occurred_on, phase_id, phase_auto, category, payment_method,
                            payer_id, amount, amount_cny, currency, fx_rate, unit_basis, unit_price,
                            quantity, split_mode, participants_json, shares_json, note, receipts_json,
                            related_expense_id, budget_item_id, node_key, revision, field_versions_json,
                            created_at, updated_at, sync_conflict)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?, 0)`,
      [
        input.id,
        input.planId,
        input.occurredOn,
        input.phaseId,
        input.phaseAuto ? 1 : 0,
        input.category,
        input.paymentMethod,
        input.payerId,
        input.amount,
        input.amountCny,
        input.currency,
        input.fxRate,
        input.unitBasis,
        input.unitPrice,
        input.quantity,
        input.splitMode,
        JSON.stringify(input.participants),
        JSON.stringify(input.shares),
        input.note,
        JSON.stringify(input.receipts),
        input.relatedExpenseId,
        input.budgetItemId,
        input.nodeKey,
        input.createdAt,
        input.createdAt,
      ],
    );
  }

  /** 更新账单（乐观锁 + 字段级版本）。 */
  async update(
    planId: string,
    expenseId: string,
    patch: Record<string, unknown>,
    expectedRevision: number | null,
  ): Promise<boolean> {
    const columns: Record<string, unknown> = {};
    const fieldVersions: Record<string, string> = {};
    const at = nowIso();

    const mapping: Record<string, string> = {
      occurred_on: 'occurred_on',
      phase_id: 'phase_id',
      category: 'category',
      payment_method: 'payment_method',
      payer_id: 'payer_id',
      amount: 'amount',
      amount_cny: 'amount_cny',
      currency: 'currency',
      fx_rate: 'fx_rate',
      unit_basis: 'unit_basis',
      unit_price: 'unit_price',
      quantity: 'quantity',
      split_mode: 'split_mode',
      note: 'note',
      related_expense_id: 'related_expense_id',
      budget_item_id: 'budget_item_id',
      node_key: 'node_key',
    };

    for (const [key, column] of Object.entries(mapping)) {
      if (patch[key] !== undefined) {
        columns[column] = patch[key];
        fieldVersions[key] = at;
      }
    }
    if (patch['participants'] !== undefined) {
      columns['participants_json'] = JSON.stringify(patch['participants']);
      fieldVersions['participants'] = at;
    }
    if (patch['shares'] !== undefined) {
      columns['shares_json'] = JSON.stringify(patch['shares']);
      fieldVersions['shares'] = at;
    }
    if (patch['ratios'] !== undefined) {
      fieldVersions['ratios'] = at;
    }
    if (patch['phase_auto'] !== undefined) {
      columns['phase_auto'] = patch['phase_auto'] ? 1 : 0;
      fieldVersions['phase_auto'] = at;
    }

    const keys = Object.keys(columns);
    if (keys.length === 0) return true;

    const assignments = [...keys, 'updated_at'].map((key) => `${key} = ?`).join(', ');
    const params: (string | number | null)[] = keys.map((key) => columns[key] as string | number | null);
    params.push(at);

    let sql = `UPDATE expenses SET ${assignments}, revision = revision + 1, sync_conflict = 0 WHERE plan_id = ? AND id = ? AND deleted_at IS NULL`;
    const full: (string | number | null)[] = [...params, planId, expenseId];
    if (expectedRevision !== null) {
      sql += ' AND revision = ?';
      full.push(expectedRevision);
    }
    const changed = await this.db.exec(sql, full);
    return changed > 0;
  }

  /** 合并字段级版本快照。 */
  async mergeFieldVersions(planId: string, expenseId: string, patch: Record<string, string>): Promise<void> {
    const { rows } = await this.db.query<{ field_versions_json: string }>(
      'SELECT field_versions_json FROM expenses WHERE plan_id = ? AND id = ?',
      [planId, expenseId],
    );
    const current = rows[0] ? (JSON.parse(rows[0].field_versions_json) as Record<string, string>) : {};
    await this.db.exec('UPDATE expenses SET field_versions_json = ? WHERE plan_id = ? AND id = ?', [
      JSON.stringify({ ...current, ...patch }),
      planId,
      expenseId,
    ]);
  }

  /** 软删除账单。 */
  async softDelete(planId: string, expenseId: string): Promise<boolean> {
    const changed = await this.db.exec(
      'UPDATE expenses SET deleted_at = ?, updated_at = ?, revision = revision + 1 WHERE plan_id = ? AND id = ? AND deleted_at IS NULL',
      [nowIso(), nowIso(), planId, expenseId],
    );
    return changed > 0;
  }

  /** 恢复账单。 */
  async restore(planId: string, expenseId: string): Promise<boolean> {
    const changed = await this.db.exec(
      'UPDATE expenses SET deleted_at = NULL, updated_at = ?, revision = revision + 1 WHERE plan_id = ? AND id = ? AND deleted_at IS NOT NULL',
      [nowIso(), planId, expenseId],
    );
    return changed > 0;
  }

  /** 统计计划账单数。 */
  async countByPlan(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM expenses WHERE plan_id = ? AND deleted_at IS NULL AND sync_conflict = 0',
      [planId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * 汇总计划未删除账单的金额合计（分，取账单域快照列 `amount`）。
   *
   * 【角色裁剪】传入 `restrictToMemberId` 时只累计「本人付款或本人参与」的账单，
   * 与 的 participant 视野一致 —— 列表页摘要不得把团队总额泄漏给 participant。
   * 谓词复用 `participantScope`，保证与 单一实现。
   *
   * @param planId 计划 id。
   * @param restrictToMemberId 需裁剪到的成员 id；`null` = 不裁剪（owner / admin）。
   */
  async totalCents(planId: string, restrictToMemberId: string | null): Promise<number> {
    const where: string[] = ['plan_id = ?', 'deleted_at IS NULL', 'sync_conflict = 0'];
    const params: (string | number | null)[] = [planId];
    if (restrictToMemberId !== null) {
      where.push(this.participantScope('?'));
      params.push(restrictToMemberId, restrictToMemberId);
    }
    const { rows } = await this.db.query<{ total: number | null }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE ${where.join(' AND ')}`,
      params,
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * 批量读取计划列表的费用合计；participant 计划只累计「本人付款或本人参与」的账单。
   *
   * 每项按 planId 去重（保留首次出现），按批构造作用域表后一次聚合。
   */
  async totalCentsByPlanScopes(
    scopes: readonly { planId: string; restrictToMemberId: string | null }[],
  ): Promise<Map<string, number>> {
    const uniqueScopes = new Map<string, { planId: string; restrictToMemberId: string | null }>();
    for (const scope of scopes) {
      if (!uniqueScopes.has(scope.planId)) uniqueScopes.set(scope.planId, scope);
    }
    const totals = new Map<string, number>();
    for (const batch of chunkValues([...uniqueScopes.values()])) {
      const scopeRows = batch
        .map(() => 'SELECT CAST(? AS TEXT) AS plan_id, CAST(? AS TEXT) AS member_id')
        .join(' UNION ALL ');
      const params = batch.flatMap((scope) => [scope.planId, scope.restrictToMemberId]);
      const { rows } = await this.db.query<{ plan_id: string; total: number | null }>(
        `SELECT e.plan_id AS plan_id,
                COALESCE(SUM(CASE WHEN s.member_id IS NULL OR ${this.participantScope('s.member_id')}
                                  THEN e.amount ELSE 0 END), 0) AS total
           FROM expenses e
           JOIN (${scopeRows}) s ON s.plan_id = e.plan_id
          WHERE e.deleted_at IS NULL AND e.sync_conflict = 0
          GROUP BY e.plan_id`,
        params,
      );
      for (const row of rows) totals.set(row.plan_id, Number(row.total ?? 0));
    }
    return totals;
  }

  /** 判断计划是否存在账单。 */
  async hasAny(planId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM expenses WHERE plan_id = ? AND deleted_at IS NULL AND sync_conflict = 0',
      [planId],
    );
    return Number(rows[0]?.total ?? 0) > 0;
  }
}
