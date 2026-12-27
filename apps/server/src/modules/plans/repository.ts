/**
 * 旅行计划仓储（计划域）。
 *
 * 【方言中立】只依赖 `Database` 接口，SQL 统一用 `?` 占位符（占位符的方言差异处理）。
 */
import { derivePlanSearchText } from '@tripatlas/sync';

import type { Database, Row } from '../../db/driver/types.js';
import type { PlanRole } from '../../lib/capabilities.js';
import { nowIso } from '../../lib/ids.js';

function parseStringArray(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** 计划行。 */
export interface PlanRow extends Row {
  id: string;
  owner_user_id: string;
  name: string;
  subtitle: string | null;
  origin: string | null;
  destinations_json: string;
  headcount: number | null;
  headcount_pending: number;
  start_date: string | null;
  end_date: string | null;
  days: number | null;
  budget_low_cents: number | null;
  budget_high_cents: number | null;
  currency: string;
  roles_json: string;
  preferences_json: string;
  accommodation_standard: string | null;
  must_visit_json: string;
  avoid_json: string;
  special_needs: string | null;
  notes: string | null;
  active_version_id: string | null;
  status: string;
  search_text: string | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  public_roster_json: string;
  /** 出发地坐标 JSON（可空；计划级持久化的 geo 解析结果）。 */
  origin_coords_json: string | null;
}

/** 计划列表行：附带当前用户在该计划内的成员 id 与角色。 */
export interface PlanListRow extends PlanRow {
  my_member_id: string;
  my_role: PlanRole;
}

/** 回收站计划行：附带当前用户在该计划内的角色。 */
export interface PlanDeletedRow extends PlanRow {
  my_role: PlanRole;
}

/** 计划列表排序白名单（的 `sort` 参数）。 */
export const PLAN_SORT_WHITELIST = ['created_at', 'start_date'] as const;

/** 计划列表排序字段。 */
export type PlanSortField = (typeof PLAN_SORT_WHITELIST)[number];

/** 计划仓储。 */
export class PlanRepository {
  constructor(private readonly db: Database) {}

  /** 按 id 查计划。 */
  async findById(planId: string): Promise<PlanRow | undefined> {
    const { rows } = await this.db.query<PlanRow>('SELECT * FROM plans WHERE id = ?', [planId]);
    return rows[0];
  }

  /** 列出用户参与的计划（未删除），按排序白名单排序，并附带当前成员身份。 */
  async listForUser(userId: string, sort: PlanSortField = 'created_at'): Promise<PlanListRow[]> {
    // 排序字段来自白名单常量，不接受任意字段排序（平台级查询接口的通用要求 排序字段走白名单）。
    const orderBy = sort === 'start_date' ? 'p.start_date IS NULL, p.start_date ASC, p.id ASC' : 'p.created_at DESC, p.id ASC';
    const { rows } = await this.db.query<PlanListRow>(
      `SELECT p.*, m.member_id AS my_member_id, m.role AS my_role
         FROM plans p
         JOIN plan_members m ON m.plan_id = p.id AND m.status = 'active'
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id AND a.user_id = ?
        WHERE p.deleted_at IS NULL
        ORDER BY ${orderBy}`,
      [userId],
    );
    return rows;
  }

  /** 列出用户处于回收站的计划，并附带当前成员身份。 */
  async listDeletedForUser(userId: string): Promise<PlanDeletedRow[]> {
    const { rows } = await this.db.query<PlanDeletedRow>(
      `SELECT p.*, m.role AS my_role
         FROM plans p
         JOIN plan_members m ON m.plan_id = p.id AND m.status = 'active'
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id AND a.user_id = ?
        WHERE p.deleted_at IS NOT NULL
        ORDER BY p.deleted_at DESC, p.id ASC`,
      [userId],
    );
    return rows;
  }

  /** 插入计划。 */
  async create(input: {
    id: string;
    ownerUserId: string;
    name: string;
    subtitle: string | null;
    origin: string | null;
    destinations: string[];
    headcount: number | null;
    startDate: string | null;
    endDate: string | null;
    days: number | null;
    notes: string | null;
    specialNeeds: string | null;
    preferences: Record<string, unknown>;
    mustVisit: string[];
    avoid: string[];
    budgetLowCents: number | null;
    budgetHighCents: number | null;
    originCoords?: { lat: number; lng: number; crs: string; precision?: string } | null;
    createdAt: string;
  }): Promise<void> {
    const searchText = derivePlanSearchText({
      title: input.name,
      origin: input.origin,
      destinations: input.destinations,
      notes: input.notes,
    });
    await this.db.exec(
      `INSERT INTO plans (id, owner_user_id, name, subtitle, origin, destinations_json, headcount,
                          headcount_pending, start_date, end_date, days, currency, roles_json,
                          preferences_json, must_visit_json, avoid_json, special_needs, notes,
                          origin_coords_json, budget_low_cents, budget_high_cents,
                          status, search_text, revision, created_at, updated_at, public_roster_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'CNY', '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, '[]')`,
      [
        input.id,
        input.ownerUserId,
        input.name,
        input.subtitle,
        input.origin,
        JSON.stringify(input.destinations),
        input.headcount,
        input.startDate,
        input.endDate,
        input.days,
        JSON.stringify(input.preferences),
        JSON.stringify(input.mustVisit),
        JSON.stringify(input.avoid),
        input.specialNeeds,
        input.notes,
        input.originCoords ? JSON.stringify(input.originCoords) : null,
        input.budgetLowCents,
        input.budgetHighCents,
        searchText,
        input.createdAt,
        input.createdAt,
      ],
    );
  }

  /** 写入计划出发地坐标（JSON 序列化；null 清除）；与计划资料写入一样重算 search_text。 */
  async updateOriginCoords(planId: string, coords: { lat: number; lng: number; crs: string; precision?: string } | null): Promise<void> {
    const current = await this.findById(planId);
    if (!current) return;
    const searchText = derivePlanSearchText({
      title: current.name,
      origin: current.origin,
      destinations: parseStringArray(current.destinations_json),
      notes: current.notes,
    });
    await this.db.exec(
      'UPDATE plans SET origin_coords_json = ?, search_text = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [coords ? JSON.stringify(coords) : null, searchText, nowIso(), planId],
    );
  }

  /** 更新计划（乐观锁：`revision` 不匹配则抛 409）。 */
  async update(planId: string, patch: Record<string, unknown>, expectedRevision: number | null): Promise<boolean> {
    const columns: Record<string, unknown> = {};
    const touchesSearch = patch['name'] !== undefined || patch['origin'] !== undefined
      || patch['destinations'] !== undefined || patch['notes'] !== undefined
      || patch['origin_coords'] !== undefined;
    if (patch['name'] !== undefined) columns['name'] = patch['name'];
    if (patch['subtitle'] !== undefined) columns['subtitle'] = patch['subtitle'];
    if (patch['origin'] !== undefined) columns['origin'] = patch['origin'];
    if (patch['destinations'] !== undefined) columns['destinations_json'] = JSON.stringify(patch['destinations']);
    if (patch['headcount'] !== undefined) columns['headcount'] = patch['headcount'];
    if (patch['start_date'] !== undefined) columns['start_date'] = patch['start_date'];
    if (patch['end_date'] !== undefined) columns['end_date'] = patch['end_date'];
    if (patch['days'] !== undefined) columns['days'] = patch['days'];
    if (patch['notes'] !== undefined) columns['notes'] = patch['notes'];
    if (patch['special_needs'] !== undefined) columns['special_needs'] = patch['special_needs'];
    if (patch['preferences'] !== undefined) columns['preferences_json'] = JSON.stringify(patch['preferences']);
    if (patch['must_visit'] !== undefined) columns['must_visit_json'] = JSON.stringify(patch['must_visit']);
    if (patch['avoid'] !== undefined) columns['avoid_json'] = JSON.stringify(patch['avoid']);
    if (patch['budget_low_cents'] !== undefined) columns['budget_low_cents'] = patch['budget_low_cents'];
    if (patch['budget_high_cents'] !== undefined) columns['budget_high_cents'] = patch['budget_high_cents'];
    if (patch['origin_coords'] !== undefined) {
      columns['origin_coords_json'] = patch['origin_coords'] === null ? null : JSON.stringify(patch['origin_coords']);
    }

    if (touchesSearch) {
      const current = await this.findById(planId);
      const destinations = patch['destinations'] !== undefined
        ? (Array.isArray(patch['destinations'])
          ? (patch['destinations'] as unknown[]).filter((item): item is string => typeof item === 'string')
          : [])
        : parseStringArray(current?.destinations_json);
      columns['search_text'] = derivePlanSearchText({
        title: patch['name'] !== undefined ? (patch['name'] as string | null) : current?.name ?? null,
        origin: patch['origin'] !== undefined ? (patch['origin'] as string | null) : current?.origin ?? null,
        destinations,
        notes: patch['notes'] !== undefined ? (patch['notes'] as string | null) : current?.notes ?? null,
      });
    }

    const keys = Object.keys(columns);
    if (keys.length === 0) return true;

    const assignments = [...keys, 'updated_at'].map((key) => `${key} = ?`).join(', ');
    const params: (string | number | null)[] = keys.map((key) => columns[key] as string | number | null);
    params.push(nowIso());

    // 乐观锁：`revision = revision + 1` 必须写在 **SET** 子句里。
    // （写在 WHERE 里会变成 `revision = revision + 1` —— 恒不成立，任何更新都匹配不到行。）
    let sql = `UPDATE plans SET ${assignments}, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL`;
    const fullParams: (string | number | null)[] = [...params, planId];
    if (expectedRevision !== null) {
      sql += ' AND revision = ?';
      fullParams.push(expectedRevision);
    }
    const changed = await this.db.exec(sql, fullParams);
    return changed > 0;
  }

  /** 软删除计划（回收站保留 30 天）。 */
  async softDelete(planId: string): Promise<boolean> {
    const at = nowIso();
    const changed = await this.db.exec(
      'UPDATE plans SET deleted_at = ?, status = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
      [at, 'archived', at, planId],
    );
    return changed > 0;
  }

  /** 恢复计划。 */
  async restore(planId: string): Promise<boolean> {
    const at = nowIso();
    const changed = await this.db.exec(
      "UPDATE plans SET deleted_at = NULL, status = 'active', updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NOT NULL",
      [at, planId],
    );
    return changed > 0;
  }

  /** 设置当前生效的行程版本。 */
  async setActiveVersion(planId: string, versionId: string | null): Promise<void> {
    await this.db.exec('UPDATE plans SET active_version_id = ?, updated_at = ? WHERE id = ?', [
      versionId,
      nowIso(),
      planId,
    ]);
  }

  /**
   * 维护「可公开花名册」冗余列（分享域隔离的关键一环，见 `001_init.sql`）。
   *
   * 分享模块**只读**这一列，因此 `modules/share/**` 既不 import 成员域仓储，
   * 也不查询 `plan_members` —— 分享域的模块图禁令 的物理隔离在数据访问层同样成立。
   */
  async updatePublicRosterJson(planId: string, rosterJson: string): Promise<void> {
    await this.db.exec('UPDATE plans SET public_roster_json = ? WHERE id = ?', [rosterJson, planId]);
  }

  /** 统计计划的有效成员数（平台列表用，避免 JOIN 明细）。 */
  async countMembers(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM plan_members WHERE plan_id = ? AND status = 'active'",
      [planId],
    );
    return Number(rows[0]?.total ?? 0);
  }
}
