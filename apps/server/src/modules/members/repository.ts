/**
 * 成员域仓储（计划级角色）。
 *
 * 【与平台域正交，平台级角色与计划级角色分表正交】本表只承载「某个 Plan 内的成员关系」；
 * 超级管理员**不出现在任何旅行的成员列表**（平台级角色与计划级角色分表正交 的硬约束）。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { chunkUnique } from '../../lib/batch.js';

/** 成员行。 */
export interface MemberRow extends Row {
  plan_id: string;
  member_id: string;
  user_id: string | null;
  role: 'owner' | 'admin' | 'participant';
  display_name: string;
  avatar_url: string | null;
  contact_type: 'phone' | 'email' | 'none';
  contact_value: string | null;
  joined_at: string;
  seq: number;
  status: 'active' | 'left';
}

/**
 * 成员同步档案与账号链接的联结投影。
 *
 * `plan_members` 只保存同步档案与计划内角色；`plan_member_accounts` 保存账号链接与联系方式。
 * 两表以 `(plan_id, member_id)` 一一对应，查询时 LEFT JOIN 使匿名成员也能正常返回。
 */
const MEMBER_SELECT = `
  SELECT m.plan_id, m.member_id, a.user_id, m.role, m.display_name, m.avatar_url,
         COALESCE(a.contact_type, 'none') AS contact_type, a.contact_value,
         m.joined_at, m.seq, m.status
    FROM plan_members m
    LEFT JOIN plan_member_accounts a
      ON a.plan_id = m.plan_id AND a.member_id = m.member_id`;

/** 成员仓储。 */
export class MemberRepository {
  constructor(private readonly db: Database) {}

  /** 按计划 + 用户查成员（鉴权主路径）。 */
  async findByPlanAndUser(planId: string, userId: string): Promise<MemberRow | undefined> {
    const { rows } = await this.db.query<MemberRow>(
      `${MEMBER_SELECT}
        WHERE m.plan_id = ? AND a.user_id = ? AND m.status = 'active'`,
      [planId, userId],
    );
    return rows[0];
  }

  /** 按计划 + 成员 id 查成员。 */
  async findByPlanAndMember(planId: string, memberId: string): Promise<MemberRow | undefined> {
    const { rows } = await this.db.query<MemberRow>(
      `${MEMBER_SELECT}
        WHERE m.plan_id = ? AND m.member_id = ?`,
      [planId, memberId],
    );
    return rows[0];
  }

  /** 列出计划全部成员（按固定顺序 seq 升序）。 */
  async listByPlan(planId: string, includeLeft = false): Promise<MemberRow[]> {
    const { rows } = await this.db.query<MemberRow>(
      `${MEMBER_SELECT}
        WHERE m.plan_id = ? ${includeLeft ? '' : "AND m.status = 'active'"}
        ORDER BY m.seq ASC, m.member_id ASC`,
      [planId],
    );
    return rows;
  }

  /** 列出用户参与的全部计划成员关系（`/api/me` 用）。 */
  async listByUser(userId: string): Promise<MemberRow[]> {
    const { rows } = await this.db.query<MemberRow>(
      `${MEMBER_SELECT}
        WHERE a.user_id = ? AND m.status = 'active'
        ORDER BY m.plan_id ASC, m.seq ASC`,
      [userId],
    );
    return rows;
  }

  /** 统计计划的有效成员数。 */
  async countActive(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM plan_members WHERE plan_id = ? AND status = 'active'",
      [planId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** 批量统计计划的有效成员数（按批聚合，供计划列表摘要使用）。 */
  async countActiveByPlans(planIds: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const batch of chunkUnique(planIds)) {
      const placeholders = batch.map(() => '?').join(', ');
      const { rows } = await this.db.query<{ plan_id: string; total: number }>(
        `SELECT plan_id, COUNT(*) AS total FROM plan_members
          WHERE status = 'active' AND plan_id IN (${placeholders})
          GROUP BY plan_id`,
        batch,
      );
      for (const row of rows) counts.set(row.plan_id, Number(row.total ?? 0));
    }
    return counts;
  }

  /**
   * 锁定计划行（事务内串行化成员加入 / seq 分配）。
   *
   * SQLite 由 `BEGIN IMMEDIATE` 串行化；PostgreSQL 用无副作用的 `UPDATE` 获取行锁。
   *
   * @returns 计划是否存在且不在回收站。
   */
  async lockPlan(planId: string): Promise<boolean> {
    const changed = await this.db.exec(
      'UPDATE plans SET revision = revision WHERE id = ? AND deleted_at IS NULL',
      [planId],
    );
    return changed > 0;
  }

  /** 取下一个固定序号（余数分配的顺序来源）。 */
  async nextSeq(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ max_seq: number | null }>(
      'SELECT MAX(seq) AS max_seq FROM plan_members WHERE plan_id = ?',
      [planId],
    );
    return Number(rows[0]?.max_seq ?? 0) + 1;
  }

  /** 新增成员。 */
  async create(input: {
    planId: string;
    memberId: string;
    userId: string | null;
    role: 'owner' | 'admin' | 'participant';
    displayName: string;
    contactType: 'phone' | 'email' | 'none';
    contactValue: string | null;
    joinedAt: string;
    seq: number;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url,
                                 joined_at, seq, status)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 'active')`,
      [
        input.planId,
        input.memberId,
        input.role,
        input.displayName,
        input.joinedAt,
        input.seq,
      ],
    );
    await this.db.exec(
      `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
       VALUES (?, ?, ?, ?, ?)`,
      [input.planId, input.memberId, input.userId, input.contactType, input.contactValue],
    );
  }

  /** 修改成员角色。 */
  async updateRole(planId: string, memberId: string, role: 'owner' | 'admin' | 'participant'): Promise<void> {
    await this.db.exec('UPDATE plan_members SET role = ? WHERE plan_id = ? AND member_id = ?', [role, planId, memberId]);
  }

  /** 标记成员离开（软状态，保留历史以便「加入后不追溯」）。 */
  async markLeft(planId: string, memberId: string): Promise<void> {
    await this.db.exec("UPDATE plan_members SET status = 'left' WHERE plan_id = ? AND member_id = ?", [
      planId,
      memberId,
    ]);
  }

  /** 解除成员的账号链接（保留成员档案与账目引用，转为匿名成员）。 */
  async unlinkAccount(planId: string, memberId: string): Promise<void> {
    await this.db.exec(
      `UPDATE plan_member_accounts
          SET user_id = NULL, contact_type = 'none', contact_value = NULL
        WHERE plan_id = ? AND member_id = ?`,
      [planId, memberId],
    );
  }

  /** 恢复成员。 */
  async markActive(planId: string, memberId: string): Promise<void> {
    await this.db.exec("UPDATE plan_members SET status = 'active' WHERE plan_id = ? AND member_id = ?", [
      planId,
      memberId,
    ]);
  }
}

/** 邀请行。 */
export interface InvitationRow extends Row {
  id: string;
  plan_id: string;
  role: string;
  token_hash: string;
  created_by: string;
  expires_at: string;
  max_uses: number;
  use_count: number;
  created_at: string;
}

/** 邀请仓储。 */
export class InvitationRepository {
  constructor(private readonly db: Database) {}

  /** 按 token 哈希查邀请。 */
  async findByTokenHash(tokenHash: string): Promise<InvitationRow | undefined> {
    const { rows } = await this.db.query<InvitationRow>('SELECT * FROM invitations WHERE token_hash = ?', [tokenHash]);
    return rows[0];
  }

  /** 在同一次读取中检查计划和成员状态，不锁定或修改任何记录。 */
  async findPreviewByTokenHash(tokenHash: string, userId: string) {
    const { rows } = await this.db.query<
      Pick<InvitationRow, 'role' | 'expires_at' | 'max_uses' | 'use_count'> & {
        plan_title: string;
        already_member: boolean | number;
      }
    >(
      `SELECT i.role, i.expires_at, i.max_uses, i.use_count, p.name AS plan_title,
              EXISTS (
                SELECT 1 FROM plan_members m
                JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
                WHERE m.plan_id = i.plan_id AND a.user_id = ? AND m.status = 'active'
              ) AS already_member
         FROM invitations i
         JOIN plans p ON p.id = i.plan_id AND p.deleted_at IS NULL
        WHERE i.token_hash = ?`,
      [userId, tokenHash],
    );
    return rows[0];
  }

  /** 插入邀请。 */
  async create(input: {
    id: string;
    planId: string;
    role: string;
    tokenHash: string;
    createdBy: string;
    expiresAt: string;
    maxUses: number;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO invitations (id, plan_id, role, token_hash, created_by, expires_at, max_uses, use_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [input.id, input.planId, input.role, input.tokenHash, input.createdBy, input.expiresAt, input.maxUses, input.createdAt],
    );
  }

  /** 使用次数 +1（仅当未达上限；返回实际更新行数）。 */
  async incrementUse(id: string): Promise<number> {
    return this.db.exec(
      'UPDATE invitations SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses',
      [id],
    );
  }
}
