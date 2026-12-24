/**
 * 同步协议 v1 服务端端点。
 *
 * 全部同步数据端点在设备凭证鉴权下工作；以账号计划库为边界，
 * 推送逐操作独立事务，拉取按 library_seq keyset 推进，首次绑定采用 begin/preview/confirm/cancel。
 */
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import {
  applyOp,
  checkSyncProtocolCompatibility,
  compareClientVersions,
  computeSnapshotForkMerge,
  currentSyncProtocolDescriptor,
  exportSnapshot,
  getProjectedRegister,
  isOriginCoveredByContext,
  listConflicts,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  SyncKernelError,
  type CausalContext,
  type ForkMergeStats,
  type MergeState,
  type OpOrigin,
  type PlanProjection,
  type RemotePlanEntry,
  type SyncOp,
} from '@tripatlas/sync';

import type { Config } from '../../config.js';
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { blobRootForDataDir, normalizeSha256, readBlobBytes, writeBlobBytes } from '../../blob/store.js';
import { readInstanceControlLenient } from '../../instance/identity.js';
import { writeAudit } from '../../lib/audit.js';
import { newToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { SERVER_VERSION } from '../../version.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { requireDeviceCredential } from '../../middleware/deviceAuth.js';
import { createPrivateDraftsRouter } from './privateDraftsApi.js';
import type { SessionRepository } from '../auth/repository.js';
import type { UserRepository } from '../auth/repository.js';
import type { DeviceCredentialRepository } from '../deviceCredentials/repository.js';
import {
  DEFAULT_QUOTA,
  buildSnapshotPayload,
  createCheckpoint,
  findLatestSnapshot,
  readQuotaLimits,
} from './checkpoint.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';
import { assertProjectedEntityLimits } from './entityLimits.js';
import { enrollExistingAccountPlans } from './autoEnroll.js';
import { SyncLibraryRepository, type LibraryRow } from './repository.js';
import {
  bindingStagingDir,
  cleanupBindingStagingDir,
  cleanupExpiredBindingStaging,
  publishBindingStagedBlobs,
  recordPublishedBindingBlobs,
  registerProjectionBlobRefs,
  type PublishedBindingBlob,
} from './bindingStaging.js';

export interface SyncApiDeps {
  db: Database;
  config: Config;
  logger: Logger;
  users: UserRepository;
  sessions?: SessionRepository;
  credentials: DeviceCredentialRepository;
}

interface BindingSessionRow extends Row {
  id: string;
  library_id: string;
  user_id: string;
  device_id: string;
  manifest_hash: string;
  epoch: number;
  library_seq: number;
  preview_token_hash: string;
  preview_hash: string;
  status: 'begun' | 'previewed' | 'confirmed' | 'cancelled' | 'expired';
  merge_stats_json: string | null;
  baseline_ops_json: string | null;
  created_at: string;
  expires_at: string;
  confirmed_at: string | null;
  cancelled_at: string | null;
}

const BINDING_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const PULL_DEFAULT_LIMIT = 100;
const PULL_MAX_LIMIT = 500;

function fieldErrors(error: z.ZodError): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : '_root';
    (fields[key] ??= []).push(issue.message);
  }
  return fields;
}

export function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.validation(fieldErrors(parsed.error), '请求体校验失败');
  }
  return parsed.data;
}

export function parsePositiveIntParam(raw: unknown, field: string): number {
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw AppError.validation({ [field]: ['必须是非负整数'] });
  }
  return value;
}

export function actorFrom(req: Request): { userId: string; deviceId: string; ip: string; userAgent: string | null; requestId: string } {
  const credential = req.deviceCredential;
  if (!req.user || !credential) throw AppError.unauthorized();
  return {
    userId: req.user.id,
    deviceId: credential.id,
    ip: req.ip ?? 'unknown',
    userAgent: req.get('user-agent') ?? null,
    requestId: req.requestId,
  };
}

export async function loadState(repo: SyncLibraryRepository, library: LibraryRow): Promise<MergeState> {
  const row = await repo.findState(library.id);
  if (row) return JSON.parse(row.state_json) as MergeState;
  return {
    libraryId: library.id,
    protocolVersion: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
    knowledge: { frontier: {}, sparse: [] },
    maxLamport: 0,
    plans: {},
    appliedOps: {},
    origins: {},
    purgedPlanIds: [],
  };
}

export function memberIsActive(projection: PlanProjection, memberId: string): boolean {
  if (!memberId) return false;
  const lifecycle = getProjectedRegister(projection, `member/${memberId}/lifecycle`);
  if (lifecycle.status === 'resolved') {
    const value = lifecycle.value as { status?: unknown } | null;
    if (value && typeof value === 'object' && value.status === 'left') return false;
  }
  const role = getProjectedRegister(projection, `member/${memberId}/role`);
  const profile = getProjectedRegister(projection, `member/${memberId}/profile`);
  return role.status === 'resolved' || profile.status === 'resolved';
}

export async function loadAccountLinks(
  executor: Pick<Database, 'query'>,
  planId: string,
  projection: PlanProjection,
  ownerUserId: string,
): Promise<Record<string, string | null>> {
  const rows = await executor.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [planId],
  );
  const links: Record<string, string | null> = {};
  let ownerLinked = false;
  for (const row of rows.rows) {
    links[row.member_id] = row.user_id;
    if (row.user_id === ownerUserId) ownerLinked = true;
  }
  if (!ownerLinked) {
    const ownerCandidates: string[] = [];
    for (const [path, register] of Object.entries(projection.registers)) {
      const match = /^member\/(.+)\/role$/.exec(path);
      if (match && register.status === 'resolved' && register.value === 'owner') {
        ownerCandidates.push(match[1] ?? '');
      }
    }
    if (ownerCandidates.length === 1 && ownerCandidates[0]) {
      links[ownerCandidates[0]] = ownerUserId;
    }
  }
  return links;
}

export async function projectAndMaterialize(
  tx: Tx,
  library: LibraryRow,
  state: MergeState,
  planId: string,
  ownerUserId: string,
  now: string,
): Promise<void> {
  const repo = new SyncLibraryRepository(tx);
  const projection = projectPlan(state, planId);
  const accountLinks = await loadAccountLinks(tx, planId, projection, ownerUserId);
  await materializeServerPlanProjection(tx, projection, {
    now,
    accountLinks,
    fallbackOwnerUserId: ownerUserId,
    libraryId: library.id,
  });
  const planConflicts = listConflicts(state).filter((conflict) => conflict.planId === planId);
  await repo.replaceConflicts(
    library.id,
    planId,
    planConflicts.map((conflict) => ({
      conflictId: conflict.conflictId,
      register: conflict.register,
      candidates: conflict.candidates,
    })),
    now,
  );
}

export async function upsertOpReceipt(
  executor: Pick<Database, 'exec'>,
  input: {
    libraryId: string;
    opId: string;
    planId: string | null;
    status: string;
    code: string | null;
    librarySeq: number | null;
    receipt: Record<string, unknown>;
    now: string;
  },
): Promise<void> {
  await executor.exec(
    `INSERT INTO sync_op_receipts
       (library_id, op_id, plan_id, status, code, library_seq, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (library_id, op_id) DO UPDATE SET
       plan_id = excluded.plan_id,
       status = excluded.status,
       code = excluded.code,
       library_seq = excluded.library_seq,
       receipt_json = excluded.receipt_json`,
    [
      input.libraryId,
      input.opId,
      input.planId,
      input.status,
      input.code,
      input.librarySeq,
      JSON.stringify(input.receipt),
      input.now,
    ],
  );
}

async function assertPlanBindableByAccount(
  executor: Pick<Database, 'query'>,
  planId: string,
  libraryId: string,
  actorUserId: string,
): Promise<void> {
  const bindings = await executor.query<{ library_id: string }>(
    'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  const boundLibraryId = bindings.rows[0]?.library_id;
  if (boundLibraryId && boundLibraryId !== libraryId) {
    throw new AppError(
      403,
      'FORBIDDEN',
      { reason: 'plan_bound_to_other_library', plan_id: planId },
      '计划已绑定到其他同步计划库',
    );
  }
  const plans = await executor.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM plans WHERE id = ?',
    [planId],
  );
  const ownerUserId = plans.rows[0]?.owner_user_id;
  if (ownerUserId && ownerUserId !== actorUserId) {
    throw new AppError(
      403,
      'FORBIDDEN',
      { reason: 'plan_owned_by_other_account', plan_id: planId },
      '计划属于其他账号',
    );
  }
}

/** 推送前校验目标计划属于当前库账号或已绑定当前库；返回拒绝原因或 null。 */
async function pushPlanAccessDenial(
  executor: Pick<Database, 'query'>,
  planId: string,
  libraryId: string,
  actorUserId: string,
): Promise<{ reason: string; message: string } | null> {
  const bindings = await executor.query<{ library_id: string }>(
    'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  const boundLibraryId = bindings.rows[0]?.library_id;
  if (boundLibraryId && boundLibraryId !== libraryId) {
    return { reason: 'plan_bound_to_other_library', message: '计划已绑定到其他同步计划库' };
  }
  if (boundLibraryId !== libraryId) {
    const plans = await executor.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    const ownerUserId = plans.rows[0]?.owner_user_id;
    if (ownerUserId && ownerUserId !== actorUserId) {
      return { reason: 'plan_owned_by_other_account', message: '禁止写入其他账号的计划' };
    }
  }
  return null;
}

function projectionHasActiveOwner(projection: PlanProjection): boolean {
  for (const [path, register] of Object.entries(projection.registers)) {
    if (!path.endsWith('/role') || register.status !== 'resolved' || register.value !== 'owner') continue;
    const lifecyclePath = `${path.slice(0, -'/role'.length)}/lifecycle`;
    const lifecycle = getProjectedRegister(projection, lifecyclePath);
    if (lifecycle.status === 'resolved') {
      const value = lifecycle.value as { status?: unknown } | null;
      if (value && typeof value === 'object' && value.status === 'left') continue;
    }
    return true;
  }
  return false;
}

function readStringField(raw: Record<string, unknown>, field: string): string | null {
  const value = raw[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readPositiveIntField(raw: Record<string, unknown>, field: string): number | null {
  const value = raw[field];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function readOrigin(raw: Record<string, unknown>): OpOrigin | null {
  const replicaId = readStringField(raw, 'replicaId');
  const replicaSeq = readPositiveIntField(raw, 'replicaSeq');
  if (!replicaId || !replicaSeq) return null;
  return { replicaId, replicaSeq };
}

function contextCoversOrigin(raw: Record<string, unknown>, origin: OpOrigin): boolean {
  const context = raw['causalContext'] as CausalContext | undefined;
  if (!context || typeof context !== 'object') return false;
  try {
    return isOriginCoveredByContext(context, origin);
  } catch {
    return false;
  }
}

function readSessionById(tx: Pick<Database, 'query'>, id: string): Promise<BindingSessionRow | undefined> {
  return tx
    .query<BindingSessionRow>('SELECT * FROM sync_binding_sessions WHERE id = ?', [id])
    .then((result) => result.rows[0]);
}

async function markSessionExpired(executor: Pick<Database, 'exec'>, id: string, _now: string): Promise<void> {
  await executor.exec(
    "UPDATE sync_binding_sessions SET status = 'expired' WHERE id = ? AND status IN ('begun', 'previewed')",
    [id],
  );
}

function sessionToPreview(session: BindingSessionRow) {
  return {
    binding_session_id: session.id,
    library_id: session.library_id,
    manifest_hash: session.manifest_hash,
    epoch: session.epoch,
    library_seq: session.library_seq,
    status: session.status,
    preview_hash: session.preview_hash,
    stats: session.merge_stats_json ? (JSON.parse(session.merge_stats_json) as ForkMergeStats) : null,
    baseline_ops_count: session.baseline_ops_json ? (JSON.parse(session.baseline_ops_json) as SyncOp[]).length : 0,
    expires_at: session.expires_at,
    confirmed_at: session.confirmed_at,
  };
}

function remotePlansFromState(state: MergeState): Record<string, RemotePlanEntry> {
  const snapshot = exportSnapshot(state);
  const remote: Record<string, RemotePlanEntry> = {};
  for (const [planId, plan] of Object.entries(snapshot.plans)) {
    const projection = projectPlan(state, planId);
    let ownerMemberId: string | undefined;
    const ownerCandidates: string[] = [];
    for (const [path, register] of Object.entries(projection.registers)) {
      const match = /^member\/(.+)\/role$/.exec(path);
      if (!match || !match[1]) continue;
      if (register.status !== 'resolved' || register.value !== 'owner') continue;
      const lifecycle = getProjectedRegister(projection, `member/${match[1]}/lifecycle`);
      const lifecycleValue = lifecycle.status === 'resolved' ? (lifecycle.value as { status?: unknown } | null) : null;
      if (lifecycleValue && typeof lifecycleValue === 'object' && lifecycleValue.status === 'left') continue;
      ownerCandidates.push(match[1]);
    }
    if (ownerCandidates.length === 1) ownerMemberId = ownerCandidates[0];
    remote[planId] = ownerMemberId ? { ownerMemberId, registers: plan.registers } : { registers: plan.registers };
  }
  return remote;
}

export function createSyncV1Router(deps: SyncApiDeps): Router {
  const router = Router();
  const { db, config, logger, users, credentials } = deps;
  const enforceClientVersion: RequestHandler = (req, _res, next) => {
    const raw = req.header('x-tripatlas-client-version');
    const clientVersion = typeof raw === 'string' ? raw.trim() : '';
    const descriptor = currentSyncProtocolDescriptor();
    const comparison = compareClientVersions(clientVersion, descriptor.minClientVersion);
    if (comparison === null || comparison < 0) {
      const server = {
        ...descriptor,
        serverVersion: SERVER_VERSION,
        recommendedClientVersion: SERVER_VERSION,
      };
      next(
        new AppError(
          400,
          'CLIENT_VERSION_TOO_OLD',
          { server, serverVersion: SERVER_VERSION, recommendedClientVersion: SERVER_VERSION, reason: 'CLIENT_VERSION_TOO_OLD' },
          '当前应用版本低于同步要求的最低版本',
        ),
      );
      return;
    }
    next();
  };
  const deviceAuth: RequestHandler[] = [
    requireDeviceCredential({ users, credentials }),
    enforceClientVersion,
  ];

  // 同步端点独立于全局 JSON 限制：先拒绝压缩请求体，再按同步上限解析 JSON。
  router.use((req: Request, _res: Response, next: NextFunction) => {
    const encoding = String(req.headers['content-encoding'] ?? '').trim().toLowerCase();
    if (encoding && encoding !== 'identity') {
      next(new AppError(415, 'VALIDATION_FAILED', { reason: 'content_encoding_not_supported' }, '不支持压缩请求体'));
      return;
    }
    next();
  });
  router.use(express.json({ limit: config.syncPushBodyLimit, strict: true }));
  router.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.body === undefined) {
      next();
      return;
    }
    if (measureJsonDepth(req.body) > config.syncJsonDepth) {
      next(
        new AppError(
          413,
          'SYNC_QUOTA_EXCEEDED',
          { reason: 'json_depth_exceeded', max_depth: config.syncJsonDepth },
          'JSON 嵌套层级超过上限',
        ),
      );
      return;
    }
    next();
  });

  // 按 IP、设备与账号的固定窗口限流（内存实现，单实例部署）。
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  router.use((req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const now = Date.now();
      const windowMs = config.syncRateWindowMs;
      if (rateBuckets.size > 2000) {
        for (const [key, bucket] of rateBuckets) {
          if (now - bucket.windowStart >= windowMs) rateBuckets.delete(key);
        }
      }
      const checks: Array<{ key: string; scope: string; max: number }> = [];
      if (config.syncRateMaxPerIp > 0) {
        checks.push({ key: `ip:${req.ip ?? 'unknown'}`, scope: 'ip', max: config.syncRateMaxPerIp });
      }
      const token = readBearerToken(req);
      if (token && config.syncRateMaxPerDevice > 0) {
        const credential = await credentials.findByTokenHash(sha256(token));
        if (credential) {
          checks.push({ key: `device:${credential.id}`, scope: 'device', max: config.syncRateMaxPerDevice });
          checks.push({ key: `account:${credential.user_id}`, scope: 'account', max: config.syncRateMaxPerDevice });
        }
      }
      for (const check of checks) {
        const existing = rateBuckets.get(check.key);
        const bucket =
          !existing || now - existing.windowStart >= windowMs
            ? { windowStart: now, count: 0 }
            : existing;
        if (bucket.count >= check.max) {
          const retryAfterMs = Math.max(0, bucket.windowStart + windowMs - now);
          rateBuckets.set(check.key, bucket);
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
          next(
            new AppError(
              429,
              'RATE_LIMITED',
              { reason: 'rate_limited', scope: check.scope, retry_after_ms: retryAfterMs },
              '同步请求过于频繁，请稍后重试',
            ),
          );
          return;
        }
        bucket.count += 1;
        rateBuckets.set(check.key, bucket);
      }
      next();
    })().catch(next);
  });

  // 账号私有草稿通道：不依赖计划库绑定，仅按作者账号隔离。
  router.use(
    '/private-drafts',
    createPrivateDraftsRouter({ db, maxDocumentBytes: config.syncPushBodyLimit }, deviceAuth),
  );

  const protocolQuerySchema = z.object({
    protocol_version: z.string().optional(),
    merge_rules_version: z.string().optional(),
    client_version: z.string().optional(),
  });

  router.get('/protocol', async (req, res) => {
    const parsedQuery = protocolQuerySchema.safeParse(req.query ?? {});
    if (!parsedQuery.success) {
      throw AppError.validation(fieldErrors(parsedQuery.error));
    }
    const descriptor = {
      ...currentSyncProtocolDescriptor(),
      serverVersion: SERVER_VERSION,
      recommendedClientVersion: SERVER_VERSION,
    };
    if (
      parsedQuery.data.protocol_version !== undefined ||
      parsedQuery.data.merge_rules_version !== undefined ||
      parsedQuery.data.client_version !== undefined
    ) {
      const compatibility = checkSyncProtocolCompatibility({
        protocolVersion: Number(parsedQuery.data.protocol_version ?? descriptor.protocolVersion),
        mergeRulesVersion: Number(parsedQuery.data.merge_rules_version ?? descriptor.mergeRulesVersion),
        clientVersion: parsedQuery.data.client_version ?? descriptor.minClientVersion,
      });
      if (!compatibility.compatible) {
        const server = {
          ...compatibility.server,
          serverVersion: SERVER_VERSION,
          recommendedClientVersion: SERVER_VERSION,
        };
        throw new AppError(
          400,
          compatibility.code,
          {
            server,
            serverVersion: SERVER_VERSION,
            recommendedClientVersion: SERVER_VERSION,
            reason: compatibility.code,
          },
          compatibility.message,
        );
      }
    }
    const control = readInstanceControlLenient(config.dataDir);
    res.json({
      instance_id: control?.instanceId ?? null,
      ...descriptor,
      quota: { ...DEFAULT_QUOTA },
    });
  });

  router.get('/snapshot', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const repo = new SyncLibraryRepository(db);
    const library = await repo.findLibraryByAccount(actor.userId);
    if (!library) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号尚未建立同步计划库');
    }
    const persisted = await findLatestSnapshot(db, library.id);
    if (
      persisted &&
      persisted.epoch === library.epoch &&
      persisted.librarySeq === library.library_seq
    ) {
      res.json(persisted.payload);
      return;
    }
    const state = await loadState(repo, library);
    const payload = await buildSnapshotPayload(db, {
      library,
      state,
      librarySeq: library.library_seq,
    });
    res.json(payload);
  });

  router.get('/pull', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    if (req.query['since'] === undefined) {
      throw AppError.validation({ since: ['必须提供 since'] });
    }
    const since = parsePositiveIntParam(req.query['since'], 'since');
    const rawLimit = req.query['limit'] === undefined ? PULL_DEFAULT_LIMIT : Number(req.query['limit']);
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > PULL_MAX_LIMIT) {
      throw AppError.validation({ limit: [`limit 必须是 1-${PULL_MAX_LIMIT} 的整数`] });
    }
    const repo = new SyncLibraryRepository(db);
    const library = await repo.findLibraryByAccount(actor.userId);
    if (!library) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号尚未建立同步计划库');
    }
    if (since > library.library_seq) {
      throw new AppError(
        409,
        'CURSOR_AHEAD',
        { cursor: since, library_seq: library.library_seq, epoch: library.epoch },
        '拉取游标超前于服务端计划库',
      );
    }
    const latestSnapshot = await findLatestSnapshot(db, library.id);
    if (
      latestSnapshot &&
      latestSnapshot.epoch === library.epoch &&
      since < latestSnapshot.librarySeq
    ) {
      throw new AppError(
        409,
        'SNAPSHOT_REQUIRED',
        {
          reason: 'checkpoint_compacted',
          cursor: since,
          snapshot_seq: latestSnapshot.librarySeq,
          library_seq: library.library_seq,
          epoch: library.epoch,
        },
        '同步日志已压缩，请按快照引导后再继续拉取',
      );
    }
    const rows = await db.query<{ library_seq: number | string; plan_id: string; payload_json: string }>(
      'SELECT library_seq, plan_id, payload_json FROM sync_ops WHERE library_id = ? AND library_seq > ? ORDER BY library_seq ASC LIMIT ?',
      [library.id, since, rawLimit + 1],
    );
    const hasMore = rows.rows.length > rawLimit;
    const page = rows.rows.slice(0, rawLimit);
    const state = await loadState(repo, library);
    const purged = new Set(state.purgedPlanIds);
    const ops = page
      .filter((row) => !purged.has(row.plan_id))
      .map((row) => ({
        library_seq: Number(row.library_seq),
        plan_id: row.plan_id,
        op: JSON.parse(row.payload_json) as SyncOp,
      }));
    const last = page[page.length - 1];
    const nextCursor = last ? Number(last.library_seq) : since;
    res.json({
      ops,
      next_cursor: nextCursor,
      library_seq: library.library_seq,
      epoch: library.epoch,
      has_more: hasMore,
    });
  });

  router.get('/conflicts', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const repo = new SyncLibraryRepository(db);
    const library = await repo.findLibraryByAccount(actor.userId);
    if (!library) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号尚未建立同步计划库');
    }
    const planId = typeof req.query['plan_id'] === 'string' && req.query['plan_id'].length > 0 ? req.query['plan_id'] : undefined;
    const rows = await repo.listOpenConflicts(library.id, planId);
    res.json({
      library_id: library.id,
      library_seq: library.library_seq,
      epoch: library.epoch,
      conflicts: rows.map((row) => ({
        plan_id: row.plan_id,
        register: row.register,
        conflict_id: row.conflict_id,
        candidates: JSON.parse(row.candidates_json) as unknown[],
        created_at: row.created_at,
        updated_at: row.updated_at,
      })),
    });
  });

  // ---------------------------------------------------------------------------
  // 绑定会话：begin / preview / confirm / cancel
  // ---------------------------------------------------------------------------

  const beginSchema = z
    .object({
      manifest_hash: z.string().min(1).max(200),
      plan_ids: z.array(z.string().min(1).max(120)).max(200).optional(),
    })
    .strict();

  router.post('/bind/begin', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const body = parseBody(beginSchema, req.body);
    const now = nowIso();
    const result = await db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const library = await repo.lockLibrary((await repo.ensureLibrary(actor.userId, () => newId('lib'), now)).id);
      if (!library) throw new Error('library missing');
      // 首次绑定准备：将账号自有的未入库活跃计划基线化进个人计划库。
      await enrollExistingAccountPlans(tx, repo, library, actor.userId, now, config);
      const currentLibrary = (await repo.lockLibrary(library.id)) ?? library;
      const sessionId = newId('bind');
      const previewToken = newToken(32);
      const expiresAt = new Date(Date.now() + BINDING_SESSION_TTL_MS).toISOString();
      const quota = await readQuotaLimits(tx, currentLibrary.id);
      await tx.exec(
        `INSERT INTO sync_binding_sessions
           (id, library_id, user_id, device_id, manifest_hash, epoch, library_seq, preview_token_hash, preview_hash,
            status, merge_stats_json, baseline_ops_json, created_at, expires_at, confirmed_at, cancelled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'begun', NULL, NULL, ?, ?, NULL, NULL)`,
        [sessionId, currentLibrary.id, actor.userId, actor.deviceId, body.manifest_hash, currentLibrary.epoch, currentLibrary.library_seq, sha256(previewToken), now, expiresAt],
      );
      return {
        binding_session_id: sessionId,
        library_id: currentLibrary.id,
        epoch: currentLibrary.epoch,
        library_seq: currentLibrary.library_seq,
        protocol_version: currentLibrary.protocol_version ?? SYNC_PROTOCOL_VERSION,
        merge_rules_version: currentLibrary.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
        preview_token: previewToken,
        expires_at: expiresAt,
        quota,
      };
    });
    res.status(201).json(result);
  });

  const previewSchema = z
    .object({
      binding_session_id: z.string().min(1),
      preview_token: z.string().min(1),
      manifest_hash: z.string().min(1).max(200),
      local_plans: z.record(z.string(), z.record(z.string(), z.unknown())),
    })
    .strict();

  router.post('/bind/preview', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const body = parseBody(previewSchema, req.body);
    const result = await db.transaction(async (tx) => {
      const session = await readSessionById(tx, body.binding_session_id);
      if (!session || session.user_id !== actor.userId || session.device_id !== actor.deviceId) {
        throw AppError.notFound('绑定会话不存在');
      }
      const now = nowIso();
      const stale = (reason: string, extra: Record<string, unknown> = {}): AppError =>
        new AppError(409, 'PREVIEW_STALE', { reason, binding_session_id: session.id, ...extra }, '绑定预览已过期，请重新开启绑定会话');
      if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'confirmed') {
        throw stale('session_closed');
      }
      if (session.preview_token_hash !== sha256(body.preview_token)) {
        throw new AppError(403, 'FORBIDDEN', { reason: 'invalid_preview_token' }, '预览令牌无效');
      }
      if (Date.parse(session.expires_at) <= Date.now()) {
        await markSessionExpired(tx, session.id, now);
        throw stale('session_expired');
      }
      if (session.manifest_hash !== body.manifest_hash) {
        throw stale('manifest_changed');
      }
      const repo = new SyncLibraryRepository(tx);
      const library = await repo.lockLibrary(session.library_id);
      if (!library) throw stale('library_missing');
      for (const planId of Object.keys(body.local_plans)) {
        await assertPlanBindableByAccount(tx, planId, library.id, actor.userId);
      }
      if (library.epoch !== session.epoch || library.library_seq !== session.library_seq) {
        await markSessionExpired(tx, session.id, now);
        throw stale('library_changed', {
          expected_epoch: session.epoch,
          expected_library_seq: session.library_seq,
          current_epoch: library.epoch,
          current_library_seq: library.library_seq,
        });
      }
      const state = await loadState(repo, library);
      const remotePlans = remotePlansFromState(state);
      let forkResult;
      try {
        forkResult = computeSnapshotForkMerge({
          libraryId: library.id,
          protocolVersion: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
          bindingSessionId: session.id,
          localPlans: body.local_plans,
          remotePlans,
        });
      } catch (error) {
        if (error instanceof SyncKernelError) {
          const code = error.code;
          const status = code === 'MISSING_LOCAL_OWNER' || code === 'MULTIPLE_LOCAL_OWNERS' || code === 'MISSING_REMOTE_OWNER' || code === 'OWNER_MEMBER_ID_COLLISION' ? 409 : 400;
          throw new AppError(status, code as never, { reason: code, ...(error.details ?? {}) }, error.message);
        }
        throw error;
      }
      await tx.exec(
        `UPDATE sync_binding_sessions
            SET preview_token_hash = ?, preview_hash = ?, status = 'previewed',
                merge_stats_json = ?, baseline_ops_json = ?
          WHERE id = ?`,
        [
          session.preview_token_hash,
          forkResult.previewHash,
          JSON.stringify(forkResult.stats),
          JSON.stringify(forkResult.ops),
          session.id,
        ],
      );
      const saved = await readSessionById(tx, session.id);
      return {
        ...(saved ? sessionToPreview(saved) : { binding_session_id: session.id }),
        protocol_version: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
        merge_rules_version: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
        conflicts_introduced: forkResult.conflictsIntroduced,
        quota: await readQuotaLimits(tx, library.id),
      };
    });
    res.json(result);
  });

  const confirmSchema = z
    .object({
      binding_session_id: z.string().min(1),
      preview_token: z.string().min(1),
      manifest_hash: z.string().min(1).max(200),
      preview_hash: z.string().min(1),
    })
    .strict();

  const bindingStagedUploadPrecheck = async (req: Request, res: Response, next: NextFunction) => {
    try {
      await cleanupExpiredBindingStaging(db, config, nowIso());
      const actor = actorFrom(req);
      const session = await readSessionById(db, String(req.params['bindingSessionId'] ?? ''));
      if (!session || session.user_id !== actor.userId || session.device_id !== actor.deviceId) {
        throw AppError.notFound('绑定会话不存在');
      }
      const token = String(req.headers['x-preview-token'] ?? '').trim();
      if (!token || session.preview_token_hash !== sha256(token)) {
        throw new AppError(403, 'FORBIDDEN', { reason: 'invalid_preview_token' }, '预览令牌无效');
      }
      if (session.status === 'expired' || session.status === 'cancelled' || session.status === 'confirmed') {
        throw new AppError(
          409,
          'PREVIEW_STALE',
          { reason: 'session_closed', binding_session_id: session.id, status: session.status },
          '绑定会话已关闭，请重新开启绑定会话',
        );
      }
      if (session.status !== 'previewed') {
        throw new AppError(
          409,
          'PREVIEW_STALE',
          { reason: 'session_not_previewed', binding_session_id: session.id },
          '请先完成绑定预览再上传附件',
        );
      }
      if (session.expires_at <= nowIso()) {
        await markSessionExpired(db, session.id, nowIso());
        cleanupBindingStagingDir(config.dataDir, session.id);
        throw new AppError(
          409,
          'PREVIEW_STALE',
          { reason: 'session_expired', binding_session_id: session.id },
          '绑定会话已过期，请重新开启绑定会话',
        );
      }
      const encoding = String(req.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        throw new AppError(415, 'VALIDATION_FAILED', { reason: 'content_encoding_not_supported' }, '不支持压缩请求体');
      }
      const contentLengthHeader = req.headers['content-length'];
      const contentLength =
        typeof contentLengthHeader === 'string' && /^\d+$/.test(contentLengthHeader)
          ? Number(contentLengthHeader)
          : null;
      if (contentLength !== null && contentLength > config.maxUploadBytes) {
        throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', { reason: 'blob_too_large', max_bytes: config.maxUploadBytes }, '附件超过大小上限');
      }
      const mime = String(req.headers['x-blob-mime'] ?? '').trim().toLowerCase();
      if (!ALLOWED_BLOB_MIME_TYPES.has(mime)) {
        throw new AppError(400, 'VALIDATION_FAILED', { mime_type: ['不支持的附件类型'] }, '不支持的附件类型');
      }
      let sha: string;
      try {
        sha = normalizeSha256(String(req.headers['x-blob-sha256'] ?? ''));
      } catch {
        throw AppError.validation({ 'x-blob-sha256': ['需要 64 位十六进制 SHA-256'] });
      }
      const library = await new SyncLibraryRepository(db).findLibraryById(session.library_id);
      if (!library) {
        throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号计划库尚未建立');
      }
      if (contentLength !== null) {
        const usageRows = await db.query<{ blob_count: number; storage_bytes: number }>(
          'SELECT blob_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
          [library.id],
        );
        const usage = usageRows.rows[0];
        if (
          usage &&
          (Number(usage.blob_count) >= DEFAULT_QUOTA.max_blobs ||
            Number(usage.storage_bytes) + contentLength > DEFAULT_QUOTA.max_storage_bytes)
        ) {
          throw new AppError(
            409,
            'SYNC_QUOTA_EXCEEDED',
            { reason: 'quota_exceeded', max_storage_bytes: DEFAULT_QUOTA.max_storage_bytes, max_blobs: DEFAULT_QUOTA.max_blobs },
            '同步配额已用尽',
          );
        }
      }
      res.locals['bindingStagingSession'] = session;
      res.locals['bindingStagingSha'] = sha;
      res.locals['bindingStagingMime'] = mime;
      next();
    } catch (error) {
      next(error);
    }
  };
  const bindingBlobUploadMiddleware = express.raw({ type: 'application/octet-stream', limit: config.maxUploadBytes });
  router.post(
    '/bind/:bindingSessionId/blobs',
    ...deviceAuth,
    bindingStagedUploadPrecheck,
    bindingBlobUploadMiddleware,
    async (req, res) => {
      const session = res.locals['bindingStagingSession'] as BindingSessionRow;
      const sha = String(res.locals['bindingStagingSha']);
      const mime = String(res.locals['bindingStagingMime']);
      const bytes = req.body as Buffer;
      if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
        throw AppError.validation({ body: ['附件内容不能为空'] });
      }
      if (bytes.byteLength > config.maxUploadBytes) {
        throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', { reason: 'blob_too_large', max_bytes: config.maxUploadBytes }, '附件超过大小上限');
      }
      const now = nowIso();
      try {
        writeBlobBytes(bindingStagingDir(config.dataDir, session.id), new Uint8Array(bytes), {
          expectedSha256: sha,
          expectedSize: bytes.byteLength,
          maxBytes: config.maxUploadBytes,
        });
      } catch {
        throw AppError.validation({ body: ['附件内容与声明的 SHA-256 或大小不一致'] });
      }
      await db.exec(
        `INSERT INTO sync_binding_staged_blobs (binding_session_id, sha256, byte_size, mime_type, storage_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (binding_session_id, sha256) DO UPDATE SET
           byte_size = excluded.byte_size,
           mime_type = excluded.mime_type,
           storage_path = excluded.storage_path,
           created_at = excluded.created_at`,
        [session.id, sha, bytes.byteLength, mime, `staging:${session.id}:${sha}`, now],
      );
      res.status(201).json({
        binding_session_id: session.id,
        sha256: sha,
        byte_size: bytes.byteLength,
        mime_type: mime,
        staged: true,
      });
    },
  );

  router.post('/bind/confirm', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const body = parseBody(confirmSchema, req.body);
    const preSession = await readSessionById(db, body.binding_session_id);
    let publishedBindingBlobs: PublishedBindingBlob[] = [];
    if (
      preSession &&
      preSession.status === 'previewed' &&
      preSession.user_id === actor.userId &&
      preSession.device_id === actor.deviceId &&
      preSession.preview_token_hash === sha256(body.preview_token) &&
      preSession.manifest_hash === body.manifest_hash &&
      preSession.preview_hash === body.preview_hash
    ) {
      const preOps = preSession.baseline_ops_json ? (JSON.parse(preSession.baseline_ops_json) as SyncOp[]) : [];
      const published = await publishBindingStagedBlobs({ db, config, sessionId: preSession.id, baselineOps: preOps });
      if (published.missing.length > 0) {
        throw new AppError(
          409,
          'CONFLICT',
          { reason: 'staged_blob_missing', binding_session_id: preSession.id, missing_hashes: published.missing },
          '绑定所需的附件尚未上传或已过期',
        );
      }
      publishedBindingBlobs = published.published;
    }
    const result = await db.transaction(async (tx) => {
      const session = await readSessionById(tx, body.binding_session_id);
      if (!session || session.user_id !== actor.userId || session.device_id !== actor.deviceId) {
        throw AppError.notFound('绑定会话不存在');
      }
      if (session.preview_token_hash !== sha256(body.preview_token)) {
        throw new AppError(403, 'FORBIDDEN', { reason: 'invalid_preview_token' }, '预览令牌无效');
      }
      if (session.manifest_hash !== body.manifest_hash) {
        throw new AppError(409, 'PREVIEW_STALE', { reason: 'manifest_changed', binding_session_id: session.id }, '本地清单已变化，请重新预览');
      }
      if (session.status === 'confirmed') {
        if (session.preview_hash !== body.preview_hash) {
          throw new AppError(409, 'PREVIEW_STALE', { reason: 'preview_mismatch', binding_session_id: session.id }, '预览摘要不匹配');
        }
        const bindings = await tx.query<{ plan_id: string }>('SELECT plan_id FROM plan_library_bindings WHERE binding_session_id = ? ORDER BY plan_id ASC', [session.id]);
        const libraryRow = await tx.query<{ epoch: number; library_seq: number }>('SELECT epoch, library_seq FROM plan_libraries WHERE id = ?', [session.library_id]);
        const library = libraryRow.rows[0];
        return {
          binding_session_id: session.id,
          library_id: session.library_id,
          epoch: Number(library?.epoch ?? session.epoch),
          library_seq: Number(library?.library_seq ?? session.library_seq),
          bound_plan_ids: bindings.rows.map((row) => row.plan_id),
          baseline_ops: session.baseline_ops_json ? (JSON.parse(session.baseline_ops_json) as SyncOp[]).length : 0,
          idempotent: true,
        };
      }
      const now = nowIso();
      const stale = (reason: string, extra: Record<string, unknown> = {}): AppError =>
        new AppError(409, 'PREVIEW_STALE', { reason, binding_session_id: session.id, ...extra }, '绑定预览已过期，请重新开启绑定会话');
      if (session.status !== 'previewed') {
        throw stale(session.status === 'expired' ? 'session_expired' : 'session_not_previewed');
      }
      if (Date.parse(session.expires_at) <= Date.now()) {
        await markSessionExpired(tx, session.id, now);
        throw stale('session_expired');
      }
      if (session.preview_hash !== body.preview_hash) {
        throw stale('preview_mismatch');
      }
      const repo = new SyncLibraryRepository(tx);
      const library = await repo.lockLibrary(session.library_id);
      if (!library) throw stale('library_missing');
      if (library.epoch !== session.epoch || library.library_seq !== session.library_seq) {
        await markSessionExpired(tx, session.id, now);
        throw stale('library_changed', {
          expected_epoch: session.epoch,
          expected_library_seq: session.library_seq,
          current_epoch: library.epoch,
          current_library_seq: library.library_seq,
        });
      }
      const state = await loadState(repo, library);
      const baselineOps = session.baseline_ops_json ? (JSON.parse(session.baseline_ops_json) as SyncOp[]) : [];
      const planIdsToBind = new Set<string>([
        ...Object.keys(state.plans),
        ...baselineOps.map((op) => op.planId),
      ]);
      for (const planId of planIdsToBind) {
        await assertPlanBindableByAccount(tx, planId, library.id, actor.userId);
      }
      const quotaLimits = await readQuotaLimits(tx, library.id);
      const quotaRows = await tx.query<Row>(
        'SELECT storage_bytes, op_count FROM sync_quota_usage WHERE library_id = ?',
        [library.id],
      );
      const quotaUsage = quotaRows.rows[0];
      let baselineBytes = 0;
      const baselinePerPlan = new Map<string, number>();
      for (const op of baselineOps) {
        baselineBytes += Buffer.byteLength(JSON.stringify(op), 'utf8');
        baselinePerPlan.set(op.planId, (baselinePerPlan.get(op.planId) ?? 0) + 1);
      }
      const currentOpCount = Number(quotaUsage?.['op_count'] ?? 0);
      const currentStorageBytes = Number(quotaUsage?.['storage_bytes'] ?? 0);
      if (currentOpCount + baselineOps.length > quotaLimits.max_ops) {
        throw new AppError(
          409,
          'SYNC_QUOTA_EXCEEDED',
          {
            reason: 'op_log_limit_exceeded',
            scope: 'library',
            op_count: currentOpCount,
            incoming: baselineOps.length,
            max_ops: quotaLimits.max_ops,
          },
          '账号计划库操作日志数超过上限',
        );
      }
      if (currentStorageBytes + baselineBytes > quotaLimits.max_storage_bytes) {
        throw new AppError(
          409,
          'SYNC_QUOTA_EXCEEDED',
          {
            reason: 'storage_quota_exceeded',
            storage_bytes: currentStorageBytes,
            incoming_bytes: baselineBytes,
            max_storage_bytes: quotaLimits.max_storage_bytes,
          },
          '账号计划库存储配额不足',
        );
      }
      for (const [planId, incoming] of baselinePerPlan) {
        const existingPlanOps = await tx.query<{ total: number | string }>(
          'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND plan_id = ?',
          [library.id, planId],
        );
        if (Number(existingPlanOps.rows[0]?.total ?? 0) + incoming > config.syncMaxOpsPerPlan) {
          throw new AppError(
            409,
            'SYNC_QUOTA_EXCEEDED',
            {
              reason: 'plan_op_limit_exceeded',
              scope: 'plan',
              plan_id: planId,
              incoming,
              max_ops_per_plan: config.syncMaxOpsPerPlan,
            },
            '单计划操作日志数超过上限',
          );
        }
      }
      for (const op of baselineOps) {
        const applied = applyOp(state, op);
        if (applied.status !== 'applied') {
          throw stale('baseline_conflict', { op_id: op.opId, code: applied.code ?? applied.status });
        }
        const seqInfo = await repo.allocateLibrarySeq(library.id, now);
        await repo.insertOp({
          libraryId: library.id,
          librarySeq: seqInfo.librarySeq,
          opId: op.opId,
          planId: op.planId,
          replicaId: op.replicaId,
          replicaSeq: op.replicaSeq,
          lamport: op.lamport,
          actorMemberId: op.actorMemberId,
          actorUserId: actor.userId,
          deviceId: actor.deviceId,
          opType: 'baseline',
          payloadHash: op.payloadHash,
          payloadJson: JSON.stringify(op),
          createdAt: now,
        });
        await repo.bumpQuotaUsage(library.id, Buffer.byteLength(JSON.stringify(op), 'utf8'), now);
      }
      const boundPlanIds = Object.keys(state.plans).sort();
      for (const planId of boundPlanIds) {
        assertProjectedEntityLimits(projectPlan(state, planId), config);
      }
      for (const planId of boundPlanIds) {
        await projectAndMaterialize(tx, library, state, planId, actor.userId, now);
        const binding = await repo.findBindingByPlan(planId);
        if (binding) {
          await tx.exec(
            `UPDATE plan_library_bindings
                SET library_id = ?, owner_user_id = ?, binding_session_id = ?, bound_by_device_id = ?,
                    baseline_seq = ?, bound_at = COALESCE(bound_at, ?), updated_at = ?
              WHERE plan_id = ?`,
            [library.id, actor.userId, session.id, actor.deviceId, library.library_seq, now, now, planId],
          );
        } else {
          await tx.exec(
            `INSERT INTO plan_library_bindings
               (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
                bound_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [planId, library.id, actor.userId, session.id, actor.deviceId, library.library_seq, now, now, now],
          );
        }
      }
      if (publishedBindingBlobs.length > 0) {
    await recordPublishedBindingBlobs(tx, {
      libraryId: library.id,
      userId: actor.userId,
      blobs: publishedBindingBlobs,
      now,
    });
  }
  for (const planId of boundPlanIds) {
    await registerProjectionBlobRefs(tx, {
      libraryId: library.id,
      planId,
      projection: projectPlan(state, planId),
      now,
    });
  }
  await tx.exec('DELETE FROM sync_binding_staged_blobs WHERE binding_session_id = ?', [session.id]);

  const current = await repo.lockLibrary(library.id);
      const finalSeq = current?.library_seq ?? library.library_seq;
      await repo.upsertState({
        libraryId: library.id,
        epoch: library.epoch,
        librarySeq: finalSeq,
        stateJson: JSON.stringify(state),
        now,
      });
      if (config.syncCheckpointIntervalOps > 0) {
        const uncompressed = await tx.query<{ total: number | string }>(
          'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ?',
          [library.id],
        );
        if (Number(uncompressed.rows[0]?.total ?? 0) >= config.syncCheckpointIntervalOps) {
          await createCheckpoint(tx, {
            library,
            librarySeq: finalSeq,
            state,
            now,
          });
        }
      }
      await tx.exec(
        "UPDATE sync_binding_sessions SET status = 'confirmed', confirmed_at = ?, preview_hash = ? WHERE id = ?",
        [now, session.preview_hash, session.id],
      );
      const openConflicts = listConflicts(state);
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorRole: req.user?.platform_role ?? 'user',
        action: 'sync.bind.confirm',
        targetType: 'plan_library',
        targetId: library.id,
        result: 'success',
        afterSnapshot: {
          binding_session_id: session.id,
          device_id: actor.deviceId,
          bound_plan_ids: boundPlanIds,
          baseline_ops: baselineOps.length,
          conflict_count: openConflicts.length,
        },
        ip: actor.ip,
        userAgent: actor.userAgent,
        requestId: actor.requestId,
      });
      return {
        binding_session_id: session.id,
        library_id: library.id,
        epoch: library.epoch,
        library_seq: finalSeq,
        bound_plan_ids: boundPlanIds,
        baseline_ops: baselineOps.length,
        conflicts: openConflicts.map((conflict) => ({
          plan_id: conflict.planId,
          register: conflict.register,
          conflict_id: conflict.conflictId,
          candidates: conflict.candidates,
        })),
        idempotent: false,
      };
    });
    cleanupBindingStagingDir(config.dataDir, body.binding_session_id);
    res.json(result);
  });

  const cancelSchema = z
    .object({
      binding_session_id: z.string().min(1),
      preview_token: z.string().min(1),
    })
    .strict();

  router.post('/bind/cancel', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const body = parseBody(cancelSchema, req.body);
    const now = nowIso();
    await db.transaction(async (tx) => {
      const session = await readSessionById(tx, body.binding_session_id);
      if (!session || session.user_id !== actor.userId || session.device_id !== actor.deviceId) {
        throw AppError.notFound('绑定会话不存在');
      }
      if (session.preview_token_hash !== sha256(body.preview_token)) {
        throw new AppError(403, 'FORBIDDEN', { reason: 'invalid_preview_token' }, '预览令牌无效');
      }
      if (session.status === 'confirmed') {
        throw new AppError(409, 'CONFLICT', { reason: 'session_already_confirmed' }, '绑定会话已确认，不能取消');
      }
      await tx.exec(
        "UPDATE sync_binding_sessions SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status IN ('begun', 'previewed')",
        [now, session.id],
      );
      await tx.exec('DELETE FROM sync_binding_staged_blobs WHERE binding_session_id = ?', [session.id]);
    });
    cleanupBindingStagingDir(config.dataDir, body.binding_session_id);
    res.json({ cancelled: true, binding_session_id: body.binding_session_id });
  });

  // ---------------------------------------------------------------------------
  // 推送操作批次：逐条独立事务
  // ---------------------------------------------------------------------------

  const pushSchema = z
    .object({
      ops: z.array(z.record(z.string(), z.unknown())).min(1).max(config.syncPushMaxBatch),
    })
    .strict();

  router.post('/push', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const body = parseBody(pushSchema, req.body);
    for (const rawOp of body.ops) {
      const opBytes = Buffer.byteLength(JSON.stringify(rawOp));
      if (opBytes > config.syncPushMaxOpBytes) {
        throw new AppError(
          413,
          'SYNC_QUOTA_EXCEEDED',
          { reason: 'single_op_too_large', max_bytes: config.syncPushMaxOpBytes },
          '单条操作超过大小上限',
        );
      }
    }
    const initialLibrary = await new SyncLibraryRepository(db).findLibraryByAccount(actor.userId);
    if (!initialLibrary) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号尚未建立同步计划库');
    }
    const libraryId = initialLibrary.id;
    const rejectedOrigins: OpOrigin[] = [];
    const results: Array<Record<string, unknown>> = [];

    for (const raw of body.ops) {
      const opId = readStringField(raw, 'opId');
      const planId = readStringField(raw, 'planId');
      const origin = readOrigin(raw);
      let result: Record<string, unknown>;
      if (origin && rejectedOrigins.some((rejected) => contextCoversOrigin(raw, rejected))) {
        result = { op_id: opId, plan_id: planId, status: 'blocked', code: 'DEPENDENCY_REJECTED' };
        if (opId) {
          try {
            const now = nowIso();
            await upsertOpReceipt(db, {
              libraryId,
              opId,
              planId,
              status: 'blocked',
              code: 'DEPENDENCY_REJECTED',
              librarySeq: null,
              receipt: result,
              now,
            });
          } catch (error) {
            logger.warn('sync.push.receipt_failed', { requestId: actor.requestId, reason: error instanceof Error ? error.name : 'unknown' });
          }
        }
        if (origin) rejectedOrigins.push(origin);
        results.push(result);
        continue;
      }
      try {
        result = await db.transaction(async (tx) => {
          const repo = new SyncLibraryRepository(tx);
          const library = await repo.lockLibrary(libraryId);
          if (!library) throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' });
          const now = nowIso();
          const state = await loadState(repo, library);
          const rawOp = raw as unknown as SyncOp;
          const localResult: Record<string, unknown> = { op_id: opId, plan_id: planId };
          if (rawOp.libraryId !== library.id) {
            const rejected = { ...localResult, status: 'rejected_permanent', code: 'SYNC_INVALID_OP' };
            if (opId) {
              await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'rejected_permanent', code: 'SYNC_INVALID_OP', librarySeq: null, receipt: rejected, now });
            }
            return rejected;
          }
          const targetPlanId = typeof rawOp.planId === 'string' && rawOp.planId.length > 0 ? rawOp.planId : null;
          if (targetPlanId) {
            const denial = await pushPlanAccessDenial(tx, targetPlanId, library.id, actor.userId);
            if (denial) {
              const rejected = {
                ...localResult,
                status: 'rejected_permanent',
                code: 'FORBIDDEN',
                details: { reason: denial.reason },
                message: denial.message,
              };
              if (opId) {
                await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'rejected_permanent', code: 'FORBIDDEN', librarySeq: null, receipt: rejected, now });
              }
              return rejected;
            }
          }
          const projectionBefore = targetPlanId ? projectPlan(state, targetPlanId) : null;
          const planExistedBefore = targetPlanId
            ? Object.prototype.hasOwnProperty.call(state.plans, targetPlanId)
            : false;
          const applied = applyOp(state, rawOp);
          if (applied.status === 'invalid' || applied.status === 'orphaned') {
            const code = applied.code ?? (applied.status === 'orphaned' ? 'ORPHANED_BY_PURGE' : 'INVALID_OP');
            const rejected = {
              ...localResult,
              status: 'rejected_permanent',
              code,
              ...(applied.message ? { message: applied.message } : {}),
            };
            if (opId) {
              await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'rejected_permanent', code, librarySeq: null, receipt: rejected, now });
            }
            return rejected;
          }
          if (applied.status === 'deferred') {
            const deferred = {
              ...localResult,
              status: 'rejected_retryable',
              code: 'DEPENDENCY_DEFERRED',
              missing: applied.missing ?? [],
            };
            if (opId) {
              await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'rejected_retryable', code: 'DEPENDENCY_DEFERRED', librarySeq: null, receipt: deferred, now });
            }
            return deferred;
          }
          if (applied.status === 'duplicate') {
            const existing = opId
              ? await tx.query<{ library_seq: number | string }>('SELECT library_seq FROM sync_ops WHERE library_id = ? AND op_id = ?', [library.id, opId])
              : { rows: [] };
            const seq = existing.rows[0] ? Number(existing.rows[0].library_seq) : null;
            const duplicate = {
              ...localResult,
              status: 'duplicate',
              library_seq: seq,
              epoch: library.epoch,
            };
            if (opId) {
              await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'duplicate', code: null, librarySeq: seq, receipt: duplicate, now });
            }
            return duplicate;
          }
          // applied：基于应用前投影执行成员与账号绑定权限校验；新计划首次建立所有者前允许初始化。
          if (!targetPlanId || !projectionBefore) {
            throw new AppError(400, 'SYNC_INVALID_OP', { reason: 'plan_id_required' }, '同步操作缺少 planId');
          }
          if (planExistedBefore && projectionHasActiveOwner(projectionBefore)) {
            const links = await loadAccountLinks(tx, targetPlanId, projectionBefore, actor.userId);
            const actorMemberId = rawOp.actorMemberId;
            const allowed = memberIsActive(projectionBefore, actorMemberId) && links[actorMemberId] === actor.userId;
            if (!allowed) {
              const rejected = { ...localResult, status: 'rejected_permanent', code: 'FORBIDDEN' };
              if (opId) {
                await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'rejected_permanent', code: 'FORBIDDEN', librarySeq: null, receipt: rejected, now });
              }
              return rejected;
            }
          }
          assertProjectedEntityLimits(projectPlan(state, targetPlanId), config);
          const payloadJson = JSON.stringify(rawOp);
          const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
          const quotaLimits = await readQuotaLimits(tx, library.id);
          const quotaRows = await tx.query<Row>(
            'SELECT storage_bytes, op_count FROM sync_quota_usage WHERE library_id = ?',
            [library.id],
          );
          const quotaUsage = quotaRows.rows[0];
          const currentOpCount = Number(quotaUsage?.['op_count'] ?? 0);
          const currentStorageBytes = Number(quotaUsage?.['storage_bytes'] ?? 0);
          if (currentOpCount >= quotaLimits.max_ops) {
            throw new AppError(
              409,
              'SYNC_QUOTA_EXCEEDED',
              {
                reason: 'op_log_limit_exceeded',
                scope: 'library',
                op_count: currentOpCount,
                max_ops: quotaLimits.max_ops,
              },
              '账号计划库操作日志数超过上限',
            );
          }
          if (currentStorageBytes + payloadBytes > quotaLimits.max_storage_bytes) {
            throw new AppError(
              409,
              'SYNC_QUOTA_EXCEEDED',
              {
                reason: 'storage_quota_exceeded',
                storage_bytes: currentStorageBytes,
                incoming_bytes: payloadBytes,
                max_storage_bytes: quotaLimits.max_storage_bytes,
              },
              '账号计划库存储配额不足',
            );
          }
          const planOpRows = await tx.query<{ total: number | string }>(
            'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND plan_id = ?',
            [library.id, rawOp.planId],
          );
          if (Number(planOpRows.rows[0]?.total ?? 0) >= config.syncMaxOpsPerPlan) {
            throw new AppError(
              409,
              'SYNC_QUOTA_EXCEEDED',
              {
                reason: 'plan_op_limit_exceeded',
                scope: 'plan',
                plan_id: rawOp.planId,
                max_ops_per_plan: config.syncMaxOpsPerPlan,
              },
              '单计划操作日志数超过上限',
            );
          }
          const seqInfo = await repo.allocateLibrarySeq(library.id, now);
          await repo.insertOp({
            libraryId: library.id,
            librarySeq: seqInfo.librarySeq,
            opId: rawOp.opId,
            planId: rawOp.planId,
            replicaId: rawOp.replicaId,
            replicaSeq: rawOp.replicaSeq,
            lamport: rawOp.lamport,
            actorMemberId: rawOp.actorMemberId,
            actorUserId: actor.userId,
            deviceId: actor.deviceId,
            opType: 'sync.push',
            payloadHash: rawOp.payloadHash,
            payloadJson,
            createdAt: now,
          });
          await projectAndMaterialize(tx, library, state, targetPlanId, actor.userId, now);
          await repo.upsertState({
            libraryId: library.id,
            epoch: library.epoch,
            librarySeq: seqInfo.librarySeq,
            stateJson: JSON.stringify(state),
            now,
          });
          await repo.bumpQuotaUsage(library.id, payloadBytes, now);
          if (config.syncCheckpointIntervalOps > 0) {
            const uncompressed = await tx.query<{ total: number | string }>(
              'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ?',
              [library.id],
            );
            if (Number(uncompressed.rows[0]?.total ?? 0) >= config.syncCheckpointIntervalOps) {
              await createCheckpoint(tx, {
                library,
                librarySeq: seqInfo.librarySeq,
                state,
                now,
              });
            }
          }
          const accepted = {
            ...localResult,
            status: 'accepted',
            library_seq: seqInfo.librarySeq,
            epoch: library.epoch,
            payload_hash: rawOp.payloadHash,
          };
          if (opId) {
            await upsertOpReceipt(tx, { libraryId: library.id, opId, planId, status: 'accepted', code: null, librarySeq: seqInfo.librarySeq, receipt: accepted, now });
          }
          return accepted;
        });
      } catch (error) {
        if (error instanceof AppError && error.status === 409) {
          result = { op_id: opId, plan_id: planId, status: 'rejected_retryable', code: error.code };
        } else if (error instanceof AppError && error.status === 403) {
          result = { op_id: opId, plan_id: planId, status: 'rejected_permanent', code: 'FORBIDDEN' };
        } else if (error instanceof SyncKernelError) {
          result = { op_id: opId, plan_id: planId, status: 'rejected_permanent', code: error.code, message: error.message };
        } else {
          logger.error('sync.push.op_failed', {
            requestId: actor.requestId,
            reason: error instanceof Error ? error.name : 'unknown',
            code: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
          });
          result = { op_id: opId, plan_id: planId, status: 'rejected_retryable', code: 'INTERNAL_ERROR' };
        }
      }
      const status = result['status'];
      const code = result['code'];
      if ((status === 'rejected_permanent' || status === 'blocked') && origin && code !== 'ORIGIN_EQUIVOCATION') {
        rejectedOrigins.push(origin);
      }
      results.push(result);
    }

    const finalLibrary = await new SyncLibraryRepository(db).findLibraryById(libraryId);
    res.json({
      results,
      library_seq: finalLibrary?.library_seq ?? initialLibrary.library_seq,
      epoch: finalLibrary?.epoch ?? initialLibrary.epoch,
    });
  });

  // Blob 上传：设备凭证 + octet-stream 原始字节，大小/哈希/MIME 均服务端校验。
  const blobPrecheck = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const encoding = String(req.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        throw new AppError(415, 'VALIDATION_FAILED', { reason: 'content_encoding_not_supported' }, '不支持的内容编码');
      }
      const contentLengthHeader = req.headers['content-length'];
      let contentLength: number | null = null;
      if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim() !== '') {
        const parsed = Number(contentLengthHeader);
        if (Number.isFinite(parsed) && parsed >= 0) contentLength = parsed;
      }
      if (contentLength !== null && contentLength > config.maxUploadBytes) {
        throw new AppError(
          413,
          'SYNC_QUOTA_EXCEEDED',
          { reason: 'blob_too_large', max_bytes: config.maxUploadBytes },
          '附件超过大小上限',
        );
      }
      try {
        normalizeSha256(String(req.headers['x-blob-sha256'] ?? ''));
      } catch {
        throw AppError.validation({ 'x-blob-sha256': ['需要 64 位十六进制 SHA-256'] });
      }
      const mime = String(req.headers['x-blob-mime'] ?? '').trim().toLowerCase();
      if (!ALLOWED_BLOB_MIME_TYPES.has(mime)) {
        throw new AppError(400, 'VALIDATION_FAILED', { mime_type: ['不支持的附件类型'] }, '不支持的附件类型');
      }
      if (contentLength !== null) {
        const actor = actorFrom(req);
        const library = await new SyncLibraryRepository(db).findLibraryByAccount(actor.userId);
        if (!library) {
          throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号计划库尚未建立');
        }
        const usageRows = await db.query<{ blob_count: number; storage_bytes: number }>(
          'SELECT blob_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
          [library.id],
        );
        const usage = usageRows.rows[0];
        const limits = await readQuotaLimits(db, library.id);
        if (
          usage &&
          (Number(usage.blob_count) >= limits.max_blobs ||
            Number(usage.storage_bytes) + contentLength > limits.max_storage_bytes)
        ) {
          throw new AppError(
            409,
            'SYNC_QUOTA_EXCEEDED',
            {
              reason: 'quota_exceeded',
              max_storage_bytes: limits.max_storage_bytes,
              max_blobs: limits.max_blobs,
            },
            '同步配额已用尽',
          );
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
  const blobUploadMiddleware = express.raw({ type: 'application/octet-stream', limit: config.maxUploadBytes });
  router.post(
    '/blobs',
    ...deviceAuth,
    blobPrecheck,
    blobUploadMiddleware,
    async (req, res) => {
      const actor = actorFrom(req);
      const library = await new SyncLibraryRepository(db).findLibraryByAccount(actor.userId);
      if (!library) throw new AppError(409, 'CONFLICT', { reason: 'library_not_bound' }, '账号计划库尚未建立');
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.byteLength === 0) {
        throw AppError.validation({ body: ['需要 application/octet-stream 非空请求体'] });
      }
      if (body.byteLength > config.maxUploadBytes) {
        throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', { reason: 'blob_too_large', max_bytes: config.maxUploadBytes }, '附件超过大小上限');
      }
      const rawSha = req.header('x-blob-sha256') ?? '';
      let sha: string;
      try {
        sha = normalizeSha256(rawSha);
      } catch {
        throw AppError.validation({ 'x-blob-sha256': ['需要 64 位十六进制 SHA-256'] });
      }
      const mimeType = (req.header('x-blob-mime') ?? '').trim().toLowerCase();
      if (!ALLOWED_BLOB_MIME_TYPES.has(mimeType)) {
        throw new AppError(400, 'VALIDATION_FAILED', { mime_type: mimeType }, '不支持的附件类型');
      }
      const quota = await db.query<Row>('SELECT blob_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?', [library.id]);
      const usedBlobs = Number(quota.rows[0]?.['blob_count'] ?? 0);
      const usedBytes = Number(quota.rows[0]?.['storage_bytes'] ?? 0);
      const limits = await readQuotaLimits(db, library.id);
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
        throw new AppError(code === 'BlobStoreError' ? 400 : 500, code === 'BlobStoreError' ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR', { reason: 'blob_write_failed' }, '附件写入失败');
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
             ON CONFLICT (library_id) DO UPDATE SET storage_bytes = sync_quota_usage.storage_bytes + excluded.storage_bytes, blob_count = sync_quota_usage.blob_count + 1, updated_at = excluded.updated_at`,
            [library.id, written.byteSize, now],
          );
        }
      });
      res.status(201).json({ sha256: written.sha256, byte_size: written.byteSize, mime_type: mimeType });
    },
  );
  // Blob 下载：仅当前账号计划库存在引用且未被彻底删除时可读；响应不暴露文件名。
  router.get('/blobs/:sha256', ...deviceAuth, async (req, res) => {
    const actor = actorFrom(req);
    const rawSha = String(req.params['sha256'] ?? '');
    let sha: string;
    try {
      sha = normalizeSha256(rawSha);
    } catch {
      throw AppError.notFound('附件不存在');
    }
    const rows = await db.query<Row>(
      `SELECT b.sha256, b.byte_size, b.mime_type
       FROM sync_blobs b
       JOIN sync_blob_refs r ON r.sha256 = b.sha256
       JOIN plan_libraries l ON l.id = r.library_id
       WHERE b.sha256 = ? AND l.account_user_id = ?
         AND r.plan_id NOT IN (SELECT plan_id FROM plan_purge_tombstones)
       LIMIT 1`,
      [sha, actor.userId],
    );
    const row = rows.rows[0];
    if (!row) throw AppError.notFound('附件不存在');
    const mimeType = String(row['mime_type'] ?? 'application/octet-stream').toLowerCase();
    let bytes: Uint8Array;
    try {
      bytes = readBlobBytes(blobRootForDataDir(config.dataDir), sha);
    } catch {
      throw AppError.notFound('附件不存在');
    }
    res.setHeader('Content-Type', ALLOWED_BLOB_MIME_TYPES.has(mimeType) ? mimeType : 'application/octet-stream');
    res.setHeader('Content-Length', String(bytes.byteLength));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    if (!mimeType.startsWith('image/') || mimeType === 'image/svg+xml') {
      res.setHeader('Content-Disposition', 'attachment');
    }
    res.status(200).send(Buffer.from(bytes));
  });

  router.use((err: unknown, req: Request, _res: Response, next: NextFunction): void => {
    const type = (err as { type?: string } | null)?.type;
    if (type === 'entity.too.large') {
      next(
        new AppError(
          413,
          'SYNC_QUOTA_EXCEEDED',
          {
            reason: 'request_body_too_large',
            max_bytes: req.path.includes('/blobs') ? config.maxUploadBytes : config.syncPushBodyLimit,
          },
          '请求体超过大小上限',
        ),
      );
      return;
    }
    if (type === 'entity.parse.failed') {
      next(new AppError(400, 'VALIDATION_FAILED', { reason: 'invalid_json' }, '请求 JSON 格式不合法'));
      return;
    }
    if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
      next(new AppError(415, 'VALIDATION_FAILED', { reason: 'content_encoding_not_supported' }, '不支持的内容编码'));
      return;
    }
    if (err instanceof AppError && err.code === 'SYNC_QUOTA_EXCEEDED') {
      const actorId = req.user?.id ?? req.deviceCredential?.userId;
      if (actorId) {
        const details = err.details as { reason?: unknown } | null;
        const reason = details && typeof details.reason === 'string' ? details.reason : 'quota_exceeded';
        void writeAudit(db, {
          actorUserId: actorId,
          actorRole: req.user?.platform_role ?? 'user',
          action: 'sync.quota.denied',
          targetType: 'plan_library',
          result: 'denied',
          reason,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent'),
          requestId: req.requestId,
        }).catch(() => undefined);
      }
    }
    next(err);
  });

  return router;
}

export const ALLOWED_BLOB_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'application/pdf',
  'text/plain',
]);

function readBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

function measureJsonDepth(root: unknown): number {
  if (root === null || typeof root !== 'object') return 0;
  let maxDepth = 1;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) maxDepth = current.depth;
    if (current.depth > 4096) return current.depth;
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) {
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return maxDepth;
}
