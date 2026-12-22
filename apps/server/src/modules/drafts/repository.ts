/**
 * 草稿域仓储。
 *
 * 【不变量：草稿不进版本列表】本仓储**只**读写 `drafts` 表 ——
 * 一行 `itinerary_versions` 都不写（采纳时才由行程域 `createVersion` 落版本）。
 * 因此「草稿不可见」是物理保证，不是调用方的自觉。
 *
 * 【方言中立】布尔值不用布尔列（用状态文本），时间统一 ISO 8601 UTC 文本，
 * 主键一律应用层生成的 UUID 文本。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 草稿行。 */
export interface DraftRow extends Row {
  /** 草稿 id。 */
  id: string;
  /** 关联计划。 */
  plan_id: string;
  /** 草稿基于的版本号（仅用于展示）。 */
  version_no: number;
  /** 草稿基准版本的稳定 ID（基线与冲突定位的唯一依据；首版草稿为 null）。 */
  base_version_id: string | null;
  /** 行程作者态 JSON（唯一真源；读取时编译成只读视图）。 */
  payload: string;
  /** 提示项 JSON 数组（可空）。 */
  issues: string | null;
  /** 来源通道（`ai_mcp` / `platform_ai` / `manual`）。 */
  source_channel: string;
  /** 状态：`pending` / `adopted` / `rejected`（过期由 `expires_at` 推导，不落库）。 */
  status: string;
  /** 打回时给 AI 的回话。 */
  reply: string | null;
  /** AI 提交草稿时附带的修改说明。 */
  ai_reply: string | null;
  /** 创建者成员 id。 */
  created_by: string | null;
  /** 创建时间（ISO 8601 UTC）。 */
  created_at: string;
  /** 过期时间（ISO 8601 UTC，= created_at + 30 天）。 */
  expires_at: string;
  /** 采纳后落成的版本 id。 */
  adopted_version_id: string | null;
}

/** 草稿插入入参。 */
export interface DraftInsert {
  id: string;
  planId: string;
  versionNo: number;
  baseVersionId: string | null;
  /** 行程作者态 JSON。 */
  payloadJson: string;
  issuesJson: string | null;
  sourceChannel: string;
  status: string;
  reply: string | null;
  /** AI 提交草稿时附带的修改说明。 */
  aiReply: string | null;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string;
  adoptedVersionId: string | null;
}

/** 草稿仓储。 */
export class DraftRepository {
  constructor(private readonly db: Database) {}

  /**
   * 按 id 查草稿（**不限计划**：路由层先用它反查 `plan_id` 再做成员鉴权）。
   *
   * @param draftId 草稿 id。
   */
  async findById(draftId: string): Promise<DraftRow | undefined> {
    const { rows } = await this.db.query<DraftRow>('SELECT * FROM drafts WHERE id = ?', [draftId]);
    return rows[0];
  }

  /**
   * 列出计划的草稿（按创建时间倒序）。
   *
   * @param planId 计划 id。
   * @param status 可选状态过滤（`pending` / `adopted` / `rejected`）。
   */
  async listByPlan(planId: string, status?: string): Promise<DraftRow[]> {
    if (status) {
      const { rows } = await this.db.query<DraftRow>(
        'SELECT * FROM drafts WHERE plan_id = ? AND status = ? ORDER BY created_at DESC, id DESC',
        [planId, status],
      );
      return rows;
    }
    const { rows } = await this.db.query<DraftRow>(
      'SELECT * FROM drafts WHERE plan_id = ? ORDER BY created_at DESC, id DESC',
      [planId],
    );
    return rows;
  }

  /** 插入草稿。 */
  async create(input: DraftInsert): Promise<void> {
    await this.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status,
                           reply, ai_reply, created_by, created_at, expires_at, adopted_version_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        input.versionNo,
        input.baseVersionId,
        input.payloadJson,
        input.issuesJson,
        input.sourceChannel,
        input.status,
        input.reply,
        input.aiReply,
        input.createdBy,
        input.createdAt,
        input.expiresAt,
        input.adoptedVersionId,
      ],
    );
  }

  /**
   * 标记草稿已采纳。
   *
   * @param draftId 草稿 id。
   * @param versionId 采纳后落成的版本 id。
   */
  async markAdopted(draftId: string, versionId: string): Promise<boolean> {
    const changed = await this.db.exec(
      "UPDATE drafts SET status = 'adopted', adopted_version_id = ? WHERE id = ? AND status != 'adopted'",
      [versionId, draftId],
    );
    return changed > 0;
  }

  /**
   * 标记草稿已打回（**草稿保留**，可再采纳 —— 规格 §2.5「打回」）。
   *
   * @param draftId 草稿 id。
   * @param reply 给 AI 的回话（可空）。
   */
  async markRejected(draftId: string, reply: string | null): Promise<void> {
    await this.db.exec("UPDATE drafts SET status = 'rejected', reply = ? WHERE id = ?", [reply, draftId]);
  }

  /**
   * 更新草稿行程坐标与提示项（坐标补全 / 手动标点 / 重新解析用）。
   *
   * @param draftId 草稿 id。
   * @param input 新载荷与提示项 JSON。
   * @returns 是否更新到待确认草稿（状态已变化时返回 false）。
   */
  async updateGeometry(
    draftId: string,
    input: { payloadJson: string; issuesJson: string | null },
  ): Promise<boolean> {
    const changed = await this.db.exec(
      "UPDATE drafts SET payload = ?, issues = ? WHERE id = ? AND status = 'pending'",
      [input.payloadJson, input.issuesJson, draftId],
    );
    return changed > 0;
  }

  /**
   * 标记草稿已放弃（只允许从 pending 迁移；不落版本，列表不再出现）。
   *
   * @param draftId 草稿 id
   * @returns 是否成功迁移
   */
  async markDiscarded(draftId: string): Promise<boolean> {
    const changed = await this.db.exec(
      "UPDATE drafts SET status = 'discarded' WHERE id = ? AND status = 'pending'",
      [draftId],
    );
    return changed > 0;
  }
}
