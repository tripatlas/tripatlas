/**
 * 行程域仓储（版本 + 阶段）。
 *
 * 【行程域与记账域分离】本仓储只读写 `itinerary_versions`，绝不触碰 `expenses`（记账域）。
 * 【单一指针】版本是否生效由 `plans.active_version_id` 唯一决定；`is_active` 只作为查询派生列返回。
 * 【墓碑】删除版本写 `deleted_at`，不物理删除，冻结分享仍可按 id 读取历史版本。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { chunkUnique } from '../../lib/batch.js';
import { nowIso } from '../../lib/ids.js';

/** 行程版本行。 */
export interface ItineraryVersionRow extends Row {
  id: string;
  plan_id: string;
  /** version=编号版本；snapshot=未封存的当前内容（不占版本号）。 */
  kind: 'version' | 'snapshot';
  /** 存档种类：非空表示该行是存档（命名 / 自动），不参与常规版本与快照查询。 */
  archive_kind: string | null;
  /** 存档名称（命名存档必填；自动存档为折叠展示名）。 */
  archive_name: string | null;
  /** 自动存档触发原因（命名存档为空）。 */
  archive_trigger: string | null;
  /** 编号版本号；快照为 null。 */
  version_no: number | null;
  display_order: number;
  /** 行程作者态 JSON（唯一真源）。 */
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
  SELECT v.id, v.plan_id, v.kind, v.archive_kind, v.archive_name, v.archive_trigger,
         v.version_no, v.display_order, v.data_json, v.phases_json, v.fingerprint,
         v.contract_version, v.renderer_version, v.source, v.import_level, v.import_report_json,
         v.derived_from_version_id, v.created_by, v.note, v.deleted_at, v.created_at,
         CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active
    FROM itinerary_versions v
    LEFT JOIN plans p ON p.id = v.plan_id`;

/** 计划列表的行程摘要（由批量查询读取）。 */
export interface PlanItinerarySummary {
  versionCount: number;
  latestVersionNo: number;
  activeVersionDataJson: string | null;
}

/** 行程仓储。 */
export class ItineraryRepository {
  constructor(private readonly db: Database) {}

  /** 列出计划的全部未删除编号版本（按版本号倒序；快照不在其中）。 */
  async listByPlan(planId: string): Promise<ItineraryVersionRow[]> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.kind = 'version'
          AND v.archive_kind IS NULL
        ORDER BY v.version_no DESC, v.id ASC`,
      [planId],
    );
    return rows;
  }

  /** 列出计划的全部未删除快照（不含存档；最新在前）。 */
  async listSnapshots(planId: string): Promise<ItineraryVersionRow[]> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.kind = 'snapshot'
          AND v.archive_kind IS NULL
        ORDER BY v.created_at DESC, v.id DESC`,
      [planId],
    );
    return rows;
  }

  /** 列出计划的全部未删除存档（命名与自动；最新在前）。 */
  async listArchives(planId: string): Promise<ItineraryVersionRow[]> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      `${VERSION_SELECT}
        WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.archive_kind IS NOT NULL
        ORDER BY v.created_at DESC, v.id DESC`,
      [planId],
    );
    return rows;
  }

  /** 会阻止快照被回收的引用：草稿基线/采纳结果、冻结分享、派生关系。 */
  async listReferencedVersionIds(planId: string): Promise<Set<string>> {
    const { rows } = await this.db.query<{ id: string | null }>(
      `SELECT base_version_id AS id FROM drafts WHERE plan_id = ? AND base_version_id IS NOT NULL
       UNION SELECT adopted_version_id AS id FROM drafts WHERE plan_id = ? AND adopted_version_id IS NOT NULL
       UNION SELECT frozen_version_id AS id FROM share_links WHERE plan_id = ? AND frozen_version_id IS NOT NULL
       UNION SELECT derived_from_version_id AS id FROM itinerary_versions
         WHERE plan_id = ? AND derived_from_version_id IS NOT NULL`,
      [planId, planId, planId, planId],
    );
    const ids = new Set<string>();
    for (const row of rows) if (row.id) ids.add(row.id);
    return ids;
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
          AND v.archive_kind IS NULL
        LIMIT 1`,
      [planId],
    );
    return rows[0];
  }

  /** 统计计划的未删除编号版本条数（列表页摘要用；快照不计入）。 */
  async countByPlan(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM itinerary_versions
       WHERE plan_id = ? AND deleted_at IS NULL AND kind = 'version' AND archive_kind IS NULL`,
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

  /** 当前最新编号版本号（含墓碑，避免版本号复用；快照不占号；没有编号版本时为 `0`）。 */
  async currentVersionNo(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ max_no: number | null }>(
      `SELECT MAX(version_no) AS max_no FROM itinerary_versions
       WHERE plan_id = ? AND kind = 'version' AND archive_kind IS NULL`,
      [planId],
    );
    return Number(rows[0]?.max_no ?? 0);
  }

  /**
   * 批量读取计划的版本摘要与当前生效版本数据。
   *
   * 版本条数、最新编号与生效数据分别保持 `countByPlan`、`currentVersionNo` 和
   * `findByPlanAndId` 的既有口径（生效数据只排除墓碑，不按 kind/archive_kind 筛选）。
   */
  async summariesByPlans(planIds: readonly string[]): Promise<Map<string, PlanItinerarySummary>> {
    const summaries = new Map<string, PlanItinerarySummary>();
    for (const batch of chunkUnique(planIds)) {
      const placeholders = batch.map(() => '?').join(', ');
      const { rows } = await this.db.query<{
        plan_id: string;
        version_count: number;
        latest_version_no: number | null;
        active_version_data_json: string | null;
      }>(
        `SELECT v.plan_id AS plan_id,
                SUM(CASE WHEN v.deleted_at IS NULL AND v.kind = 'version' AND v.archive_kind IS NULL
                         THEN 1 ELSE 0 END) AS version_count,
                MAX(CASE WHEN v.kind = 'version' AND v.archive_kind IS NULL
                         THEN v.version_no END) AS latest_version_no,
                MAX(CASE WHEN p.active_version_id = v.id AND v.deleted_at IS NULL
                         THEN v.data_json END) AS active_version_data_json
           FROM itinerary_versions v
           JOIN plans p ON p.id = v.plan_id
          WHERE v.plan_id IN (${placeholders})
          GROUP BY v.plan_id`,
        batch,
      );
      for (const row of rows) {
        summaries.set(row.plan_id, {
          versionCount: Number(row.version_count ?? 0),
          latestVersionNo: Number(row.latest_version_no ?? 0),
          activeVersionDataJson: row.active_version_data_json ?? null,
        });
      }
    }
    return summaries;
  }

  /** 下一个版本号。 */
  async nextVersionNo(planId: string): Promise<number> {
    return (await this.currentVersionNo(planId)) + 1;
  }

  /** 插入不可变版本。 */
  async create(input: {
    id: string;
    planId: string;
    kind?: 'version' | 'snapshot';
    archiveKind?: string | null;
    archiveName?: string | null;
    archiveTrigger?: string | null;
    versionNo: number | null;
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
    const kind = input.kind ?? 'version';
    await this.db.exec(
      `INSERT INTO itinerary_versions (id, plan_id, kind, archive_kind, archive_name, archive_trigger,
                                        version_no, display_order, data_json, phases_json, fingerprint,
                                        contract_version, renderer_version, source, import_level,
                                        import_report_json, derived_from_version_id, created_by, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        kind,
        input.archiveKind ?? null,
        input.archiveName ?? null,
        input.archiveTrigger ?? null,
        kind === 'snapshot' ? null : input.versionNo,
        kind === 'snapshot' ? 0 : (input.displayOrder ?? input.versionNo ?? 0),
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

  /** 更新存档元数据（仅存档行；不改内容、不改生效指针）。 */
  async updateArchive(
    archiveId: string,
    fields: { archiveKind?: string | null; archiveName?: string | null; archiveTrigger?: string | null },
  ): Promise<number> {
    const sets: string[] = [];
    const params: (string | null)[] = [];
    if (fields.archiveKind !== undefined) {
      sets.push('archive_kind = ?');
      params.push(fields.archiveKind);
    }
    if (fields.archiveName !== undefined) {
      sets.push('archive_name = ?');
      params.push(fields.archiveName);
    }
    if (fields.archiveTrigger !== undefined) {
      sets.push('archive_trigger = ?');
      params.push(fields.archiveTrigger);
    }
    if (sets.length === 0) return 0;
    return this.db.exec(
      `UPDATE itinerary_versions SET ${sets.join(', ')} WHERE id = ? AND archive_kind IS NOT NULL AND deleted_at IS NULL`,
      [...params, archiveId],
    );
  }

  /** 墓碑删除版本（保留行以便冻结分享仍可读取历史内容）。 */
  async delete(versionId: string): Promise<number> {
    return this.db.exec('UPDATE itinerary_versions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [
      nowIso(),
      versionId,
    ]);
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
