/**
 * 草稿域仓储。
 *
 * 【不变量：草稿不进版本列表】本仓储**只**读写 `drafts` 表 ——
 * 一行 `itinerary_versions` 都不写（采纳时才由行程域 `createVersion` 落版本）。
 * 因此「草稿不可见」是物理保证，不是调用方的自觉。
 *
 * 【私有草稿】草稿属于「计划 × 作者账号」（`created_by` 为账号 id），在线路由只返回与
 * 修改当前账号自己的草稿；每次写入都会推进 `updated_at`、写入 `writer_id` 并分配该账号
 * 下一个 `sync_seq`，供设备端私有草稿通道增量拉取与 LWW 收敛。
 *
 * 【方言中立】布尔值不用布尔列（用状态文本），时间统一 ISO 8601 UTC 文本，
 * 主键一律应用层生成的 UUID 文本。
 */
import { bumpPrivateDraftTimestamp } from '@tripatlas/sync';

import type { Database, Row } from '../../db/driver/types.js';
import { allocatePrivateDraftSeq } from './privateSync.js';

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
  /** 行程作者态 JSON（唯一真源；读取时编译成只读视图）；撤回墓碑为空字符串。 */
  payload: string;
  /** 提示项 JSON 数组（可空）。 */
  issues: string | null;
  /** 来源通道（`ai_mcp` / `platform_ai` / `manual`）。 */
  source_channel: string;
  /** 状态：`pending` / `adopted` / `rejected` / `discarded` / `revoked`（过期由 `expires_at` 推导，不落库）。 */
  status: string;
  /** 打回时给 AI 的回话。 */
  reply: string | null;
  /** AI 提交草稿时附带的修改说明。 */
  ai_reply: string | null;
  /** 作者账号 id（旧数据可能为空，空归属草稿对任何账号不可见）。 */
  created_by: string | null;
  /** 创建时间（ISO 8601 UTC）。 */
  created_at: string;
  /** 过期时间（ISO 8601 UTC，= created_at + 30 天）。 */
  expires_at: string;
  /** 采纳后落成的版本 id。 */
  adopted_version_id: string | null;
  /** 最近写入时间（ISO 8601 UTC，LWW 第一排序键）。 */
  updated_at: string;
  /** 最近写入者：`server`（在线路由/命令层）或设备凭证 id。 */
  writer_id: string;
  /** 账号内单调序号（私有草稿拉取游标）。 */
  sync_seq: number;
  /** 撤回原因（仅 `revoked` 行非空）。 */
  revoked_reason: string | null;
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
  /** 写入者（缺省 `server`）。 */
  writerId?: string;
}

/** 在线写入的盖章参数：`at` 为本次操作时间，`writerId` 缺省 `server`。 */
export interface DraftWriteStamp {
  at: string;
  writerId?: string;
}

/** 设备私有草稿推送写入的完整行。 */
export interface DraftRemoteWrite {
  id: string;
  planId: string;
  versionNo: number;
  baseVersionId: string | null;
  payloadJson: string;
  issuesJson: string | null;
  sourceChannel: string;
  status: string;
  reply: string | null;
  aiReply: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  writerId: string;
  expiresAt: string;
  adoptedVersionId: string | null;
  revokedReason: string | null;
  syncSeq: number;
}

interface StampInput extends Row {
  created_by: string | null;
  updated_at: string;
}

/** 草稿仓储。 */
export class DraftRepository {
  constructor(private readonly db: Database) {}

  /**
   * 按 id 查草稿（**不限计划**：路由层先用它反查 `plan_id` 再做成员与作者鉴权）。
   *
   * @param draftId 草稿 id。
   */
  async findById(draftId: string): Promise<DraftRow | undefined> {
    const { rows } = await this.db.query<DraftRow>('SELECT * FROM drafts WHERE id = ?', [draftId]);
    return rows[0];
  }

  /**
   * 列出计划下某位作者自己的草稿（按创建时间倒序）。
   *
   * @param planId 计划 id。
   * @param createdBy 作者账号 id。
   * @param status 可选状态过滤。
   */
  async listByPlan(planId: string, createdBy: string, status?: string): Promise<DraftRow[]> {
    if (status) {
      const { rows } = await this.db.query<DraftRow>(
        `SELECT * FROM drafts
          WHERE plan_id = ? AND created_by = ? AND status = ?
          ORDER BY created_at DESC, id DESC`,
        [planId, createdBy, status],
      );
      return rows;
    }
    const { rows } = await this.db.query<DraftRow>(
      `SELECT * FROM drafts
        WHERE plan_id = ? AND created_by = ?
        ORDER BY created_at DESC, id DESC`,
      [planId, createdBy],
    );
    return rows;
  }

  /**
   * 列出作者账号在给定游标之后的草稿（含撤回墓碑），按账号内序号升序。
   *
   * @param userId 作者账号 id。
   * @param since 已拉取的最大序号（不含）。
   * @param limit 返回条数上限。
   */
  async listByAuthorSince(userId: string, since: number, limit: number): Promise<DraftRow[]> {
    const { rows } = await this.db.query<DraftRow>(
      `SELECT * FROM drafts
        WHERE created_by = ? AND sync_seq > ?
        ORDER BY sync_seq ASC, id ASC
        LIMIT ?`,
      [userId, since, limit],
    );
    return rows;
  }

  /** 插入草稿（同时分配账号内序号并写入 LWW 印章）。 */
  async create(input: DraftInsert): Promise<void> {
    const syncSeq = input.createdBy ? await allocatePrivateDraftSeq(this.db, input.createdBy) : 0;
    await this.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status,
                           reply, ai_reply, created_by, created_at, expires_at, adopted_version_id,
                           updated_at, writer_id, sync_seq, revoked_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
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
        input.createdAt,
        input.writerId ?? 'server',
        syncSeq,
      ],
    );
  }

  /**
   * 标记草稿已采纳（只允许从待确认或已打回迁移）。
   *
   * @param draftId 草稿 id。
   * @param versionId 采纳后落成的版本 id。
   * @param stamp 盖章参数。
   */
  async markAdopted(draftId: string, versionId: string, stamp: DraftWriteStamp): Promise<boolean> {
    const next = await this.nextStamp(draftId, stamp);
    if (!next) return false;
    const changed = await this.db.exec(
      `UPDATE drafts
          SET status = 'adopted', adopted_version_id = ?, updated_at = ?, writer_id = ?, sync_seq = ?
        WHERE id = ? AND status IN ('pending', 'rejected')`,
      [versionId, next.updatedAt, next.writerId, next.syncSeq, draftId],
    );
    return changed > 0;
  }

  /**
   * 标记草稿已打回（**草稿保留**，可再采纳 —— 规格 §2.5「打回」）。
   *
   * @param draftId 草稿 id。
   * @param reply 给 AI 的回话（可空）。
   * @param stamp 盖章参数。
   */
  async markRejected(draftId: string, reply: string | null, stamp: DraftWriteStamp): Promise<boolean> {
    const next = await this.nextStamp(draftId, stamp);
    if (!next) return false;
    const changed = await this.db.exec(
      `UPDATE drafts
          SET status = 'rejected', reply = ?, updated_at = ?, writer_id = ?, sync_seq = ?
        WHERE id = ? AND status IN ('pending', 'rejected')`,
      [reply, next.updatedAt, next.writerId, next.syncSeq, draftId],
    );
    return changed > 0;
  }

  /**
   * 更新草稿行程坐标与提示项（坐标补全 / 手动标点 / 重新解析用）。
   *
   * @param draftId 草稿 id。
   * @param input 新载荷与提示项 JSON。
   * @param stamp 盖章参数。
   * @returns 是否更新到待确认草稿（状态已变化时返回 false）。
   */
  async updateGeometry(
    draftId: string,
    input: { payloadJson: string; issuesJson: string | null },
    stamp: DraftWriteStamp,
  ): Promise<boolean> {
    const next = await this.nextStamp(draftId, stamp);
    if (!next) return false;
    const changed = await this.db.exec(
      `UPDATE drafts
          SET payload = ?, issues = ?, updated_at = ?, writer_id = ?, sync_seq = ?
        WHERE id = ? AND status = 'pending'`,
      [input.payloadJson, input.issuesJson, next.updatedAt, next.writerId, next.syncSeq, draftId],
    );
    return changed > 0;
  }

  /**
   * 更新待确认草稿的行程内容：写入新载荷/提示项并续期 30 天（reply 不变）。
   *
   * @param draftId 草稿 id。
   * @param input 新载荷、提示项 JSON 与新过期时间。
   * @param stamp 盖章参数。
   * @returns 是否更新到待确认草稿（状态已变化时返回 false）。
   */
  async updatePendingTrip(
    draftId: string,
    input: { payloadJson: string; issuesJson: string | null; expiresAt: string },
    stamp: DraftWriteStamp,
  ): Promise<boolean> {
    const next = await this.nextStamp(draftId, stamp);
    if (!next) return false;
    const changed = await this.db.exec(
      `UPDATE drafts
          SET payload = ?, issues = ?, expires_at = ?, updated_at = ?, writer_id = ?, sync_seq = ?
        WHERE id = ? AND status = 'pending'`,
      [
        input.payloadJson,
        input.issuesJson,
        input.expiresAt,
        next.updatedAt,
        next.writerId,
        next.syncSeq,
        draftId,
      ],
    );
    return changed > 0;
  }

  /**
   * 标记草稿已放弃（只允许从 pending 迁移；不落版本，列表不再出现）。
   *
   * @param draftId 草稿 id
   * @param stamp 盖章参数。
   * @returns 是否成功迁移
   */
  async markDiscarded(draftId: string, stamp: DraftWriteStamp): Promise<boolean> {
    const next = await this.nextStamp(draftId, stamp);
    if (!next) return false;
    const changed = await this.db.exec(
      `UPDATE drafts
          SET status = 'discarded', updated_at = ?, writer_id = ?, sync_seq = ?
        WHERE id = ? AND status = 'pending'`,
      [next.updatedAt, next.writerId, next.syncSeq, draftId],
    );
    return changed > 0;
  }

  /**
   * 写入设备推送的草稿行（插入或覆盖整行，`created_by` 以传入的归属账号为准）。
   *
   * LWW 判定与序号分配由调用方在事务内完成后传入。
   */
  async upsertRemoteDraft(input: DraftRemoteWrite): Promise<void> {
    await this.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status,
                           reply, ai_reply, created_by, created_at, expires_at, adopted_version_id,
                           updated_at, writer_id, sync_seq, revoked_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         plan_id = excluded.plan_id,
         version_no = excluded.version_no,
         base_version_id = excluded.base_version_id,
         payload = excluded.payload,
         issues = excluded.issues,
         source_channel = excluded.source_channel,
         status = excluded.status,
         reply = excluded.reply,
         ai_reply = excluded.ai_reply,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         adopted_version_id = excluded.adopted_version_id,
         updated_at = excluded.updated_at,
         writer_id = excluded.writer_id,
         sync_seq = excluded.sync_seq,
         revoked_reason = excluded.revoked_reason`,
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
        input.updatedAt,
        input.writerId,
        input.syncSeq,
        input.revokedReason,
      ],
    );
  }

  /** 取要写入行的序号与时间戳（时间戳严格晚于现有行，序号在作者账号内单调）。 */
  private async nextStamp(
    draftId: string,
    stamp: DraftWriteStamp,
  ): Promise<{ updatedAt: string; writerId: string; syncSeq: number } | undefined> {
    const { rows } = await this.db.query<StampInput>(
      'SELECT created_by, updated_at FROM drafts WHERE id = ?',
      [draftId],
    );
    const row = rows[0];
    if (!row) return undefined;
    const updatedAt = bumpPrivateDraftTimestamp(stamp.at, row.updated_at);
    const writerId = stamp.writerId ?? 'server';
    const syncSeq = row.created_by ? await allocatePrivateDraftSeq(this.db, row.created_by) : 0;
    return { updatedAt, writerId, syncSeq };
  }
}
