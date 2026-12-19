/**
 * 认证域仓储（平台域）。
 *
 * 平台级角色（`users.platform_role`）与计划级角色（`plan_members.role`）**分表正交**（平台级角色与计划级角色分表正交）。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';

/** 用户行。 */
export interface UserRow extends Row {
  id: string;
  email: string;
  phone: string | null;
  password_hash: string;
  display_name: string;
  platform_role: 'user' | 'super_admin';
  status: 'active' | 'banned';
  banned_until: string | null;
  ban_reason: string | null;
  search_text: string | null;
  created_at: string;
  last_login_at: string | null;
  deletion_requested_at: string | null;
  deletion_scheduled_at: string | null;
  updated_at: string;
  deleted_at: string | null;
}

/** 会话行。 */
export interface SessionRow extends Row {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
}

/** 用户仓储。 */
export class UserRepository {
  constructor(private readonly db: Database) {}

  /** 按邮箱查用户。 */
  async findByEmail(email: string): Promise<UserRow | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, email, phone, password_hash, display_name, platform_role, status,
              banned_until, ban_reason, search_text, created_at, last_login_at,
              deletion_requested_at, deletion_scheduled_at, updated_at, deleted_at
         FROM users
        WHERE email = ? AND deleted_at IS NULL`,
      [email.trim().toLowerCase()],
    );
    return rows[0];
  }

  /** 按 id 查用户。 */
  async findById(id: string): Promise<UserRow | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, email, phone, password_hash, display_name, platform_role, status,
              banned_until, ban_reason, search_text, created_at, last_login_at,
              deletion_requested_at, deletion_scheduled_at, updated_at, deleted_at
         FROM users
        WHERE id = ? AND deleted_at IS NULL`,
      [id],
    );
    return rows[0];
  }

  /** 插入用户。 */
  async create(input: {
    id: string;
    email: string;
    phone: string | null;
    passwordHash: string;
    displayName: string;
    createdAt: string;
  }): Promise<void> {
    const searchText = [input.displayName, input.email, input.phone].filter(Boolean).join(' ').toLowerCase();
    await this.db.exec(
      `INSERT INTO users (id, email, phone, password_hash, display_name, platform_role, status,
                          search_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'user', 'active', ?, ?, ?)`,
      [
        input.id,
        input.email.trim().toLowerCase(),
        input.phone,
        input.passwordHash,
        input.displayName,
        searchText,
        input.createdAt,
        input.createdAt,
      ],
    );
  }

  /** 更新最近登录时间。 */
  async touchLastLogin(id: string, at: string = nowIso()): Promise<void> {
    await this.db.exec('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [at, at, id]);
  }

  /** 更新密码哈希。 */
  async updatePasswordHash(id: string, passwordHash: string, at: string = nowIso()): Promise<void> {
    await this.db.exec('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [passwordHash, at, id]);
  }

  /** 设置平台级角色（只允许超管授予/回收流程调用）。 */
  async setPlatformRole(id: string, role: 'user' | 'super_admin', at: string = nowIso()): Promise<void> {
    await this.db.exec('UPDATE users SET platform_role = ?, updated_at = ? WHERE id = ?', [role, at, id]);
  }

  /** 封禁 / 解封账号。 */
  async setBanned(id: string, banned: boolean, reason: string | null, bannedUntil: string | null, at: string = nowIso()): Promise<void> {
    await this.db.exec(
      'UPDATE users SET status = ?, ban_reason = ?, banned_until = ?, updated_at = ? WHERE id = ?',
      [banned ? 'banned' : 'active', reason, bannedUntil, at, id],
    );
  }

  /** 统计超级管理员数量（最后一个超管不可被回收）。 */
  async countSuperAdmins(): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM users WHERE platform_role = 'super_admin' AND deleted_at IS NULL",
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** 记录账号注销申请与冷静期到期时间。 */
  async setDeletionRequest(userId: string, requestedAt: string, scheduledAt: string, at: string = nowIso()): Promise<void> {
    await this.db.exec(
      'UPDATE users SET deletion_requested_at = ?, deletion_scheduled_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [requestedAt, scheduledAt, at, userId],
    );
  }

  /** 撤销账号注销申请。 */
  async clearDeletionRequest(userId: string, at: string = nowIso()): Promise<void> {
    await this.db.exec(
      'UPDATE users SET deletion_requested_at = NULL, deletion_scheduled_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [at, userId],
    );
  }

  /** 查询已到达冷静期、等待执行的注销申请。 */
  async listDueDeletions(now: string, limit: number): Promise<UserRow[]> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, email, phone, password_hash, display_name, platform_role, status,
              banned_until, ban_reason, search_text, created_at, last_login_at,
              deletion_requested_at, deletion_scheduled_at, updated_at, deleted_at
         FROM users
        WHERE deleted_at IS NULL
          AND deletion_scheduled_at IS NOT NULL
          AND deletion_scheduled_at <= ?
        ORDER BY deletion_scheduled_at ASC, id ASC
        LIMIT ?`,
      [now, limit],
    );
    return rows;
  }

  /** 注销执行完成后匿名化并软删除用户行（释放原邮箱、清除口令与个人信息）。 */
  async finalizeDeletion(
    userId: string,
    input: { email: string; displayName: string; passwordHash: string; deletedAt: string },
  ): Promise<void> {
    await this.db.exec(
      `UPDATE users
          SET email = ?, phone = NULL, password_hash = ?, display_name = ?,
              platform_role = 'user', status = 'active', banned_until = NULL, ban_reason = NULL,
              search_text = NULL, deletion_requested_at = NULL, deletion_scheduled_at = NULL,
              deleted_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
      [input.email, input.passwordHash, input.displayName, input.deletedAt, input.deletedAt, userId],
    );
  }
}

/** 会话仓储。 */
export class SessionRepository {
  constructor(private readonly db: Database) {}

  /** 按 token 哈希查会话。 */
  async findByTokenHash(tokenHash: string): Promise<SessionRow | undefined> {
    const { rows } = await this.db.query<SessionRow>(
      'SELECT token_hash, user_id, created_at, expires_at FROM sessions WHERE token_hash = ?',
      [tokenHash],
    );
    return rows[0];
  }

  /** 创建会话。 */
  async create(input: { tokenHash: string; userId: string; createdAt: string; expiresAt: string }): Promise<void> {
    await this.db.exec('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [
      input.tokenHash,
      input.userId,
      input.createdAt,
      input.expiresAt,
    ]);
  }

  /** 删除会话（登出）。 */
  async delete(tokenHash: string): Promise<void> {
    await this.db.exec('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
  }

  /** 删除某用户的全部会话（口令变更 / 封禁后强制下线）。 */
  async deleteByUser(userId: string): Promise<void> {
    await this.db.exec('DELETE FROM sessions WHERE user_id = ?', [userId]);
  }

  /** 清理过期会话。 */
  async deleteExpired(at: string = nowIso()): Promise<number> {
    return this.db.exec('DELETE FROM sessions WHERE expires_at < ?', [at]);
  }
}
