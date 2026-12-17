/**
 * 行程域仓储（版本 + 阶段）。
 *
 * 【行程域与记账域分离】本仓储只读写 `itinerary_versions`，
 * 绝不触碰 `expenses`（记账域）。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';

/** 行程版本行。 */
export interface ItineraryVersionRow extends Row {
  id: string;
  plan_id: string;
  version_no: number;
  data_json: string;
  phases_json: string;
  fingerprint: string;
  contract_version: string;
  renderer_version: string;
  source: string;
  import_level: string | null;
  import_report_json: string | null;
  /** 版本备注（如「回退自 v3」）；缺省时为 undefined。 */
  note: string | null;
  is_active: number;
  created_by: string | null;
  created_at: string;
}

/** 行程仓储。 */
export class ItineraryRepository {
  constructor(private readonly db: Database) {}

  /** 列出计划的全部版本（按版本号倒序）。 */
  async listByPlan(planId: string): Promise<ItineraryVersionRow[]> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY version_no DESC',
      [planId],
    );
    return rows;
  }

  /** 按 id 查版本（限定计划）。 */
  async findByPlanAndId(planId: string, versionId: string): Promise<ItineraryVersionRow | undefined> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [planId, versionId],
    );
    return rows[0];
  }

  /** 取当前生效版本。 */
  async findActive(planId: string): Promise<ItineraryVersionRow | undefined> {
    const { rows } = await this.db.query<ItineraryVersionRow>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? AND is_active = 1 ORDER BY version_no DESC LIMIT 1',
      [planId],
    );
    return rows[0];
  }

  /** 统计计划的行程版本条数（列表页摘要用）。 */
  async countByPlan(planId: string): Promise<number> {
    const { rows } = await this.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM itinerary_versions WHERE plan_id = ?',
      [planId],
    );
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * 锁定计划行（事务内串行化版本号分配 / 阶段更新）。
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

  /** 当前最新版本号（一条版本都没有时为 `0`）。 */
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

  /** 插入版本。 */
  async create(input: {
    id: string;
    planId: string;
    versionNo: number;
    dataJson: string;
    phasesJson: string;
    fingerprint: string;
    contractVersion: string;
    rendererVersion: string;
    source: string;
    importLevel: string | null;
    importReportJson: string | null;
    note: string | null;
    createdBy: string | null;
    createdAt: string;
    isActive: boolean;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, data_json, phases_json, fingerprint,
                                       contract_version, renderer_version, source, import_level,
                                       import_report_json, note, is_active, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        input.versionNo,
        input.dataJson,
        input.phasesJson,
        input.fingerprint,
        input.contractVersion,
        input.rendererVersion,
        input.source,
        input.importLevel,
        input.importReportJson,
        input.note,
        input.isActive ? 1 : 0,
        input.createdBy,
        input.createdAt,
      ],
    );
  }

  /** 取消所有版本的生效标记。 */
  async clearActive(planId: string): Promise<void> {
    await this.db.exec('UPDATE itinerary_versions SET is_active = 0 WHERE plan_id = ?', [planId]);
  }

  /** 设置某个版本为生效版本。 */
  async markActive(versionId: string): Promise<void> {
    await this.db.exec('UPDATE itinerary_versions SET is_active = 1 WHERE id = ?', [versionId]);
  }

  /** 删除版本。 */
  async delete(versionId: string): Promise<number> {
    return this.db.exec('DELETE FROM itinerary_versions WHERE id = ?', [versionId]);
  }

  /** 覆盖某版本的阶段定义。 */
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
