/**
 * 同步域仓储：幂等键记录与按游标增量查询。
 */
import type { Database, Row } from '../../db/driver/types.js';
import type { SyncCursor, SyncEntity } from '@tripatlas/core/sync';
import { nowIso } from '../../lib/ids.js';

/** 单次 pull 最多返回的变更数。 */
export const SYNC_PULL_LIMIT = 500;

/** 同步变更项。 */
export interface SyncChange {
  entity: SyncEntity;
  id: string;
  op: 'upsert' | 'delete';
  rev: number;
  updated_at: string;
  payload: Record<string, unknown>;
}

/** 同步仓储。 */
export class SyncRepository {
  constructor(private readonly db: Database) {}

  /** 查询幂等键归属用户；不存在返回 null。 */
  async findMutationOwner(clientMutationId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM sync_mutations WHERE client_mutation_id = ?',
      [clientMutationId],
    );
    if (rows.length === 0) return null;
    return String(rows[0]?.['user_id'] ?? '');
  }

  /**
   * 占用幂等键。主键冲突返回 false，由调用方回查归属。
   * 必须与业务写入处于同一事务，业务失败时随事务回滚，客户端才能安全重试。
   */
  async claimMutation(clientMutationId: string, userId: string, planId: string | null): Promise<boolean> {
    try {
      await this.db.exec(
        'INSERT INTO sync_mutations (client_mutation_id, user_id, plan_id, applied_at, result_id) VALUES (?, ?, ?, ?, NULL)',
        [clientMutationId, userId, planId, nowIso()],
      );
      return true;
    } catch {
      return false;
    }
  }

  /** 写入首次应用产生的结果 id。 */
  async setMutationResult(clientMutationId: string, resultId: string): Promise<void> {
    await this.db.exec('UPDATE sync_mutations SET result_id = ? WHERE client_mutation_id = ?', [
      resultId,
      clientMutationId,
    ]);
  }

  private keysetClause(
    entity: SyncEntity,
    cursor: SyncCursor | null,
    params: Array<string | number>,
  ): string {
    if (!cursor) return '';
    const entityAfterCursor = (entity === 'expense' ? 1 : 0) > (cursor.entity === 'expense' ? 1 : 0);
    params.push(cursor.updated_at, cursor.updated_at, cursor.id);
    const alias = entity === 'plan' ? 'p' : 'e';
    return `AND (${alias}.updated_at > ? OR (${alias}.updated_at = ? AND ${alias}.id ${entityAfterCursor ? '>=' : '>'} ?))`;
  }

  /** 拉取游标之后的计划变更（仅用户参与的计划）。 */
  async pullPlansSince(
    userId: string,
    cursor: SyncCursor | null,
    limit: number,
    planId?: string,
  ): Promise<SyncChange[]> {
    const params: Array<string | number> = [userId];
    let planFilter = '';
    if (planId) {
      planFilter = 'AND p.id = ?';
      params.push(planId);
    }
    const keyset = this.keysetClause('plan', cursor, params);
    params.push(limit);
    const { rows } = await this.db.query<Row>(
      `SELECT p.id, p.name, p.subtitle, p.origin, p.destinations_json, p.headcount, p.start_date,
              p.end_date, p.days, p.budget_low_cents, p.budget_high_cents, p.currency, p.roles_json,
              p.preferences_json, p.must_visit_json, p.avoid_json, p.special_needs, p.notes,
              p.active_version_id, p.status, p.revision, p.updated_at
         FROM plans p
         JOIN plan_members m ON m.plan_id = p.id AND m.status = 'active'
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id AND a.user_id = ?
        WHERE 1 = 1 ${planFilter} ${keyset}
        ORDER BY p.updated_at ASC, p.id ASC
        LIMIT ?`,
      params,
    );
    return rows.map((row) => ({
      entity: 'plan' as const,
      id: String(row['id']),
      op: 'upsert' as const,
      rev: Number(row['revision'] ?? 0),
      updated_at: String(row['updated_at']),
      payload: row,
    }));
  }

  /** 拉取游标之后的账单变更（仅用户参与的计划）。 */
  async pullExpensesSince(
    userId: string,
    cursor: SyncCursor | null,
    limit: number,
    planId?: string,
  ): Promise<SyncChange[]> {
    const params: Array<string | number> = [userId];
    let planFilter = '';
    if (planId) {
      planFilter = 'AND e.plan_id = ?';
      params.push(planId);
    }
    const keyset = this.keysetClause('expense', cursor, params);
    params.push(limit);
    const { rows } = await this.db.query<Row>(
      `SELECT e.* FROM expenses e
         JOIN plan_members m ON m.plan_id = e.plan_id AND m.status = 'active'
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id AND a.user_id = ?
        WHERE 1 = 1 ${planFilter} ${keyset}
        ORDER BY e.updated_at ASC, e.id ASC
        LIMIT ?`,
      params,
    );
    return rows.map((row) => ({
      entity: 'expense' as const,
      id: String(row['id']),
      op: row['deleted_at'] ? ('delete' as const) : ('upsert' as const),
      rev: Number(row['revision'] ?? 0),
      updated_at: String(row['updated_at']),
      payload: row,
    }));
  }
}
