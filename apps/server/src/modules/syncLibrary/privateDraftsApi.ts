/**
 * 账号私有草稿同步端点（设备凭证鉴权）。
 *
 * 草稿只属于「计划 × 作者账号」，仅作者本人及其同账号设备可见，不属于任何计划库寄存器，
 * 也不写入同步操作日志：
 * - `POST /api/sync/v1/private-drafts/push`：按 LWW 写入作者自己的草稿（含撤回墓碑）；
 * - `GET  /api/sync/v1/private-drafts/pull`：按作者账号内单调序号 `sync_seq` 增量拉取。
 *
 * 其他协作者（含 owner/admin）无法通过本通道读写别人的草稿；服务端发起的撤回
 * （计划彻底清除、成员被移除或退出）写入 `revoked` 终态墓碑，由作者设备拉取收敛。
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  PRIVATE_DRAFT_REVOKE_REASONS,
  PRIVATE_DRAFT_STATUSES,
  PRIVATE_DRAFT_TIMESTAMP_PATTERN,
  bumpPrivateDraftTimestamp,
  privateDraftStatusRank,
  type PrivateDraftPullResponse,
  type PrivateDraftPushResponse,
  type PrivateDraftPushResult,
  type PrivateDraftRevokeReason,
  type PrivateDraftSyncStatus,
  type PrivateDraftWireDocument,
  type PrivateDraftWireRecord,
} from '@tripatlas/sync';

import type { Database } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';
import { AppError } from '../../lib/errors.js';
import { DraftRepository, type DraftRemoteWrite, type DraftRow } from '../drafts/repository.js';
import { allocatePrivateDraftSeq, checkPlanDraftAccess } from '../drafts/privateSync.js';

/** 单次 push 允许的最大草稿条数。 */
const PRIVATE_DRAFT_PUSH_MAX_ITEMS = 100;
/** pull 默认与最大条数。 */
const PRIVATE_DRAFT_PULL_DEFAULT_LIMIT = 100;
const PRIVATE_DRAFT_PULL_MAX_LIMIT = 500;

const timestampSchema = z
  .string()
  .regex(PRIVATE_DRAFT_TIMESTAMP_PATTERN, '时间戳必须为 ISO 8601 UTC 毫秒格式');
const nullableIdSchema = z.string().min(1).max(128).nullable();

const pushDocumentSchema = z
  .object({
    id: z.string().min(1).max(128),
    planId: z.string().min(1).max(128),
    baseVersionId: nullableIdSchema,
    versionNo: z.number().int().min(0).max(1_000_000),
    payload: z.string().nullable(),
    issues: z.string().nullable(),
    sourceChannel: z.string().min(1).max(64),
    status: z.enum(PRIVATE_DRAFT_STATUSES),
    reply: z.string().max(500).nullable(),
    aiReply: z.string().max(2000).nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    writerId: z.string().min(1).max(128),
    expiresAt: timestampSchema,
    adoptedVersionId: nullableIdSchema,
    revokedReason: z.enum(PRIVATE_DRAFT_REVOKE_REASONS).nullable(),
    baseSyncSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

const pushRequestSchema = z
  .object({
    drafts: z.array(pushDocumentSchema).max(PRIVATE_DRAFT_PUSH_MAX_ITEMS),
  })
  .strict();

/** 私有草稿路由依赖。 */
export interface PrivateDraftsRouterDeps {
  db: Database;
  /** 单条草稿文档允许的最大字节数。 */
  maxDocumentBytes: number;
  /** 服务端时钟（测试可注入）；缺省使用系统时间。 */
  now?: () => string;
}

function fieldErrors(error: z.ZodError): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'body';
    (errors[key] ??= []).push(issue.message);
  }
  return errors;
}

function parsePushDocuments(raw: unknown): PrivateDraftWireDocument[] {
  const parsed = pushRequestSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.validation(fieldErrors(parsed.error), '请求体校验失败');
  }
  return parsed.data.drafts as PrivateDraftWireDocument[];
}

function parseNonNegativeIntParam(raw: unknown, field: string): number {
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw AppError.validation({ [field]: ['必须是非负整数'] });
  }
  return value;
}

function deviceActor(req: Request): { userId: string } {
  if (!req.user || !req.deviceCredential) throw AppError.unauthorized();
  return { userId: req.user.id };
}

function toWireRecord(row: DraftRow): PrivateDraftWireRecord {
  return {
    id: row.id,
    planId: row.plan_id,
    baseVersionId: row.base_version_id,
    versionNo: Number(row.version_no),
    payload: row.payload.length > 0 ? row.payload : null,
    issues: row.issues,
    sourceChannel: row.source_channel,
    status: row.status as PrivateDraftSyncStatus,
    reply: row.reply,
    aiReply: row.ai_reply,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    writerId: row.writer_id,
    expiresAt: row.expires_at,
    adoptedVersionId: row.adopted_version_id,
    revokedReason: row.revoked_reason as PrivateDraftRevokeReason | null,
    syncSeq: Number(row.sync_seq),
  };
}

interface NormalizedDraft {
  status: PrivateDraftSyncStatus;
  payloadJson: string;
  issuesJson: string | null;
  sourceChannel: string;
  reply: string | null;
  aiReply: string | null;
  baseVersionId: string | null;
  adoptedVersionId: string | null;
  revokedReason: PrivateDraftRevokeReason | null;
}

/** 按状态归一化草稿字段：撤回墓碑不带任何正文与版本引用。 */
function normalizeDocument(item: PrivateDraftWireDocument): NormalizedDraft | { rejected: string } {
  if (item.status === 'revoked') {
    if (!item.revokedReason) return { rejected: 'revoked_reason_required' };
    return {
      status: 'revoked',
      payloadJson: '',
      issuesJson: null,
      sourceChannel: item.sourceChannel,
      reply: null,
      aiReply: null,
      baseVersionId: null,
      adoptedVersionId: null,
      revokedReason: item.revokedReason,
    };
  }
  if (item.payload === null || item.payload.length === 0) return { rejected: 'payload_required' };
  if (item.status === 'adopted' && !item.adoptedVersionId) return { rejected: 'adopted_version_required' };
  return {
    status: item.status,
    payloadJson: item.payload,
    issuesJson: item.issues,
    sourceChannel: item.sourceChannel,
    reply: item.reply,
    aiReply: item.aiReply,
    baseVersionId: item.baseVersionId,
    adoptedVersionId: item.status === 'adopted' ? item.adoptedVersionId : null,
    revokedReason: null,
  };
}

async function applyPushedDraft(
  db: Database,
  repo: DraftRepository,
  userId: string,
  item: PrivateDraftWireDocument,
  maxDocumentBytes: number,
  now: string,
): Promise<PrivateDraftPushResult> {
  if (Buffer.byteLength(JSON.stringify(item), 'utf8') > maxDocumentBytes) {
    return { id: item.id, outcome: 'rejected', code: 'too_large' };
  }
  const normalized = normalizeDocument(item);
  if ('rejected' in normalized) return { id: item.id, outcome: 'rejected', code: normalized.rejected };

  return db.transaction(async (): Promise<PrivateDraftPushResult> => {
    const existing = await repo.findById(item.id);
    if (existing && existing.created_by !== userId) {
      return { id: item.id, outcome: 'rejected', code: 'forbidden' };
    }
    if (existing && existing.plan_id !== item.planId) {
      return { id: item.id, outcome: 'rejected', code: 'plan_mismatch' };
    }
    if (existing) {
      const incomingRank = privateDraftStatusRank(item.status);
      const existingRank = privateDraftStatusRank(existing.status as PrivateDraftSyncStatus);
      const baseSyncSeq = item.baseSyncSeq ?? 0;
      if (
        incomingRank < existingRank ||
        (incomingRank === existingRank && baseSyncSeq !== Number(existing.sync_seq))
      ) {
        return {
          id: item.id,
          outcome: 'stale',
          syncSeq: Number(existing.sync_seq),
          updatedAt: existing.updated_at,
        };
      }
    }
    if (normalized.status === 'revoked' && !existing) {
      // 服务端没有这条草稿：撤回墓碑无需创建，客户端清理本地记录即可。
      return { id: item.id, outcome: 'stale', code: 'not_found' };
    }
    if (normalized.status !== 'revoked') {
      const access = await checkPlanDraftAccess(db, item.planId, userId);
      if (!access.allowed) return { id: item.id, outcome: 'rejected', code: 'plan_unavailable' };
    }
    const syncSeq = await allocatePrivateDraftSeq(db, userId);
    const updatedAt = bumpPrivateDraftTimestamp(now, existing?.updated_at ?? null);
    const write: DraftRemoteWrite = {
      id: item.id,
      planId: item.planId,
      versionNo: item.versionNo,
      baseVersionId: normalized.baseVersionId,
      payloadJson: normalized.payloadJson,
      issuesJson: normalized.issuesJson,
      sourceChannel: normalized.sourceChannel,
      status: normalized.status,
      reply: normalized.reply,
      aiReply: normalized.aiReply,
      createdBy: userId,
      createdAt: item.createdAt,
      updatedAt,
      writerId: item.writerId,
      expiresAt: item.expiresAt,
      adoptedVersionId: normalized.adoptedVersionId,
      revokedReason: normalized.revokedReason,
      syncSeq,
    };
    await repo.upsertRemoteDraft(write);
    return { id: item.id, outcome: 'applied', syncSeq, updatedAt };
  });
}

/**
 * 创建私有草稿子路由（挂载在 `/api/sync/v1/private-drafts`）。
 *
 * 复用 syncApi 的 `deviceAuth` 链：设备凭证鉴权 + 最低客户端版本校验。
 */
export function createPrivateDraftsRouter(
  deps: PrivateDraftsRouterDeps,
  deviceAuth: RequestHandler[],
): Router {
  const router = Router();
  const repo = new DraftRepository(deps.db);

  router.post('/push', ...deviceAuth, (req: Request, res: Response, next) => {
    void (async () => {
      const actor = deviceActor(req);
      const documents = parsePushDocuments(req.body);
      const now = (deps.now ?? nowIso)();
      const results: PrivateDraftPushResult[] = [];
      for (const item of documents) {
        results.push(
          await applyPushedDraft(deps.db, repo, actor.userId, item, deps.maxDocumentBytes, now),
        );
      }
      const body: PrivateDraftPushResponse = { results };
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(body);
    })().catch(next);
  });

  router.get('/pull', ...deviceAuth, (req: Request, res: Response, next) => {
    void (async () => {
      const actor = deviceActor(req);
      const since = parseNonNegativeIntParam(req.query['since'], 'since');
      const rawLimit =
        req.query['limit'] === undefined
          ? PRIVATE_DRAFT_PULL_DEFAULT_LIMIT
          : parseNonNegativeIntParam(req.query['limit'], 'limit');
      const limit = Math.min(Math.max(1, rawLimit), PRIVATE_DRAFT_PULL_MAX_LIMIT);
      const rows = await repo.listByAuthorSince(actor.userId, since, limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const drafts = page.map(toWireRecord);
      const nextCursor = drafts.length > 0 ? drafts[drafts.length - 1]!.syncSeq : since;
      const body: PrivateDraftPullResponse = { drafts, nextCursor, hasMore };
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(body);
    })().catch(next);
  });

  return router;
}
