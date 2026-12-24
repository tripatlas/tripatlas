/**
 * 私有草稿的服务端共享辅助：账号内单调序号、撤回墓碑与计划访问资格。
 *
 * 草稿只属于「计划 × 作者账号」，不走同步操作日志；设备端通过私有草稿通道
 * 按 `sync_seq` 增量拉取，服务端每次写入（在线路由、命令层、设备推送、撤回）
 * 都为作者账号分配新的序号并推进 `updated_at`，保证 LWW 与游标单调。
 */
import { bumpPrivateDraftTimestamp, type PrivateDraftRevokeReason } from '@tripatlas/sync';

import type { Database, Row, SqlParam } from '../../db/driver/types.js';

/** 可在事务或根连接上执行的 SQL 句柄。 */
export type DraftSqlExecutor = Pick<Database, 'query' | 'exec'>;

/** 为作者账号分配下一个草稿序号（必须在写入草稿的同一事务内调用）。 */
export async function allocatePrivateDraftSeq(db: DraftSqlExecutor, userId: string): Promise<number> {
  await db.exec(
    `INSERT INTO private_draft_counters (user_id, seq) VALUES (?, 1)
     ON CONFLICT (user_id) DO UPDATE SET seq = private_draft_counters.seq + 1`,
    [userId],
  );
  const { rows } = await db.query<{ seq: number }>(
    'SELECT seq FROM private_draft_counters WHERE user_id = ?',
    [userId],
  );
  return Number(rows[0]?.seq ?? 0);
}

/** 撤回输入：`userId` 缺省表示撤回该计划下全部作者的草稿。 */
export interface RevokePrivateDraftsInput {
  planId: string;
  userId?: string;
  reason: PrivateDraftRevokeReason;
  at: string;
}

interface RevokeRow extends Row {
  id: string;
  created_by: string | null;
  updated_at: string;
}

/**
 * 把草稿转为撤回墓碑：清空正文与版本引用，逐条分配序号并推进时间戳。
 *
 * 撤回行保留在 `drafts` 表供作者的其他设备拉取收敛；合规硬删除另行物理删除。
 */
export async function revokePrivateDrafts(
  db: DraftSqlExecutor,
  input: RevokePrivateDraftsInput,
): Promise<number> {
  const params: SqlParam[] = [input.planId];
  let sql = `SELECT id, created_by, updated_at FROM drafts WHERE plan_id = ? AND status != 'revoked'`;
  if (input.userId) {
    sql += ' AND created_by = ?';
    params.push(input.userId);
  }
  const { rows } = await db.query<RevokeRow>(`${sql} ORDER BY created_at ASC, id ASC`, params);
  let revoked = 0;
  for (const row of rows) {
    const syncSeq = row.created_by ? await allocatePrivateDraftSeq(db, row.created_by) : 0;
    const updatedAt = bumpPrivateDraftTimestamp(input.at, row.updated_at);
    await db.exec(
      `UPDATE drafts
          SET status = 'revoked', payload = '', issues = NULL, ai_reply = NULL, reply = NULL,
              base_version_id = NULL, adopted_version_id = NULL, revoked_reason = ?,
              updated_at = ?, writer_id = 'server', sync_seq = ?
        WHERE id = ?`,
      [input.reason, updatedAt, syncSeq, row.id],
    );
    revoked += 1;
  }
  return revoked;
}

/** 计划访问资格。 */
export interface PlanDraftAccess {
  exists: boolean;
  deleted: boolean;
  ownerUserId: string | null;
  allowed: boolean;
}

interface AccessRow extends Row {
  owner_user_id: string;
  deleted_at: string | null;
  is_member: number | null;
}

/** 判断账号是否可以访问该计划的私有草稿（owner 或 active 成员）。 */
export async function checkPlanDraftAccess(
  db: DraftSqlExecutor,
  planId: string,
  userId: string,
): Promise<PlanDraftAccess> {
  const { rows } = await db.query<AccessRow>(
    `SELECT p.owner_user_id, p.deleted_at,
            (SELECT 1
               FROM plan_members m
               JOIN plan_member_accounts a
                 ON a.plan_id = m.plan_id AND a.member_id = m.member_id
              WHERE m.plan_id = p.id AND m.status = 'active' AND a.user_id = ?
              LIMIT 1) AS is_member
       FROM plans p
      WHERE p.id = ?`,
    [userId, planId],
  );
  const row = rows[0];
  if (!row) return { exists: false, deleted: false, ownerUserId: null, allowed: false };
  const deleted = row.deleted_at !== null && row.deleted_at !== undefined;
  const allowed = !deleted && (row.owner_user_id === userId || Number(row.is_member ?? 0) === 1);
  return { exists: true, deleted, ownerUserId: row.owner_user_id, allowed };
}
