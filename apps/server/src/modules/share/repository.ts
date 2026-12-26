/**
 * 分享域仓储 —— **分享域专属的只读仓储**。
 *
 * 【物理隔离，分享域的模块图禁令 / 分享域的物理隔离红线】
 * 本仓储的 SQL **只**触及三张表：
 * - `plans`（计划域）
 * - `itinerary_versions`（行程域）
 * - `share_links` / `share_access_log`（分享域）
 * **绝不**触及 `expenses`（记账域）、`plan_members`（成员域）、`receipts`、`users`。
 *
 * 成员昵称通过 `plans.public_roster_json` 这一**应用层维护的冗余列**读取
 * （见 `001_init.sql`）—— 于是分享模块既不 import 成员域仓储，
 * 也不查询成员域表；隔离在**数据访问层**同样成立，而不只是模块图层面。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 分享链接行（只含分享域所需字段）。 */
export interface ShareLinkRow extends Row {
  id: string;
  plan_id: string;
  token_hash: string;
  token_ciphertext: string | null;
  created_by: string;
  include_budget: number;
  show_members: number;
  include_notes: number;
  expires_at: string | null;
  password_hash: string | null;
  max_views: number | null;
  view_count: number;
  revoked: number;
  created_at: string;
  revoked_at: string | null;
  failed_attempts: number;
  locked_until: string | null;
  last_viewed_at: string | null;
  /** 快照语义：`latest`（跟随最新）或 `frozen`（冻结创建时刻的版本）。 */
  mode: string;
  /** 冻结时的版本 id（仅 `mode = 'frozen'` 时有意义，可空）。 */
  frozen_version_id: string | null;
  /** 分享页是否渲染地图（1 = 显示）。 */
  show_map: number;
}

/** 分享所需的计划投影（不含成员表）。 */
export interface PublicPlanRow extends Row {
  id: string;
  name: string;
  subtitle: string | null;
  origin: string | null;
  destinations_json: string;
  headcount: number | null;
  start_date: string | null;
  end_date: string | null;
  days: number | null;
  public_roster_json: string;
  deleted_at: string | null;
  revision: number;
}

/** 分享所需的行程版本投影。 */
export interface PublicItineraryRow extends Row {
  id: string;
  plan_id: string;
  version_no: number;
  data_json: string;
  phases_json: string;
  fingerprint: string;
  contract_version: string;
  renderer_version: string;
  is_active: number;
  created_at: string;
}

/** 分享仓储。 */
export class ShareRepository {
  constructor(private readonly db: Database) {}

  /** 按 token 哈希查分享链接。 */
  async findByTokenHash(tokenHash: string): Promise<ShareLinkRow | undefined> {
    const { rows } = await this.db.query<ShareLinkRow>('SELECT * FROM share_links WHERE token_hash = ?', [tokenHash]);
    return rows[0];
  }

  /** 按 id 查分享链接（限定计划）。 */
  async findByPlanAndId(planId: string, linkId: string): Promise<ShareLinkRow | undefined> {
    const { rows } = await this.db.query<ShareLinkRow>('SELECT * FROM share_links WHERE plan_id = ? AND id = ?', [
      planId,
      linkId,
    ]);
    return rows[0];
  }

  /** 列出计划的全部分享链接（令牌密文由服务层按需解密）。 */
  async listByPlan(planId: string): Promise<ShareLinkRow[]> {
    const { rows } = await this.db.query<ShareLinkRow>(
      'SELECT * FROM share_links WHERE plan_id = ? ORDER BY created_at DESC, id ASC',
      [planId],
    );
    return rows;
  }

  /** 读取计划的公开投影（**不 JOIN 成员表**）。 */
  async findPublicPlan(planId: string): Promise<PublicPlanRow | undefined> {
    const { rows } = await this.db.query<PublicPlanRow>(
      `SELECT id, name, subtitle, origin, destinations_json, headcount, start_date, end_date,
              days, public_roster_json, deleted_at, revision
         FROM plans WHERE id = ?`,
      [planId],
    );
    return rows[0];
  }

  /** 读取计划的生效行程版本（单一指针 plans.active_version_id，排除墓碑）。 */
  async findActiveItinerary(planId: string): Promise<PublicItineraryRow | undefined> {
    const { rows } = await this.db.query<PublicItineraryRow>(
      `SELECT v.id, v.plan_id, v.version_no, v.data_json, v.phases_json, v.fingerprint,
              v.contract_version, v.renderer_version,
              CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active,
              v.created_at
         FROM itinerary_versions v
         JOIN plans p ON p.id = v.plan_id
        WHERE v.plan_id = ? AND p.active_version_id = v.id AND v.deleted_at IS NULL
        ORDER BY v.version_no DESC, v.id ASC LIMIT 1`,
      [planId],
    );
    return rows[0];
  }

  /**
   * 按 id 读取某个行程版本（**冻结链接**专用）。
   *
   * 冻结分享按 id 读取版本内容，**包含已墓碑的版本**（删除当前版本或清理历史版本
   * 不应让已发出的冻结分享突然失效/改变）；限定 `plan_id` 防止跨计划越权读取。
   */
  async findItineraryByVersionId(planId: string, versionId: string): Promise<PublicItineraryRow | undefined> {
    const { rows } = await this.db.query<PublicItineraryRow>(
      `SELECT v.id, v.plan_id, v.version_no, v.data_json, v.phases_json, v.fingerprint,
              v.contract_version, v.renderer_version,
              CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active,
              v.created_at
         FROM itinerary_versions v
         LEFT JOIN plans p ON p.id = v.plan_id
        WHERE v.plan_id = ? AND v.id = ?
        LIMIT 1`,
      [planId, versionId],
    );
    return rows[0];
  }

  /** 插入分享链接。 */
  async create(input: {
    id: string;
    planId: string;
    tokenHash: string;
    tokenCiphertext: string;
    createdBy: string;
    includeBudget: boolean;
    showMembers: boolean;
    includeNotes: boolean;
    expiresAt: string | null;
    passwordHash: string | null;
    maxViews: number | null;
    createdAt: string;
    /** 快照语义（默认 `latest`）。 */
    mode: string;
    /** 冻结的版本 id（`mode = 'frozen'` 时写入）。 */
    frozenVersionId: string | null;
    /** 分享页是否渲染地图（默认 true）。 */
    showMap: boolean;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO share_links (id, plan_id, token_hash, token_ciphertext, created_by, include_budget,
                                show_members, include_notes, expires_at, password_hash, max_views,
                                view_count, revoked, created_at, failed_attempts,
                                mode, frozen_version_id, show_map)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        input.tokenHash,
        input.tokenCiphertext,
        input.createdBy,
        input.includeBudget ? 1 : 0,
        input.showMembers ? 1 : 0,
        input.includeNotes ? 1 : 0,
        input.expiresAt,
        input.passwordHash,
        input.maxViews,
        input.createdAt,
        input.mode,
        input.frozenVersionId,
        input.showMap ? 1 : 0,
      ],
    );
  }

  /** 撤销分享链接（软撤销，记录可追溯 —— 审计链不断）。 */
  async revoke(planId: string, linkId: string, revokedAt: string): Promise<boolean> {
    const changed = await this.db.exec(
      'UPDATE share_links SET revoked = 1, revoked_at = ? WHERE plan_id = ? AND id = ? AND revoked = 0',
      [revokedAt, planId, linkId],
    );
    return changed > 0;
  }

  /**
   * 原子占用一次访问额度：只有链接未撤销、未过期且未达 max_views 时计数才 +1。
   *
   * @returns 是否成功占用；false 表示额度已用尽或链接状态已变化。
   */
  async consumeView(linkId: string, at: string, now: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE share_links
          SET view_count = view_count + 1, last_viewed_at = ?
        WHERE id = ?
          AND revoked = 0
          AND (expires_at IS NULL OR expires_at > ?)
          AND (max_views IS NULL OR view_count < max_views)`,
      [at, linkId, now],
    );
    return changed > 0;
  }

  /**
   * 原子预占一次密码尝试名额（在慢哈希 scrypt 校验前调用）。
   *
   * 仅当链接未撤销、已设置密码、当前未锁定（或锁定已过期）且已占用次数小于上限时，
   * 条件更新才成功并递增 `failed_attempts`。锁定过期后的首次预占从 1 重新计数；
   * 并发请求最多成功预占 `maxErrors` 个名额，超出后不会进入哈希校验，也不会延长已有锁定。
   *
   * @returns 是否成功预占；false 表示已锁定、名额已满或链接状态已变化。
   */
  async reservePasswordAttempt(linkId: string, maxErrors: number, now: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE share_links
          SET failed_attempts = CASE
                WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1
                ELSE failed_attempts + 1
              END,
              locked_until = CASE
                WHEN locked_until IS NOT NULL AND locked_until <= ? THEN NULL
                ELSE locked_until
              END
        WHERE id = ?
          AND revoked = 0
          AND password_hash IS NOT NULL
          AND (locked_until IS NULL OR locked_until <= ?)
          AND (CASE WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 0 ELSE failed_attempts END) < ?`,
      [now, now, linkId, now, now, maxErrors],
    );
    return changed > 0;
  }

  /**
   * 完成一次已预占的失败尝试：达到上限时设置锁定，已有未过期锁定时绝不延长。
   *
   * @returns 最新失败计数与锁定时间。
   */
  async completePasswordFailure(
    linkId: string,
    maxErrors: number,
    lockMs: number,
    now: string,
  ): Promise<{ failedAttempts: number; lockedUntil: string | null }> {
    const lockUntil = new Date(new Date(now).getTime() + lockMs).toISOString();
    await this.db.exec(
      `UPDATE share_links
          SET locked_until = CASE
                WHEN locked_until IS NOT NULL AND locked_until > ? THEN locked_until
                WHEN failed_attempts >= ? THEN ?
                ELSE NULL
              END
        WHERE id = ?`,
      [now, maxErrors, lockUntil, linkId],
    );
    const { rows } = await this.db.query<{ failed_attempts: number; locked_until: string | null }>(
      'SELECT failed_attempts, locked_until FROM share_links WHERE id = ?',
      [linkId],
    );
    return {
      failedAttempts: Number(rows[0]?.failed_attempts ?? 0),
      lockedUntil: rows[0]?.locked_until ?? null,
    };
  }

  /** 校验异常时回退一次已预占的尝试名额（不改变活动锁定）。 */
  async cancelPasswordAttempt(linkId: string, now: string): Promise<void> {
    await this.db.exec(
      `UPDATE share_links
          SET failed_attempts = CASE WHEN failed_attempts > 0 THEN failed_attempts - 1 ELSE 0 END
        WHERE id = ?
          AND (locked_until IS NULL OR locked_until <= ?)`,
      [linkId, now],
    );
  }

  /**
   * 重置密码错误计数（仅当当前未被锁定；避免并发成功请求清除活动锁定）。
   *
   * @returns 是否成功重置；false 表示链接当前处于锁定状态。
   */
  async resetPasswordFailures(linkId: string, now: string = new Date().toISOString()): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE share_links
          SET failed_attempts = 0, locked_until = NULL
        WHERE id = ?
          AND (locked_until IS NULL OR locked_until <= ?)`,
      [linkId, now],
    );
    return changed > 0;
  }

  /** 写访问日志。 */
  async logAccess(input: { id: string; linkId: string; visitedAt: string; ipPrefix: string; userAgent: string | null }): Promise<void> {
    await this.db.exec(
      'INSERT INTO share_access_log (id, share_link_id, visited_at, ip_prefix, user_agent) VALUES (?, ?, ?, ?, ?)',
      [input.id, input.linkId, input.visitedAt, input.ipPrefix, input.userAgent],
    );
  }
}
