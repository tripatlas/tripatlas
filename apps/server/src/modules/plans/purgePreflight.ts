/**
 * 计划彻底清除前的引用预检。
 *
 * 版本行在物理清除前可能仍被以下投影/记录引用，“彻底删除计划”必须显式处理这些引用：
 * - 未撤销的冻结分享（`share_links.mode = 'frozen' AND revoked = 0`）；
 * - 未采纳草稿的基准版本引用（`drafts.base_version_id` 非空）；
 * - 已采纳草稿的落成版本引用（`drafts.adopted_version_id`）。
 *
 * 草稿是作者私有的：这里只盘点计划 owner 自己的草稿；其他成员的私有草稿在彻底删除时
 * 直接撤回为墓碑，不阻塞 owner 删除计划。
 *
 * 本模块只做只读盘点，不删除任何数据；后续 purge 命令层依据结果先撤销/快照分享、
 * 清理或归档草稿，再删除计划投影与版本行。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 冻结分享引用。 */
export interface PurgeFrozenShareRef {
  id: string;
  frozen_version_id: string | null;
}

/** 未采纳草稿的基准版本引用。 */
export interface PurgeDraftBaselineRef {
  id: string;
  status: string;
  base_version_id: string;
}

/** 已采纳草稿的落成版本引用。 */
export interface PurgeAdoptedVersionRef {
  id: string;
  adopted_version_id: string;
}

/** 计划彻底清除前需要处理的引用清单。 */
export interface PlanPurgeReferences {
  frozenShareLinks: PurgeFrozenShareRef[];
  draftBaselines: PurgeDraftBaselineRef[];
  adoptedVersionRefs: PurgeAdoptedVersionRef[];
  /** 引用项总数；0 表示没有阻塞引用（仍须走常规在线清除流程）。 */
  blockers: number;
}

interface ShareRefRow extends Row {
  id: string;
  frozen_version_id: string | null;
}

interface DraftRefRow extends Row {
  id: string;
  status: string;
  base_version_id: string | null;
  adopted_version_id: string | null;
}

/** 盘点计划彻底清除前仍存在的冻结分享、草稿基线与已采纳引用。 */
export async function collectPlanPurgeReferences(
  db: Pick<Database, 'query'>,
  planId: string,
): Promise<PlanPurgeReferences> {
  const shares = await db.query<ShareRefRow>(
    `SELECT id, frozen_version_id
       FROM share_links
      WHERE plan_id = ? AND mode = 'frozen' AND revoked = 0
      ORDER BY id ASC`,
    [planId],
  );
  const drafts = await db.query<DraftRefRow>(
    `SELECT d.id, d.status, d.base_version_id, d.adopted_version_id
       FROM drafts d
       JOIN plans p ON p.id = d.plan_id
      WHERE d.plan_id = ? AND d.created_by = p.owner_user_id
      ORDER BY d.created_at ASC, d.id ASC`,
    [planId],
  );

  const frozenShareLinks = shares.rows.map((row) => ({
    id: row.id,
    frozen_version_id: row.frozen_version_id ?? null,
  }));
  const draftBaselines: PurgeDraftBaselineRef[] = [];
  const adoptedVersionRefs: PurgeAdoptedVersionRef[] = [];
  for (const row of drafts.rows) {
    if (row.adopted_version_id) {
      adoptedVersionRefs.push({ id: row.id, adopted_version_id: row.adopted_version_id });
    } else if (row.base_version_id) {
      draftBaselines.push({
        id: row.id,
        status: row.status,
        base_version_id: row.base_version_id,
      });
    }
  }
  return {
    frozenShareLinks,
    draftBaselines,
    adoptedVersionRefs,
    blockers: frozenShareLinks.length + draftBaselines.length + adoptedVersionRefs.length,
  };
}
