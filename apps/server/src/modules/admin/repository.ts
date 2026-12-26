/**
 * 平台治理仓储（API-P / API-U / API-A）。
 *
 * 【只读 + 摘要字段】SQL **不 JOIN** `itinerary_versions.data_json` / `expenses` 明细 /
 * `receipts` —— 行程版本数与成员数用**聚合计数**得到，响应只含摘要字段（平台级查询接口的通用要求 列表只返回摘要字段）。
 * 【稳定次级排序键】每条列表 SQL 的 `ORDER BY` 以 `id ASC`（审计为 `id DESC`）收尾。
 * 【排序白名单】排序字段来自常量白名单，非白名单**忽略并回退默认排序**（不报错）。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 平台计划列表的排序白名单。 */
export const ADMIN_PLAN_SORT_WHITELIST = ['created_at', 'updated_at', 'name'] as const;

/** 平台用户列表的排序白名单。 */
export const ADMIN_USER_SORT_WHITELIST = ['created_at', 'last_login_at', 'display_name'] as const;

/** 审计日志列表的排序白名单。 */
export const ADMIN_AUDIT_SORT_WHITELIST = ['created_at'] as const;

/** 平台计划列表项。 */
export interface AdminPlanListItem {
  id: string;
  name: string;
  origin: string | null;
  destinations: string[];
  start_date: string | null;
  end_date: string | null;
  owner: { id: string; display_name: string; email_masked: string };
  member_count: number;
  itinerary_version_count: number;
  has_expenses: boolean;
  status: 'active' | 'archived' | 'banned_owner';
  created_at: string;
  updated_at: string;
}

/** 平台用户列表项。 */
export interface AdminUserListItem {
  id: string;
  display_name: string;
  email_masked: string;
  phone_masked: string | null;
  platform_role: 'user' | 'super_admin';
  status: 'active' | 'banned';
  banned_until: string | null;
  plan_count: number;
  created_at: string;
  last_login_at: string | null;
}

/** 审计日志列表项。 */
export interface AdminAuditListItem {
  id: string;
  actor_user_id: string;
  actor_display_name: string;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  result: 'success' | 'denied' | 'failed';
  before_summary: unknown;
  after_summary: unknown;
  reason: string | null;
  ip: string;
  user_agent: string | null;
  created_at: string;
}

/** 平台计划列表的查询条件。 */
export interface AdminPlanQuery {
  page: number;
  pageSize: number;
  q?: string | undefined;
  status?: string | undefined;
  createdFrom?: string | undefined;
  createdTo?: string | undefined;
  ownerUserId?: string | undefined;
  memberCountMin?: number | undefined;
  memberCountMax?: number | undefined;
  itineraryVersionCountMin?: number | undefined;
  itineraryVersionCountMax?: number | undefined;
  hasExpenses?: boolean | undefined;
  sort?: string | undefined;
  order?: 'asc' | 'desc' | undefined;
}

/** 平台用户列表的查询条件。 */
export interface AdminUserQuery {
  page: number;
  pageSize: number;
  q?: string | undefined;
  status?: string | undefined;
  registeredFrom?: string | undefined;
  registeredTo?: string | undefined;
  lastLoginFrom?: string | undefined;
  lastLoginTo?: string | undefined;
  platformRole?: string | undefined;
  hasPlans?: boolean | undefined;
  planCountMin?: number | undefined;
  planCountMax?: number | undefined;
  sort?: string | undefined;
  order?: 'asc' | 'desc' | undefined;
}

/** 审计日志列表的查询条件。 */
export interface AdminAuditQuery {
  page: number;
  pageSize: number;
  actorUserId?: string | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
  action?: string | undefined;
  result?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  sort?: string | undefined;
  order?: 'asc' | 'desc' | undefined;
}

/** 计划行（平台列表）。 */
interface PlanListRow extends Row {
  id: string;
  name: string;
  origin: string | null;
  destinations_json: string;
  start_date: string | null;
  end_date: string | null;
  owner_id: string;
  owner_display_name: string;
  owner_email: string;
  member_count: number;
  itinerary_version_count: number;
  has_expenses: number;
  status: string;
  owner_status: string;
  created_at: string;
  updated_at: string;
}

/** 用户行（平台列表）。 */
interface UserListRow extends Row {
  id: string;
  display_name: string;
  email: string;
  phone: string | null;
  platform_role: 'user' | 'super_admin';
  status: 'active' | 'banned';
  banned_until: string | null;
  plan_count: number;
  created_at: string;
  last_login_at: string | null;
}

/** 审计行。 */
interface AuditRow extends Row {
  id: string;
  actor_user_id: string;
  actor_display_name: string;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  result: 'success' | 'denied' | 'failed';
  before_snapshot: string | null;
  after_snapshot: string | null;
  reason: string | null;
  ip: string;
  user_agent: string | null;
  created_at: string;
}

/** 平台治理仓储。 */
export class AdminRepository {
  constructor(private readonly db: Database) {}

  /** 平台计划列表（API-P）。 */
  async listPlans(query: AdminPlanQuery): Promise<{ items: AdminPlanListItem[]; total: number }> {
    const where: string[] = ['1 = 1'];
    const params: (string | number | null)[] = [];

    if (query.q) {
      where.push("p.search_text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(query.q.toLowerCase())}%`);
    }
    if (query.status === 'active') {
      where.push("p.status = 'active' AND p.deleted_at IS NULL");
    } else if (query.status === 'archived') {
      where.push("(p.status = 'archived' OR p.deleted_at IS NOT NULL)");
    } else if (query.status === 'banned_owner') {
      where.push("u.status = 'banned'");
    }
    if (query.createdFrom) {
      where.push('p.created_at >= ?');
      params.push(query.createdFrom);
    }
    if (query.createdTo) {
      where.push('p.created_at <= ?');
      params.push(query.createdTo);
    }
    if (query.ownerUserId) {
      where.push('p.owner_user_id = ?');
      params.push(query.ownerUserId);
    }
    const memberCountExpr = "(SELECT COUNT(*) FROM plan_members m WHERE m.plan_id = p.id AND m.status = 'active')";
    if (query.memberCountMin !== undefined) {
      where.push(`${memberCountExpr} >= ?`);
      params.push(query.memberCountMin);
    }
    if (query.memberCountMax !== undefined) {
      where.push(`${memberCountExpr} <= ?`);
      params.push(query.memberCountMax);
    }
    const versionCountExpr = `(SELECT COUNT(*) FROM itinerary_versions v WHERE v.plan_id = p.id AND v.kind = 'version')`;
    if (query.itineraryVersionCountMin !== undefined) {
      where.push(`${versionCountExpr} >= ?`);
      params.push(query.itineraryVersionCountMin);
    }
    if (query.itineraryVersionCountMax !== undefined) {
      where.push(`${versionCountExpr} <= ?`);
      params.push(query.itineraryVersionCountMax);
    }
    if (query.hasExpenses !== undefined) {
      where.push(
        query.hasExpenses
          ? 'EXISTS (SELECT 1 FROM expenses e WHERE e.plan_id = p.id AND e.deleted_at IS NULL)'
          : 'NOT EXISTS (SELECT 1 FROM expenses e WHERE e.plan_id = p.id AND e.deleted_at IS NULL)',
      );
    }

    const whereSql = where.join(' AND ');
    const { rows: countRows } = await this.db.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM plans p JOIN users u ON u.id = p.owner_user_id WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const sortColumn = (ADMIN_PLAN_SORT_WHITELIST as readonly string[]).includes(query.sort ?? '')
      ? (query.sort as string)
      : 'created_at';
    const direction = query.order === 'asc' ? 'ASC' : 'DESC';

    const { rows } = await this.db.query<PlanListRow>(
      `SELECT p.id, p.name, p.origin, p.destinations_json, p.start_date, p.end_date,
              p.owner_user_id AS owner_id, u.display_name AS owner_display_name, u.email AS owner_email,
              ${memberCountExpr} AS member_count,
              ${versionCountExpr} AS itinerary_version_count,
              CASE WHEN EXISTS (SELECT 1 FROM expenses e WHERE e.plan_id = p.id AND e.deleted_at IS NULL)
                   THEN 1 ELSE 0 END AS has_expenses,
              p.status, u.status AS owner_status, p.created_at, p.updated_at
         FROM plans p
         JOIN users u ON u.id = p.owner_user_id
        WHERE ${whereSql}
        ORDER BY p.${sortColumn} ${direction}, p.id ASC
        LIMIT ? OFFSET ?`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );

    return { items: rows.map(toPlanItem), total };
  }

  /** 平台用户列表（API-U）。 */
  async listUsers(query: AdminUserQuery): Promise<{ items: AdminUserListItem[]; total: number }> {
    const where: string[] = ['u.deleted_at IS NULL'];
    const params: (string | number | null)[] = [];

    if (query.q) {
      where.push("u.search_text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLikePattern(query.q.toLowerCase())}%`);
    }
    if (query.status === 'active') where.push("u.status = 'active'");
    if (query.status === 'banned') where.push("u.status = 'banned'");
    if (query.registeredFrom) {
      where.push('u.created_at >= ?');
      params.push(query.registeredFrom);
    }
    if (query.registeredTo) {
      where.push('u.created_at <= ?');
      params.push(query.registeredTo);
    }
    if (query.lastLoginFrom) {
      where.push('u.last_login_at >= ?');
      params.push(query.lastLoginFrom);
    }
    if (query.lastLoginTo) {
      where.push('u.last_login_at <= ?');
      params.push(query.lastLoginTo);
    }
    if (query.platformRole) {
      where.push('u.platform_role = ?');
      params.push(query.platformRole);
    }
    const planCountExpr = "(SELECT COUNT(*) FROM plan_members pm JOIN plan_member_accounts pa ON pa.plan_id = pm.plan_id AND pa.member_id = pm.member_id WHERE pa.user_id = u.id AND pm.status = 'active')";
    if (query.hasPlans !== undefined) {
      where.push(
        query.hasPlans
          ? `${planCountExpr} > 0`
          : `${planCountExpr} = 0`,
      );
    }
    if (query.planCountMin !== undefined) {
      where.push(`${planCountExpr} >= ?`);
      params.push(query.planCountMin);
    }
    if (query.planCountMax !== undefined) {
      where.push(`${planCountExpr} <= ?`);
      params.push(query.planCountMax);
    }

    const whereSql = where.join(' AND ');
    const { rows: countRows } = await this.db.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const sortColumn = (ADMIN_USER_SORT_WHITELIST as readonly string[]).includes(query.sort ?? '')
      ? (query.sort as string)
      : 'created_at';
    const direction = query.order === 'asc' ? 'ASC' : 'DESC';

    const { rows } = await this.db.query<UserListRow>(
      `SELECT u.id, u.display_name, u.email, u.phone, u.platform_role, u.status, u.banned_until,
              ${planCountExpr} AS plan_count, u.created_at, u.last_login_at
         FROM users u
        WHERE ${whereSql}
        ORDER BY u.${sortColumn} ${direction}, u.id ASC
        LIMIT ? OFFSET ?`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );

    return { items: rows.map(toUserItem), total };
  }

  /** 审计日志列表（API-A）。 */
  async listAuditLogs(query: AdminAuditQuery): Promise<{ items: AdminAuditListItem[]; total: number }> {
    // 全部列名带 `a.` 前缀：JOIN users 后 `created_at` 等列会重名，不限定会报 ambiguous。
    const where: string[] = ['1 = 1'];
    const params: (string | number | null)[] = [];

    if (query.actorUserId) {
      where.push('a.actor_user_id = ?');
      params.push(query.actorUserId);
    }
    if (query.targetType) {
      where.push('a.target_type = ?');
      params.push(query.targetType);
    }
    if (query.targetId) {
      where.push('a.target_id = ?');
      params.push(query.targetId);
    }
    if (query.action) {
      where.push("a.action LIKE ? ESCAPE '\\'");
      params.push(`${escapeLikePattern(query.action)}%`);
    }
    if (query.result) {
      where.push('a.result = ?');
      params.push(query.result);
    }
    if (query.from) {
      where.push('a.created_at >= ?');
      params.push(query.from);
    }
    if (query.to) {
      where.push('a.created_at <= ?');
      params.push(query.to);
    }

    const whereSql = where.join(' AND ');
    const { rows: countRows } = await this.db.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM audit_log a WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const sortColumn = (ADMIN_AUDIT_SORT_WHITELIST as readonly string[]).includes(query.sort ?? '')
      ? (query.sort as string)
      : 'created_at';
    const direction = query.order === 'asc' ? 'ASC' : 'DESC';

    const { rows } = await this.db.query<AuditRow>(
      `SELECT a.id, a.actor_user_id, COALESCE(u.display_name, a.actor_user_id) AS actor_display_name,
              a.actor_role, a.action, a.target_type, a.target_id, a.result,
              a.before_snapshot, a.after_snapshot, a.reason, a.ip, a.user_agent, a.created_at
         FROM audit_log a
         LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE ${whereSql}
        ORDER BY a.${sortColumn} ${direction}, a.id DESC
        LIMIT ? OFFSET ?`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );

    return { items: rows.map(toAuditItem), total };
  }

  /** 平台计划详情（只读，）。 */
  async getPlanDetail(planId: string): Promise<Record<string, unknown> | undefined> {
    const { rows } = await this.db.query<PlanListRow>(
      `SELECT p.id, p.name, p.origin, p.destinations_json, p.start_date, p.end_date,
              p.owner_user_id AS owner_id, u.display_name AS owner_display_name, u.email AS owner_email,
              (SELECT COUNT(*) FROM plan_members m WHERE m.plan_id = p.id AND m.status = 'active') AS member_count,
              (SELECT COUNT(*) FROM itinerary_versions v WHERE v.plan_id = p.id AND v.kind = 'version') AS itinerary_version_count,
              CASE WHEN EXISTS (SELECT 1 FROM expenses e WHERE e.plan_id = p.id AND e.deleted_at IS NULL)
                   THEN 1 ELSE 0 END AS has_expenses,
              p.status, u.status AS owner_status, p.created_at, p.updated_at
         FROM plans p JOIN users u ON u.id = p.owner_user_id
        WHERE p.id = ?`,
      [planId],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      ...toPlanItem(row),
      notes: null,
      flags: await this.listFlags(planId),
    };
  }

  /** 列出计划的治理标记。 */
  async listFlags(planId: string): Promise<{ flag: string; reason: string; created_by: string; created_at: string }[]> {
    const { rows } = await this.db.query<Row>(
      'SELECT flag, reason, created_by, created_at FROM plan_flags WHERE plan_id = ? ORDER BY created_at DESC, id ASC',
      [planId],
    );
    return rows.map((row) => ({
      flag: String(row['flag']),
      reason: String(row['reason']),
      created_by: String(row['created_by']),
      created_at: String(row['created_at']),
    }));
  }

  /** 新增治理标记—— **只增不改**原数据。 */
  async addFlag(input: { id: string; planId: string; flag: string; reason: string; createdBy: string; createdAt: string }): Promise<void> {
    await this.db.exec(
      'INSERT INTO plan_flags (id, plan_id, flag, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [input.id, input.planId, input.flag, input.reason, input.createdBy, input.createdAt],
    );
  }

  // ── 计划正文 break-glass 授权与正文读取 ──────────────────────────────────

  /** 记录一次 break-glass 授权。 */
  async createBreakGlassGrant(input: {
    id: string;
    adminUserId: string;
    planId: string;
    reason: string;
    grantedAt: string;
    expiresAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO admin_break_glass_grants
         (id, admin_user_id, plan_id, reason, granted_at, expires_at, revoked_at, revoked_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      [input.id, input.adminUserId, input.planId, input.reason, input.grantedAt, input.expiresAt],
    );
  }

  /** 查找一条 break-glass 授权。 */
  async findBreakGlassGrant(id: string): Promise<AdminBreakGlassGrantRow | undefined> {
    const { rows } = await this.db.query<Row>(
      `SELECT id, admin_user_id, plan_id, reason, granted_at, expires_at, revoked_at, revoked_by_user_id
         FROM admin_break_glass_grants WHERE id = ?`,
      [id],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: String(row['id']),
      admin_user_id: String(row['admin_user_id']),
      plan_id: String(row['plan_id']),
      reason: String(row['reason']),
      granted_at: String(row['granted_at']),
      expires_at: String(row['expires_at']),
      revoked_at: row['revoked_at'] === null || row['revoked_at'] === undefined ? null : String(row['revoked_at']),
      revoked_by_user_id:
        row['revoked_by_user_id'] === null || row['revoked_by_user_id'] === undefined
          ? null
          : String(row['revoked_by_user_id']),
    };
  }

  /** 撤销一条 break-glass 授权；返回是否实际更新。 */
  async revokeBreakGlassGrant(id: string, revokedByUserId: string, revokedAt: string): Promise<boolean> {
    const existing = await this.findBreakGlassGrant(id);
    if (!existing || existing.revoked_at) return false;
    await this.db.exec(
      `UPDATE admin_break_glass_grants
          SET revoked_at = ?, revoked_by_user_id = ?
        WHERE id = ? AND revoked_at IS NULL`,
      [revokedAt, revokedByUserId, id],
    );
    return true;
  }

  /**
   * 读取计划正文（仅在服务层校验 break-glass 授权后调用）。
   * 返回计划完整业务字段、全部行程版本（含墓碑）、账单与附件元数据；不返回附件存储路径。
   */
  async getPlanContent(planId: string): Promise<AdminPlanContent | undefined> {
    const planRes = await this.db.query<Row>(
      `SELECT p.*, u.display_name AS owner_display_name, u.email AS owner_email
         FROM plans p JOIN users u ON u.id = p.owner_user_id
        WHERE p.id = ?`,
      [planId],
    );
    const planRow = planRes.rows[0];
    if (!planRow) return undefined;

    const versionRes = await this.db.query<Row>(
      `SELECT id, plan_id, version_no, display_order, data_json, phases_json, fingerprint,
              contract_version, renderer_version, source, import_level, import_report_json,
              derived_from_version_id, created_by, note, deleted_at, created_at
         FROM itinerary_versions WHERE plan_id = ? AND kind = 'version'
        ORDER BY display_order DESC, version_no DESC, created_at DESC, id ASC`,
      [planId],
    );
    const expenseRes = await this.db.query<Row>(
      `SELECT * FROM expenses WHERE plan_id = ?
        ORDER BY occurred_on DESC, created_at DESC, id ASC`,
      [planId],
    );
    const receiptRes = await this.db.query<Row>(
      `SELECT id, plan_id, expense_id, file_name, mime, size_bytes, sha256, created_at, deleted_at
         FROM receipts WHERE plan_id = ?
        ORDER BY created_at DESC, id ASC`,
      [planId],
    );

    return {
      plan: {
        id: String(planRow['id']),
        name: String(planRow['name']),
        subtitle: planRow['subtitle'] === null ? null : String(planRow['subtitle'] ?? ''),
        origin: planRow['origin'] === null ? null : String(planRow['origin'] ?? ''),
        destinations: parseStringArray(planRow['destinations_json']),
        headcount: planRow['headcount'] === null ? null : Number(planRow['headcount']),
        headcount_pending: Number(planRow['headcount_pending'] ?? 0) === 1,
        start_date: planRow['start_date'] === null ? null : String(planRow['start_date'] ?? ''),
        end_date: planRow['end_date'] === null ? null : String(planRow['end_date'] ?? ''),
        days: planRow['days'] === null ? null : Number(planRow['days']),
        budget_low_cents: planRow['budget_low_cents'] === null ? null : Number(planRow['budget_low_cents']),
        budget_high_cents: planRow['budget_high_cents'] === null ? null : Number(planRow['budget_high_cents']),
        currency: String(planRow['currency'] ?? 'CNY'),
        roles: safeParseText(planRow['roles_json']),
        preferences: safeParseText(planRow['preferences_json']),
        must_visit: safeParseText(planRow['must_visit_json']),
        avoid: safeParseText(planRow['avoid_json']),
        special_needs: planRow['special_needs'] === null ? null : String(planRow['special_needs'] ?? ''),
        notes: planRow['notes'] === null ? null : String(planRow['notes'] ?? ''),
        accommodation_standard:
          planRow['accommodation_standard'] === null ? null : String(planRow['accommodation_standard'] ?? ''),
        owner_user_id: String(planRow['owner_user_id']),
        owner_display_name: String(planRow['owner_display_name']),
        owner_email_masked: maskEmail(String(planRow['owner_email'])),
        status: String(planRow['status']),
        revision: Number(planRow['revision'] ?? 0),
        deleted_at: planRow['deleted_at'] === null ? null : String(planRow['deleted_at'] ?? ''),
        created_at: String(planRow['created_at']),
        updated_at: String(planRow['updated_at']),
      },
      itinerary_versions: versionRes.rows.map((row) => ({
        id: String(row['id']),
        plan_id: String(row['plan_id']),
        version_no: Number(row['version_no'] ?? 0),
        display_order: Number(row['display_order'] ?? 0),
        data: safeParseText(row['data_json']),
        phases: safeParseText(row['phases_json']),
        fingerprint: row['fingerprint'] === null ? null : String(row['fingerprint'] ?? ''),
        contract_version: row['contract_version'] === null ? null : String(row['contract_version'] ?? ''),
        renderer_version: row['renderer_version'] === null ? null : String(row['renderer_version'] ?? ''),
        source: String(row['source']),
        import_level: String(row['import_level']),
        import_report: safeParseText(row['import_report_json']),
        derived_from_version_id:
          row['derived_from_version_id'] === null ? null : String(row['derived_from_version_id'] ?? ''),
        created_by: row['created_by'] === null ? null : String(row['created_by'] ?? ''),
        note: row['note'] === null ? null : String(row['note'] ?? ''),
        deleted_at: row['deleted_at'] === null ? null : String(row['deleted_at'] ?? ''),
        created_at: String(row['created_at']),
      })),
      expenses: expenseRes.rows.map((row) => ({
        ...row,
        participants: safeParseText(row['participants_json']),
        shares: safeParseText(row['shares_json']),
        receipts: safeParseText(row['receipts_json']),
        field_versions: safeParseText(row['field_versions_json']),
      })),
      attachments: receiptRes.rows.map((row) => ({
        id: String(row['id']),
        plan_id: String(row['plan_id']),
        expense_id: row['expense_id'] === null ? null : String(row['expense_id'] ?? ''),
        file_name: String(row['file_name'] ?? ''),
        mime: String(row['mime'] ?? ''),
        size_bytes: Number(row['size_bytes'] ?? 0),
        sha256: row['sha256'] === null ? null : String(row['sha256'] ?? ''),
        created_at: String(row['created_at']),
        deleted_at: row['deleted_at'] === null ? null : String(row['deleted_at'] ?? ''),
      })),
    };
  }
}

/** break-glass 授权行。 */
export interface AdminBreakGlassGrantRow {
  id: string;
  admin_user_id: string;
  plan_id: string;
  reason: string;
  granted_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
}

/** 计划正文响应（仅超管持有效 break-glass 授权读取）。 */
export interface AdminPlanContent {
  plan: Record<string, unknown>;
  itinerary_versions: Record<string, unknown>[];
  expenses: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
}

/** 解析字符串数组 JSON 字段。 */
function parseStringArray(text: unknown): string[] {
  const parsed = safeParseText(text);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

/** 安全解析 JSON 文本字段（来源可能是 TEXT 列）。 */
function safeParseText(text: unknown): unknown {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 计划行 → 列表项。 */
function toPlanItem(row: PlanListRow): AdminPlanListItem {
  const status: AdminPlanListItem['status'] =
    row.owner_status === 'banned' ? 'banned_owner' : row.status === 'archived' ? 'archived' : 'active';
  let destinations: string[] = [];
  try {
    const parsed = JSON.parse(row.destinations_json) as unknown;
    if (Array.isArray(parsed)) destinations = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    destinations = [];
  }
  return {
    id: row.id,
    name: row.name,
    origin: row.origin,
    destinations,
    start_date: row.start_date,
    end_date: row.end_date,
    owner: {
      id: row.owner_id,
      display_name: row.owner_display_name,
      email_masked: maskEmail(row.owner_email),
    },
    member_count: Number(row.member_count ?? 0),
    itinerary_version_count: Number(row.itinerary_version_count ?? 0),
    has_expenses: Number(row.has_expenses ?? 0) === 1,
    status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** 用户行 → 列表项。 */
function toUserItem(row: UserListRow): AdminUserListItem {
  return {
    id: row.id,
    display_name: row.display_name,
    email_masked: maskEmail(row.email),
    phone_masked: maskPhone(row.phone),
    platform_role: row.platform_role,
    status: row.status,
    banned_until: row.banned_until,
    plan_count: Number(row.plan_count ?? 0),
    created_at: row.created_at,
    last_login_at: row.last_login_at,
  };
}

/** 审计行 → 列表项。 */
function toAuditItem(row: AuditRow): AdminAuditListItem {
  return {
    id: row.id,
    actor_user_id: row.actor_user_id,
    actor_display_name: row.actor_display_name,
    actor_role: row.actor_role,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    result: row.result,
    before_summary: safeParse(row.before_snapshot),
    after_summary: safeParse(row.after_snapshot),
    reason: row.reason,
    ip: row.ip,
    user_agent: row.user_agent,
    created_at: row.created_at,
  };
}

/** 邮箱脱敏。 */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** 手机号脱敏。 */
function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  if (phone.length <= 4) return '****';
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

/** 转义 LIKE 模式中的 `%` / `_` / `\`，配合 `ESCAPE '\'` 仅做字面匹配。 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** 安全解析 JSON 文本。 */
function safeParse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
