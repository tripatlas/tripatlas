/**
 * 行程域仓储（版本 + 阶段）。
 *
 * 【行程域与记账域分离】本仓储只读写 `itinerary_versions`，绝不触碰 `expenses`（记账域）。
 * 【单一指针】版本是否生效由 `plans.active_version_id` 唯一决定；`is_active` 只作为查询派生列返回。
 * 【墓碑】删除版本写 `deleted_at`，不物理删除，冻结分享仍可按 id 读取历史版本。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';

/** 行程版本行。 */
export interface ItineraryVersionRow extends Row {
  id: string;
  plan_id: string;
  version_no: number;
  display_order: number;
  data_json: string;
  phases_json: string;
  fingerprint: string;
  contract_version: string;
  renderer_version: string;
  source: string;
  import_level: string;
  import_report_json: string | null;
  derived_from_version_id: string | null;
  /** 版本备注（如「回退自 v3」）；缺省时为 undefined。 */
  note: string | null;
  deleted_at: string | null;
  /** 派生列：是否等于 `plans.active_version_id`（0/1）。 */
  is_active: number;
  created_by: string | null;
  created_at: string;
}

const VERSION_SELECT = `
  SELECT v.id, v.plan_id, v.version_no, v.display_order, v.data_json, v.phases_json, v.fingerprint,
         v.contract_version, v.renderer_version, v.source, v.import_level, v.import_report_json,
         v.derived_from_version_id, v.created_by, v.note, v.deleted_at, v.created_at,
         CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active
    FROM itinerary_versions v
    LEFT JOIN plans p ON p.id = v.plan_id`;

/** 行程仓储。 */
export class ItineraryRepository {
  constructor(private readonly db: Database) {}

  /** 列出计划的全部未删除版本（按版本号倒序）。 */
  async listByPlan(planId: string): Promise<ItineraryVersionRow[]> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND v.deleted_at IS NULL
        ORDER BY v.version_no DESC, v.id ASC`,
      [planId],
    );
    return rows;
  }

  /** 按 id 查版本（限定计划；默认排除墓碑，冻结分享可传 `includeDeleted`）。 */
  async findByPlanAndId(
    planId: string,
    versionId: string,
    includeDeleted = false,
  ): Promise<ItineraryVersionRow | undefined> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND v.id = ? ${includeDeleted ? '' : 'AND v.deleted_at IS NULL'}`,
      [planId, versionId],
    );
    return rows[0];
  }

  /** 取当前生效版本（由 plans.active_version_id 单一指针决定）。 */
  async findActive(planId: string): Promise<ItineraryVersionRow | undefined> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND p.active_version_id = v.id AND v.deleted_at IS NULL
        LIMIT 1`,
      [planId],
    );
    return rows[0];
  }

  /** 统计计划的未删除行程版本条数（列表页摘要用）。 */
  async countByPlan(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM itinerary_versions WHERE plan_id = ? AND deleted_at IS NULL',
      [planId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * 锁定计划行（事务内串行化版本号分配 / 指针切换 / 阶段更新）。
   *
   * 使用无副作用的 `UPDATE ... SET revision = revision`：SQLite 在 `BEGIN IMMEDIATE`
   * 下已串行化，PostgreSQL 则借该更新拿到行锁，保证同一计划的
   * `MAX(version_no) + 1`、版本切换与阶段更新不会并发穿插。
   *
   * @returns 计划是否存在（受影响行数 > 0）。
   */
  async lockPlan(planId: string): Promise<boolean> {
    const changed = await this.db.exec('UPDATE plans SET revision = revision WHERE id = ?', [planId]);
    return changed > 0;
  }

  /** 当前最新版本号（含墓碑，避免版本号复用；一条版本都没有时为 `0`）。 */
  async currentVersionNo(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ max_no: number | null }>(
      'SELECT MAX(version_no) AS max_no FROM itinerary_versions WHERE plan_id = ?',
      [planId],
    );
    return Number(rows[0]?.max_no ?? 0);
  }

  /** 下一个版本号。 */
  async nextVersionNo(planId: string): Promise<number> {
    return (await this.currentVersionNo(planId)) + 1;
  }

  /** 插入不可变版本。 */
  async create(input: {
    id: string;
    planId: string;
    versionNo: number;
    displayOrder?: number;
    dataJson: string;
    phasesJson: string;
    fingerprint: string;
    contractVersion: string;
    rendererVersion: string;
    source: string;
    importLevel: string;
    importReportJson: string | null;
    derivedFromVersionId?: string | null;
    note: string | null;
    createdBy: string | null;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, display_order, data_json, phases_json, fingerprint,
                                       contract_version, renderer_version, source, import_level,
                                       import_report_json, derived_from_version_id, created_by, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        input.versionNo,
        input.displayOrder ?? input.versionNo,
        input.dataJson,
        input.phasesJson,
        input.fingerprint,
        input.contractVersion,
        input.rendererVersion,
        input.source,
        input.importLevel,
        input.importReportJson,
        input.derivedFromVersionId ?? null,
        input.createdBy,
        input.note,
        input.createdAt,
      ],
    );
  }

  /** 墓碑删除版本（保留行以便冻结分享仍可读取历史内容）。 */
  async delete(versionId: string): Promise<number> {
    return this.db.exec('UPDATE itinerary_versions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [
      nowIso(),
      versionId,
    ]);
  }

  /** 覆盖某版本的阶段定义（仅兼容旧在线写入；新流程改为创建派生版本）。 */
  async updatePhases(versionId: string, phasesJson: string): Promise<void> {
    await this.db.exec('UPDATE itinerary_versions SET phases_json = ? WHERE id = ?', [phasesJson, versionId]);
  }

  /** 触达计划版本号（乐观锁）。 */
  async bumpPlanRevision(planId: string, expectedRevision: number | null): Promise<boolean> {
    const at = nowIso();
    if (expectedRevision === null) {
      const changed = await this.db.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [
        at,
        planId,
      ]);
      return changed > 0;
    }
    const changed = await this.db.exec(
      'UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
      [at, planId, expectedRevision],
    );
    return changed > 0;
  }
}
