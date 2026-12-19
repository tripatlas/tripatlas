/**
 * 共享计划离线同步 API（/api/sync/v1/shared）。
 *
 * 账号成员在计划绑定到其所有者账号库后，可按计划读写操作日志：
 * - 读取：仅返回指定计划的快照 / 操作 / 冲突；
 * - 写入：操作进入所有者账号库，按有效成员角色与核心能力矩阵授权。
 */
import { Router, json, raw as expressRaw, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  applyOp,
  exportSnapshot,
  getProjectedRegister,
  parseRegisterPath,
  projectPlan,
  SyncKernelError,
  type MergeState,
  type PlanProjection,
  type SyncOp,
} from '@tripatlas/sync';
import { hasCapability, type Capability } from '@tripatlas/core/permissions';
import type { MemberRole } from '@tripatlas/core';
import type { Database, Tx } from '../../db/driver/types.js';
import { blobRootForDataDir, normalizeSha256, readBlobBytes, writeBlobBytes } from '../../blob/store.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import { requireDeviceCredential } from '../../middleware/deviceAuth.js';
import { readQuotaLimits } from './checkpoint.js';
import { assertProjectedEntityLimits } from './entityLimits.js';
import {
  ALLOWED_BLOB_MIME_TYPES,
  actorFrom,
  memberIsActive,
  loadAccountLinks,
  loadState,
  parseBody,
  parsePositiveIntParam,
  projectAndMaterialize,
  upsertOpReceipt,
  type SyncApiDeps,
} from './syncApi.js';
import { SyncLibraryRepository, type BindingRow, type LibraryRow } from './repository.js';

const SHARED_PULL_DEFAULT_LIMIT = 100;
const SHARED_PULL_MAX_LIMIT = 500;
const sharedPushSchema = z.object({
  ops: z.array(z.unknown()).min(1).max(200),
});

type SqlReader = Pick<Database, 'query'>;

interface SharedMembership {
  planId: string;
  binding: BindingRow;
  library: LibraryRow;
  memberId: string;
  role: MemberRole;
  userId: string;
}

function wrap(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

function roleOf(raw: unknown): MemberRole {
  return raw === 'owner' || raw === 'admin' || raw === 'participant' ? raw : ('unknown' as MemberRole);
}

async function findMembership(executor: SqlReader, planId: string, userId: string): Promise<SharedMembership | null> {
  const bindingRows = await executor.query<BindingRow>('SELECT * FROM plan_library_bindings WHERE plan_id = ?', [planId]);
  const binding = bindingRows.rows[0];
  if (!binding) return null;
  const purged = await executor.query<{ plan_id: string }>('SELECT plan_id FROM plan_purge_tombstones WHERE plan_id = ?', [planId]);
  if (purged.rows.length > 0) return null;
  const libraryRows = await executor.query<LibraryRow>('SELECT * FROM plan_libraries WHERE id = ?', [binding.library_id]);
  const library = libraryRows.rows[0];
  if (!library) return null;

  const linked = await executor.query<{ member_id: string; role: MemberRole | string }>(
    `SELECT pm.member_id, pm.role
       FROM plan_members pm
       JOIN plan_member_accounts pma
         ON pma.plan_id = pm.plan_id AND pma.member_id = pm.member_id
      WHERE pm.plan_id = ? AND pma.user_id = ? AND pm.status = 'active'
      ORDER BY pm.seq ASC, pm.member_id ASC
      LIMIT 1`,
    [planId, userId],
  );
  const linkedRow = linked.rows[0];
  if (linkedRow) {
    return {
      planId,
      binding,
      library,
      memberId: linkedRow.member_id,
      role: roleOf(linkedRow.role),
      userId,
    };
  }

  if (binding.owner_user_id === userId) {
    const owner = await executor.query<{ member_id: string }>(
      `SELECT member_id FROM plan_members
        WHERE plan_id = ? AND role = 'owner' AND status = 'active'
        ORDER BY seq ASC, member_id ASC LIMIT 1`,
      [planId],
    );
    const ownerRow = owner.rows[0];
    if (ownerRow) {
      return { planId, binding, library, memberId: ownerRow.member_id, role: 'owner', userId };
    }
  }
  return null;
}

function requireMembership(membership: SharedMembership | null, planId: string): SharedMembership {
  if (!membership) {
    throw AppError.forbidden({ reason: 'shared_plan_not_member', plan_id: planId }, '你不是该计划的有效成员');
  }
  return membership;
}

function resolvedValue(projection: PlanProjection, register: string): unknown {
  const item = getProjectedRegister(projection, register);
  return item.status === 'resolved' ? item.value : undefined;
}

function requireCapability(planId: string, register: string, role: MemberRole, capability: Capability): void {
  if (!hasCapability(role, capability)) {
    throw AppError.forbidden(
      {
        reason: 'shared_sync_capability_denied',
        plan_id: planId,
        register,
        capability,
        role,
      },
      '当前角色无权写入该寄存器',
    );
  }
}

function denyRegister(planId: string, register: string, reason: string, extra: Record<string, unknown> = {}): never {
  throw AppError.forbidden(
    { reason, plan_id: planId, register, ...extra },
    reason === 'expense_not_own' ? '参与成员只能操作自己付款的账单' : '当前角色无权写入该寄存器',
  );
}

function expenseAttachmentOwner(
  projection: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  attachmentId: string,
): { expenseId: string; payerId?: unknown } | null {
  for (const [register, projected] of Object.entries(projection.registers)) {
    if (projected.status !== 'resolved') continue;
    const match = /^expense\/([^/]+)\/revision$/.exec(register);
    if (!match) continue;
    const value = projected.value as { attachmentIds?: unknown; payerId?: unknown } | null;
    if (value && typeof value === 'object' && Array.isArray(value.attachmentIds) && value.attachmentIds.includes(attachmentId)) {
      return { expenseId: match[1]!, payerId: value.payerId };
    }
  }
  for (const write of writes) {
    let descriptor: ReturnType<typeof parseRegisterPath>;
    try {
      descriptor = parseRegisterPath(write.register);
    } catch {
      continue;
    }
    if (descriptor.kind !== 'expense' || descriptor.field !== 'revision') continue;
    const value = write.value as { attachmentIds?: unknown; payerId?: unknown } | null;
    if (value && typeof value === 'object' && Array.isArray(value.attachmentIds) && value.attachmentIds.includes(attachmentId)) {
      return { expenseId: descriptor.entityId, payerId: value.payerId };
    }
  }
  return null;
}

function attachmentOwner(
  projection: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  attachmentId: string,
): { payerId?: unknown } | null {
  const owner = expenseAttachmentOwner(projection, writes, attachmentId);
  return owner ? { payerId: owner.payerId } : null;
}

async function syncAttachmentBlobRefs(
  tx: Tx,
  libraryId: string,
  planId: string,
  projectionAfter: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  now: string,
): Promise<void> {
  for (const write of writes) {
    let descriptor: ReturnType<typeof parseRegisterPath>;
    try {
      descriptor = parseRegisterPath(write.register);
    } catch {
      continue;
    }
    if (descriptor.kind !== 'attachment') continue;
    const attachmentId = descriptor.entityId;
    if (descriptor.field === 'lifecycle') {
      const value = write.value as { deleted?: unknown } | null;
      if (value && value.deleted === true) {
        await tx.exec(
          'DELETE FROM sync_blob_refs WHERE library_id = ? AND plan_id = ? AND attachment_id = ?',
          [libraryId, planId, attachmentId],
        );
      }
      continue;
    }
    if (descriptor.field !== 'meta') continue;
    const meta = write.value as { sha256?: unknown } | null;
    const rawSha = typeof meta?.sha256 === 'string' ? meta.sha256.replace(/^sha256:/, '') : '';
    let sha: string;
    try {
      sha = normalizeSha256(rawSha);
    } catch {
      continue;
    }
    const owner = expenseAttachmentOwner(projectionAfter, writes, attachmentId);
    if (!owner) continue;
    const blob = await tx.query<{ sha256: string }>('SELECT sha256 FROM sync_blobs WHERE sha256 = ? LIMIT 1', [sha]);
    if (!blob.rows[0]) continue;
    await tx.exec(
      `INSERT INTO sync_blob_refs (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (ref_id) DO NOTHING`,
      [`${planId}:${attachmentId}:${sha}`, sha, libraryId, planId, attachmentId, owner.expenseId, now],
    );
  }
}

function authorizeRegisterWrite(
  planId: string,
  role: MemberRole,
  actorMemberId: string,
  projectionBefore: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  register: string,
  value: unknown,
): void {
  const descriptor = parseRegisterPath(register);
  switch (descriptor.kind) {
    case 'plan': {
      requireCapability(planId, register, role, descriptor.field === 'lifecycle' ? 'plan:delete' : 'itinerary:write');
      return;
    }
    case 'member': {
      const existingRole = resolvedValue(projectionBefore, `member/${descriptor.entityId}/role`);
      if (existingRole === 'owner') denyRegister(planId, register, 'owner_member_immutable');
      if (descriptor.field === 'role' && value === 'owner') denyRegister(planId, register, 'owner_role_forbidden');
      requireCapability(planId, register, role, 'member:manage');
      return;
    }
    case 'itineraryVersion': {
      requireCapability(planId, register, role, 'itinerary:write');
      return;
    }
    case 'attachment': {
      requireCapability(planId, register, role, 'expense:update');
      if (role === 'participant') {
        const owner = attachmentOwner(projectionBefore, writes, descriptor.entityId);
        if (owner && owner.payerId !== actorMemberId) {
          denyRegister(planId, register, 'expense_not_own', { attachment_id: descriptor.entityId });
        }
      }
      return;
    }
    case 'expense': {
      const existing = resolvedValue(projectionBefore, `expense/${descriptor.entityId}/revision`);
      const hasExisting = existing !== null && typeof existing === 'object';
      const capability: Capability = descriptor.field === 'lifecycle'
        ? 'expense:delete'
        : hasExisting ? 'expense:update' : 'expense:create';
      requireCapability(planId, register, role, capability);
      if (role === 'participant' && hasExisting) {
        const payerId = (existing as { payerId?: unknown }).payerId;
        if (payerId !== actorMemberId) {
          denyRegister(planId, register, 'expense_not_own', {
            expense_id: descriptor.entityId,
            payer_id: payerId ?? null,
          });
        }
      }
      return;
    }
  }
}

function authorizeSharedOp(
  planId: string,
  role: MemberRole,
  actorMemberId: string,
  projectionBefore: PlanProjection,
  op: SyncOp,
): void {
  const writes = Array.isArray(op.writes) ? op.writes : [];
  const seen = new Set<string>();
  for (const write of writes) {
    const register = String(write.register);
    seen.add(register);
    authorizeRegisterWrite(planId, role, actorMemberId, projectionBefore, writes, register, write.value);
  }
  if (op.resolution) {
    const register = op.resolution.register;
    if (!seen.has(register)) {
      const chosen = 'value' in op.resolution.chosen ? op.resolution.chosen.value : undefined;
      authorizeRegisterWrite(planId, role, actorMemberId, projectionBefore, writes, register, chosen);
    }
  }
}

export function createSharedSyncRouter(deps: SyncApiDeps): Router {
  const router = Router();
  const { db, config, logger, users, credentials } = deps;
  const deviceAuth = requireDeviceCredential({ users, credentials });
  const bodyLimit = Math.max(1024 * 1024, config.syncPushMaxOpBytes * 20);
  router.use(json({ limit: bodyLimit }));

  router.get('/plans', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const bindings = await db.query<BindingRow>('SELECT * FROM plan_library_bindings ORDER BY plan_id ASC');
    const plans: Array<Record<string, unknown>> = [];
    for (const binding of bindings.rows) {
      const membership = await findMembership(db, binding.plan_id, actor.userId);
      if (!membership) continue;
      plans.push({
        plan_id: membership.planId,
        library_id: membership.library.id,
        epoch: membership.library.epoch,
        library_seq: membership.library.library_seq,
        role: membership.role,
        member_id: membership.memberId,
      });
    }
    res.json({ plans });
  }));

  router.get('/plans/:planId/snapshot', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    const repo = new SyncLibraryRepository(db);
    const state = await loadState(repo, membership.library);
    const full = exportSnapshot(state);
    const planSnapshot = full.plans[planId];
    const snapshot = {
      ...full,
      plans: planSnapshot ? { [planId]: planSnapshot } : {},
    };
    res.json({
      plan_id: planId,
      library_id: membership.library.id,
      epoch: membership.library.epoch,
      library_seq: membership.library.library_seq,
      snapshot,
    });
  }));

  router.get('/plans/:planId/ops', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    if (req.query['since'] === undefined) {
      throw AppError.validation({ since: ['必须提供 since'] });
    }
    const since = parsePositiveIntParam(req.query['since'], 'since');
    const rawLimit = req.query['limit'] === undefined ? SHARED_PULL_DEFAULT_LIMIT : Number(req.query['limit']);
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > SHARED_PULL_MAX_LIMIT) {
      throw AppError.validation({ limit: [`必须是 1 到 ${SHARED_PULL_MAX_LIMIT} 的整数`] });
    }
    const limit = rawLimit;
    const library = membership.library;
    if (since > library.library_seq) {
      throw new AppError(409, 'CURSOR_AHEAD', {
        cursor: since,
        library_seq: library.library_seq,
        epoch: library.epoch,
      }, '同步游标超前于服务端当前序号');
    }
    const rows = await db.query<{ library_seq: number | string; plan_id: string; payload_json: string }>(
      `SELECT library_seq, plan_id, payload_json
         FROM sync_ops
        WHERE library_id = ? AND plan_id = ? AND library_seq > ?
        ORDER BY library_seq ASC
        LIMIT ?`,
      [library.id, planId, since, limit + 1],
    );
    const hasMore = rows.rows.length > limit;
    const slice = rows.rows.slice(0, limit);
    const ops = slice.map((row) => ({
      library_seq: Number(row.library_seq),
      plan_id: row.plan_id,
      op: JSON.parse(row.payload_json) as SyncOp,
    }));
    const lastSeq = ops.length > 0 ? ops[ops.length - 1]!.library_seq : since;
    res.json({
      plan_id: planId,
      library_id: library.id,
      epoch: library.epoch,
      library_seq: library.library_seq,
      ops,
      next_cursor: lastSeq,
      has_more: hasMore,
    });
  }));

  router.get('/plans/:planId/conflicts', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    const repo = new SyncLibraryRepository(db);
    const conflicts = await repo.listOpenConflicts(membership.library.id, planId);
    res.json({
      plan_id: planId,
      library_id: membership.library.id,
      library_seq: membership.library.library_seq,
      epoch: membership.library.epoch,
      conflicts,
    });
  }));

  const blobUploadMiddleware = expressRaw({ type: 'application/octet-stream', limit: config.maxUploadBytes });

  router.post('/plans/:planId/blobs', deviceAuth, blobUploadMiddleware, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    requireCapability(planId, 'attachment/meta', membership.role, 'expense:create');
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || body.byteLength === 0) {
      throw AppError.validation({ body: ['需要 application/octet-stream 非空请求体'] });
    }
    if (body.byteLength > config.maxUploadBytes) {
      throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', {
        reason: 'blob_too_large',
        max_bytes: config.maxUploadBytes,
      }, '附件超过大小上限');
    }
    let sha: string;
    try {
      sha = normalizeSha256(req.header('x-blob-sha256') ?? '');
    } catch {
      throw AppError.validation({ 'x-blob-sha256': ['需要 64 位十六进制 SHA-256'] });
    }
    const mimeType = (req.header('x-blob-mime') ?? '').trim().toLowerCase();
    if (!ALLOWED_BLOB_MIME_TYPES.has(mimeType)) {
      throw new AppError(400, 'VALIDATION_FAILED', { mime_type: mimeType }, '不支持的附件类型');
    }
    const libraryId = membership.library.id;
    const quota = await db.query<{ blob_count?: number | string; storage_bytes?: number | string }>(
      'SELECT blob_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
      [libraryId],
    );
    const usedBlobs = Number(quota.rows[0]?.blob_count ?? 0);
    const usedBytes = Number(quota.rows[0]?.storage_bytes ?? 0);
    const limits = await readQuotaLimits(db, libraryId);
    if (usedBlobs >= limits.max_blobs || usedBytes + body.byteLength > limits.max_storage_bytes) {
      throw new AppError(409, 'SYNC_QUOTA_EXCEEDED', { reason: 'quota_exceeded' }, '同步库配额不足');
    }
    let written: { sha256: string; byteSize: number };
    try {
      written = writeBlobBytes(blobRootForDataDir(config.dataDir), new Uint8Array(body), {
        expectedSha256: sha,
        expectedSize: body.byteLength,
        maxBytes: config.maxUploadBytes,
      });
    } catch (error) {
      const code = error instanceof Error ? error.name : 'blob_write_failed';
      throw new AppError(
        code === 'BlobStoreError' ? 400 : 500,
        code === 'BlobStoreError' ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR',
        { reason: 'blob_write_failed' },
        '附件写入失败',
      );
    }
    const now = nowIso();
    await db.transaction(async (tx) => {
      const inserted = await tx.exec(
        `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (sha256) DO NOTHING`,
        [written.sha256, written.byteSize, mimeType, `blob:${written.sha256}`, actor.userId, now],
      );
      if (inserted > 0) {
        await tx.exec(
          `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
           VALUES (?, ?, 0, 0, 1, ?)
           ON CONFLICT (library_id) DO UPDATE SET
             storage_bytes = sync_quota_usage.storage_bytes + excluded.storage_bytes,
             blob_count = sync_quota_usage.blob_count + 1,
             updated_at = excluded.updated_at`,
          [libraryId, written.byteSize, now],
        );
      }
    });
    res.status(201).json({ sha256: written.sha256, byte_size: written.byteSize, mime_type: mimeType });
  }));

  router.get('/plans/:planId/blobs/:sha256', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    let sha: string;
    try {
      sha = normalizeSha256(String(req.params['sha256'] ?? ''));
    } catch {
      throw AppError.notFound('附件不存在');
    }
    const rows = await db.query<{ byte_size: number | string; mime_type: string }>(
      `SELECT b.byte_size, b.mime_type
         FROM sync_blobs b
         JOIN sync_blob_refs r ON r.sha256 = b.sha256
        WHERE b.sha256 = ? AND r.library_id = ? AND r.plan_id = ?
        LIMIT 1`,
      [sha, membership.library.id, planId],
    );
    const row = rows.rows[0];
    if (!row) throw AppError.notFound('附件不存在');
    let bytes: Uint8Array;
    try {
      bytes = readBlobBytes(blobRootForDataDir(config.dataDir), sha);
    } catch {
      throw AppError.notFound('附件不存在');
    }
    const mimeType = String(row.mime_type ?? 'application/octet-stream').toLowerCase();
    res.setHeader('Content-Type', ALLOWED_BLOB_MIME_TYPES.has(mimeType) ? mimeType : 'application/octet-stream');
    res.setHeader('Content-Length', String(bytes.byteLength));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    if (!mimeType.startsWith('image/') || mimeType === 'image/svg+xml') {
      res.setHeader('Content-Disposition', 'attachment');
    }
    res.status(200).send(Buffer.from(bytes));
  }));

  router.post('/plans/:planId/ops', deviceAuth, wrap(async (req, res) => {
    const actor = actorFrom(req);
    const planId = String(req.params['planId'] ?? '');
    const body = parseBody(sharedPushSchema, req.body);
    const membership = requireMembership(await findMembership(db, planId, actor.userId), planId);
    const libraryId = membership.library.id;

    const results: Array<Record<string, unknown>> = [];
    for (const raw of body.ops) {
      const rawRecord = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const localResult = {
        op_id: typeof rawRecord['opId'] === 'string' ? rawRecord['opId'] : '',
        plan_id: planId,
      };
      try {
        if (!rawRecord['opId'] || typeof rawRecord['opId'] !== 'string') {
          throw new AppError(400, 'SYNC_INVALID_OP', { reason: 'op_id_required' }, '同步操作缺少 opId');
        }
        const rawBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
        if (rawBytes > config.syncPushMaxOpBytes) {
          throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', {
            reason: 'single_op_too_large',
            max_bytes: config.syncPushMaxOpBytes,
          }, '单个同步操作超过大小上限');
        }
        const result = await db.transaction(async (tx) => {
          const repo = new SyncLibraryRepository(tx);
          const library = await repo.lockLibrary(libraryId);
          if (!library) {
            throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号计划库不存在');
          }
          const now = nowIso();
          const state: MergeState = await loadState(repo, library);
          const rawOp = raw as SyncOp;
          if (rawOp.planId !== planId) {
            throw new AppError(400, 'SYNC_INVALID_OP', { reason: 'plan_mismatch', plan_id: planId }, '同步操作必须属于当前计划');
          }
          if (rawOp.libraryId !== library.id) {
            throw new AppError(409, 'SYNC_INVALID_OP', { reason: 'library_mismatch' }, '同步操作的目标库不匹配');
          }
          if (rawOp.actorMemberId !== membership.memberId) {
            throw AppError.forbidden({ reason: 'actor_member_mismatch', plan_id: planId }, '同步操作的成员身份与当前账号不符');
          }

          const projectionBefore = projectPlan(state, planId);
          const links = await loadAccountLinks(tx, planId, projectionBefore, membership.binding.owner_user_id);
          if (!memberIsActive(projectionBefore, rawOp.actorMemberId) || links[rawOp.actorMemberId] !== actor.userId) {
            throw AppError.forbidden({ reason: 'shared_plan_member_not_linked', plan_id: planId }, '当前账号未关联为该计划的有效成员');
          }

          const applied = applyOp(state, rawOp);
          if (applied.status === 'invalid' || applied.status === 'orphaned') {
            throw new AppError(400, applied.code ?? 'SYNC_INVALID_OP', { reason: applied.message ?? applied.status }, applied.message ?? '同步操作无效');
          }
          if (applied.status === 'deferred') {
            return {
              ...localResult,
              status: 'rejected_retryable',
              code: 'DEPENDENCY_DEFERRED',
              message: '同步操作依赖的前置操作尚未到达',
              missing: applied.missing ?? [],
            };
          }
          if (applied.status === 'duplicate') {
            const dupRows = await tx.query<{ library_seq: number | string }>(
              'SELECT library_seq FROM sync_ops WHERE library_id = ? AND op_id = ?',
              [library.id, rawOp.opId],
            );
            const seq = Number(dupRows.rows[0]?.library_seq ?? 0);
            return {
              ...localResult,
              status: 'duplicate',
              library_seq: seq,
              epoch: library.epoch,
            };
          }

          authorizeSharedOp(planId, membership.role, membership.memberId, projectionBefore, rawOp);
          assertProjectedEntityLimits(projectionBefore, config);

          const payloadJson = JSON.stringify(rawOp);
          const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
          const limits = await readQuotaLimits(tx, library.id);
          const usageRows = await tx.query<{ op_count: number | string; storage_bytes: number | string }>(
            'SELECT op_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
            [library.id],
          );
          const usage = usageRows.rows[0];
          if (
            Number(usage?.op_count ?? 0) + 1 > limits.max_ops
            || Number(usage?.storage_bytes ?? 0) + payloadBytes > limits.max_storage_bytes
          ) {
            throw new AppError(409, 'SYNC_QUOTA_EXCEEDED', { reason: 'library_quota_exceeded' }, '账号计划库已达到配额上限');
          }
          const planOpRows = await tx.query<{ total: number | string }>(
            'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND plan_id = ?',
            [library.id, planId],
          );
          if (Number(planOpRows.rows[0]?.total ?? 0) >= config.syncMaxOpsPerPlan) {
            throw new AppError(409, 'SYNC_QUOTA_EXCEEDED', { reason: 'plan_op_limit_exceeded' }, '计划操作数已达到上限');
          }

          const seqInfo = await repo.allocateLibrarySeq(library.id, now);
          await repo.insertOp({
            libraryId: library.id,
            librarySeq: seqInfo.librarySeq,
            opId: rawOp.opId,
            planId,
            replicaId: rawOp.replicaId,
            replicaSeq: rawOp.replicaSeq,
            lamport: rawOp.lamport,
            actorMemberId: rawOp.actorMemberId,
            actorUserId: actor.userId,
            deviceId: actor.deviceId,
            opType: 'sync.shared',
            payloadHash: rawOp.payloadHash,
            payloadJson,
            createdAt: now,
          });
          await projectAndMaterialize(tx, library, state, planId, membership.binding.owner_user_id, now);
          const rawWrites = Array.isArray(rawOp.writes) ? rawOp.writes : [];
          const projectionAfter = projectPlan(state, planId);
          await syncAttachmentBlobRefs(tx, library.id, planId, projectionAfter, rawWrites, now);
          await repo.upsertState({
            libraryId: library.id,
            epoch: library.epoch,
            librarySeq: seqInfo.librarySeq,
            stateJson: JSON.stringify(state),
            now,
          });
          await repo.bumpQuotaUsage(library.id, payloadBytes, now);
          const accepted = {
            ...localResult,
            status: 'accepted',
            library_seq: seqInfo.librarySeq,
            epoch: library.epoch,
            payload_hash: rawOp.payloadHash,
          };
          await upsertOpReceipt(tx, {
            libraryId: library.id,
            opId: rawOp.opId,
            planId,
            status: 'accepted',
            code: null,
            librarySeq: seqInfo.librarySeq,
            receipt: accepted,
            now,
          });
          return accepted;
        });
        results.push(result);
      } catch (error) {
        if (error instanceof AppError) {
          const result = error.status === 409 && error.code !== 'SYNC_INVALID_OP'
            ? {
                ...localResult,
                status: 'rejected_retryable',
                code: error.code,
                message: error.message,
                details: error.details,
              }
            : {
                ...localResult,
                status: 'rejected_permanent',
                code: error.code,
                message: error.message,
                details: error.details,
              };
          results.push(result);
        } else if (error instanceof SyncKernelError) {
          results.push({
            ...localResult,
            status: 'rejected_permanent',
            code: error.code,
            message: error.message,
          });
        } else {
          logger.error('sync.shared.op_failed', {
            plan_id: planId,
            user_id: actor.userId,
            error: error instanceof Error ? error.message : String(error),
          });
          results.push({
            ...localResult,
            status: 'rejected_retryable',
            code: 'INTERNAL_ERROR',
            message: '同步操作处理失败',
          });
        }
      }
    }

    const finalLibrary = await new SyncLibraryRepository(db).findLibraryById(libraryId);
    res.json({
      results,
      library_seq: finalLibrary?.library_seq ?? membership.library.library_seq,
      epoch: finalLibrary?.epoch ?? membership.library.epoch,
    });
  }));

  return router;
}
