/**
 * 同步协调器：push / pull 编排、退避、状态机与维护闸门接入。
 *
 * 约束：
 * - 所有网络调用都在 SQLite 事务**之外**（`SQLite 写事务内不做网络 IO`）；
 * - 每个落地事务前 `assertBindingGeneration`；落地事务内再复核 `state='bound'` + `library_id`；
 * - 失败/退避/暂停状态写 `sync_runtime_state`（短事务、跨重启保留）；
 * - 除 `PLAN_PURGED` / `LIBRARY_PURGED` / 显式解绑 / 显式移除本机副本，任何错误都不删业务数据、绑定、游标、发件箱、冲突。
 */
import type {
  AttachmentFileStore,
  SyncTransport,
  SyncTransportRequest,
  SyncTransportResponse,
  LocalSyncReadModel,
  LocalSyncReadModelPort,
  LocalSyncRuntimeSnapshot,
} from '@tripatlas/core';
import {
  classifySyncFailure,
  computeSyncBackoff,
  SYNC_DEFAULTS,
  SYNC_ENDPOINTS,
} from '@tripatlas/core';
import { type SyncFailureCode } from '@tripatlas/core/sync';
import {
  compareClientVersions,
  purgePlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import {
  listOutbox,
  loadBaselineState,
  parseOutboxEnvelope,
  persistBaselineState,
  readBinding,
} from './boundSyncState.js';
import type { BoundCommandRunner } from './boundCommands.js';
import { collectAttachmentGarbage } from './attachmentGc.js';
import type { MaintenanceCoordinator } from './maintenance.js';
import { MaintenanceError } from './maintenance.js';
import { advancePullCursor, applyRemotePage, type RemoteOpEntry } from './remoteApply.js';
import {
  assertSnapshotShape,
  localAheadOfSnapshot,
  purgePlanScope,
  snapshotBootstrap,
  type SyncSnapshotWrapper,
} from './snapshotBootstrap.js';
import {
  SyncCoordinatorError,
  wireErrorCode,
  wireErrorPlanId,
  wireErrorReason,
  wireRetryAfterMs,
} from './syncErrors.js';
import { BoundSyncError, type SyncAck, type SyncAckStatus } from './boundSyncState.js';

type Row = Record<string, unknown>;

/* ── 运行时状态读写（跨重启保留） ─────────────────────────── */

export type SyncRuntimeStateName =
  | 'idle'
  | 'syncing'
  | 'backoff'
  | 'needs_relogin'
  | 'blocked'
  | 'repairing'
  | 'unbound';

export interface SyncRuntimeState {
  state: SyncRuntimeStateName;
  reasonCode: string | null;
  attemptCount: number;
  retryAfterAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  updatedAt: string | null;
}

export interface SyncRuntimePatch {
  state?: SyncRuntimeStateName;
  reasonCode?: string | null;
  attemptCount?: number;
  retryAfterAt?: string | null;
  lastAttemptAt?: string | null;
  lastSuccessAt?: string | null;
  lastErrorCode?: string | null;
  lastErrorAt?: string | null;
}

function defaultRuntime(): SyncRuntimeState {
  return {
    state: 'idle',
    reasonCode: null,
    attemptCount: 0,
    retryAfterAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    updatedAt: null,
  };
}

/** 读取运行时状态（不存在时返回 idle 缺省）。 */
export async function readSyncRuntimeState(executor: SqliteExecutor): Promise<SyncRuntimeState> {
  const rows = await executor.query<Row>('SELECT * FROM sync_runtime_state WHERE id = 1');
  const row = rows[0];
  if (!row) return defaultRuntime();
  return {
    state: String(row['state'] ?? 'idle') as SyncRuntimeStateName,
    reasonCode: typeof row['reason_code'] === 'string' ? row['reason_code'] : null,
    attemptCount: Number(row['attempt_count'] ?? 0),
    retryAfterAt: typeof row['retry_after_at'] === 'string' ? row['retry_after_at'] : null,
    lastAttemptAt: typeof row['last_attempt_at'] === 'string' ? row['last_attempt_at'] : null,
    lastSuccessAt: typeof row['last_success_at'] === 'string' ? row['last_success_at'] : null,
    lastErrorCode: typeof row['last_error_code'] === 'string' ? row['last_error_code'] : null,
    lastErrorAt: typeof row['last_error_at'] === 'string' ? row['last_error_at'] : null,
    updatedAt: typeof row['updated_at'] === 'string' ? row['updated_at'] : null,
  };
}

/** 在调用方事务内合并写入运行时状态，返回合并后的完整状态。 */
export async function updateSyncRuntimeStateInTx(
  tx: SqliteExecutor,
  patch: SyncRuntimePatch,
  now: string,
): Promise<SyncRuntimeState> {
  const current = await readSyncRuntimeState(tx);
  const next: SyncRuntimeState = {
    state: patch.state ?? current.state,
    reasonCode: patch.reasonCode !== undefined ? patch.reasonCode : current.reasonCode,
    attemptCount: patch.attemptCount !== undefined ? patch.attemptCount : current.attemptCount,
    retryAfterAt: patch.retryAfterAt !== undefined ? patch.retryAfterAt : current.retryAfterAt,
    lastAttemptAt: patch.lastAttemptAt !== undefined ? patch.lastAttemptAt : current.lastAttemptAt,
    lastSuccessAt: patch.lastSuccessAt !== undefined ? patch.lastSuccessAt : current.lastSuccessAt,
    lastErrorCode: patch.lastErrorCode !== undefined ? patch.lastErrorCode : current.lastErrorCode,
    lastErrorAt: patch.lastErrorAt !== undefined ? patch.lastErrorAt : current.lastErrorAt,
    updatedAt: now,
  };
  await tx.execute(
    `INSERT INTO sync_runtime_state (id, state, reason_code, library_id, account_id, attempt_count,
       retry_after_at, last_attempt_at, last_success_at, last_error_code, last_error_at, updated_at)
     VALUES (1, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET state = excluded.state, reason_code = excluded.reason_code,
       attempt_count = excluded.attempt_count, retry_after_at = excluded.retry_after_at,
       last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
       last_error_code = excluded.last_error_code, last_error_at = excluded.last_error_at,
       updated_at = excluded.updated_at`,
    [
      next.state, next.reasonCode, next.attemptCount, next.retryAfterAt, next.lastAttemptAt,
      next.lastSuccessAt, next.lastErrorCode, next.lastErrorAt, next.updatedAt,
    ],
  );
  return next;
}

/** 合并写入运行时状态（短事务），返回合并后的完整状态。 */
export async function updateSyncRuntimeState(
  driver: SqliteDriver,
  patch: SyncRuntimePatch,
  now: string,
): Promise<SyncRuntimeState> {
  return driver.transaction((tx) => updateSyncRuntimeStateInTx(tx, patch, now));
}

function toRuntimeSnapshot(state: SyncRuntimeState): LocalSyncRuntimeSnapshot {
  return {
    state: state.state,
    reasonCode: state.reasonCode,
    attemptCount: state.attemptCount,
    retryAfterAt: state.retryAfterAt,
    lastAttemptAt: state.lastAttemptAt,
    lastSuccessAt: state.lastSuccessAt,
    lastErrorCode: state.lastErrorCode,
    lastErrorAt: state.lastErrorAt,
    updatedAt: state.updatedAt,
  };
}

/* ── 协调器接口与依赖 ────────────────────────────────────── */

export interface SyncPassResult {
  readonly outcome:
    | 'idle'
    | 'pushed'
    | 'pulled'
    | 'paused'
    | 'needs_relogin'
    | 'blocked'
    | 'backoff'
    | 'repairing'
    | 'cancelled'
    | 'unbound';
  readonly pushedOps: number;
  readonly acceptedAcks: number;
  readonly pulledOps: number;
  readonly cursorLibrarySeq: number;
  readonly changedPlanIds: readonly string[];
  readonly failure: { readonly code: SyncFailureCode; readonly retryAfterAt: string | null } | null;
  /** 本次变更计划的原因（供 SyncPort 发出准确的数据变更事件）。 */
  readonly changeReason?: 'pull' | 'bootstrap' | 'purge';
}

export interface SyncCoordinatorDeps {
  readonly driver: SqliteDriver;
  readonly maintenance: MaintenanceCoordinator;
  readonly transport: SyncTransport;
  readonly boundCommands: BoundCommandRunner;
  readonly clock: { nowIso(): string };
  readonly random?: () => number;
  readonly clientVersion: string;
  readonly pullPageSize?: number;
  readonly maxPagesPerPass?: number;
  readonly maxOpsPerPass?: number;
  /** 附件文件存储：purge / 解绑 / 引导事务提交后对账回收无引用文件。 */
  readonly attachmentFiles?: AttachmentFileStore;
}

export interface SyncCoordinator extends LocalSyncReadModelPort {
  runSyncPass(input?: { reason?: string }): Promise<SyncPassResult>;
  cancel(): void;
  readRuntime(): Promise<LocalSyncRuntimeSnapshot>;
  resetSyncScope(input: { reason: 'unbind' | 'library_purged' | 'remove_local_copy' }): Promise<void>;
  prepareAfterStartup(): Promise<void>;
  readBindingGeneration(): Promise<number>;
  getState(): Promise<{ binding: 'unbound' | 'bound'; runtime: SyncRuntimeState; readOnly: boolean }>;
}

/* ── 线上报文形状（v1） ─────────────────────────────────── */

export interface SyncPushResultEntry {
  op_id: string;
  plan_id?: string;
  status: SyncAckStatus;
  code?: string;
  library_seq?: number;
}

export interface SyncPushResponse {
  epoch: number;
  library_seq: number;
  results: SyncPushResultEntry[];
}

export interface SyncPullResponse {
  epoch: number;
  library_seq: number;
  ops: RemoteOpEntry[];
  next_cursor: number;
  has_more: boolean;
}

/** `/protocol` 响应：服务端 `currentSyncProtocolDescriptor()` 展开为 camelCase。 */
interface ProtocolResponse {
  instance_id: string | null;
  protocolVersion: number;
  mergeRulesVersion: number;
  minClientVersion: string;
}

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_OPS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProtocolResponse(value: unknown): value is ProtocolResponse {
  return (
    isRecord(value) &&
    typeof value['protocolVersion'] === 'number' &&
    typeof value['mergeRulesVersion'] === 'number' &&
    typeof value['minClientVersion'] === 'string'
  );
}

function isPushResponse(value: unknown): value is SyncPushResponse {
  return (
    isRecord(value) &&
    typeof value['epoch'] === 'number' &&
    Number.isFinite(value['epoch']) &&
    typeof value['library_seq'] === 'number' &&
    Array.isArray(value['results'])
  );
}

function isPullResponse(value: unknown): value is SyncPullResponse {
  return (
    isRecord(value) &&
    typeof value['epoch'] === 'number' &&
    Number.isFinite(value['epoch']) &&
    typeof value['library_seq'] === 'number' &&
    Array.isArray(value['ops']) &&
    typeof value['next_cursor'] === 'number' &&
    Number.isFinite(value['next_cursor']) &&
    value['next_cursor'] >= 0
  );
}

export function createSyncCoordinator(deps: SyncCoordinatorDeps): SyncCoordinator {
  const { driver, maintenance, transport, boundCommands, clock } = deps;
  const random = deps.random ?? Math.random;
  const pageSize = deps.pullPageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = deps.maxPagesPerPass ?? DEFAULT_MAX_PAGES;
  const maxOps = deps.maxOpsPerPass ?? DEFAULT_MAX_OPS;

  let inFlight: Promise<SyncPassResult> | null = null;
  let activeController: AbortController | null = null;

  /** 事务提交后的 GC；失败不改变同步结果，由下次启动对账重试。 */
  async function runPostCommitGc(): Promise<void> {
    try {
      await collectAttachmentGarbage({
        driver,
        ...(deps.attachmentFiles ? { files: deps.attachmentFiles } : {}),
      });
    } catch {
      // GC 是提交后的清理步骤，失败不回滚已提交数据。
    }
  }

  function emptyResult(outcome: SyncPassResult['outcome'], extra: Partial<SyncPassResult> = {}): SyncPassResult {
    return {
      outcome,
      pushedOps: 0,
      acceptedAcks: 0,
      pulledOps: 0,
      cursorLibrarySeq: 0,
      changedPlanIds: [],
      failure: null,
      ...extra,
    };
  }

  /** 把失败输入转成退避/暂停/阻塞结果并写运行时状态。 */
  async function failResult(input: {
    status?: number | null;
    code?: string | null;
    network?: boolean;
    retryAfterMs?: number;
    planId?: string | null;
    now: string;
  }): Promise<SyncPassResult> {
    const classification = classifySyncFailure({
      status: input.status,
      code: input.code,
      network: input.network,
      retryAfterMs: input.retryAfterMs,
    });
    const currentRuntime = await readSyncRuntimeState(driver);
    const code = classification.code;

    if (classification.action === 'cancelled') {
      return emptyResult('cancelled');
    }
    if (classification.action === 'retry_backoff') {
      const attempt = currentRuntime.attemptCount + 1;
      const backoffResult = computeSyncBackoff({ attempt, retryAfterMs: input.retryAfterMs, random });
      const retryAfterAt = new Date(new Date(input.now).getTime() + backoffResult.delayMs).toISOString();
      await updateSyncRuntimeState(
        driver,
        {
          state: 'backoff',
          reasonCode: code,
          attemptCount: attempt,
          retryAfterAt,
          lastAttemptAt: input.now,
          lastErrorCode: code,
          lastErrorAt: input.now,
        },
        input.now,
      );
      return emptyResult('backoff', {
        failure: { code, retryAfterAt },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    if (classification.action === 'pause_needs_relogin') {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'needs_relogin',
          reasonCode: code,
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: input.now,
          lastErrorCode: code,
          lastErrorAt: input.now,
        },
        input.now,
      );
      return emptyResult('needs_relogin', {
        failure: { code, retryAfterAt: null },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    if (classification.action === 'blocked') {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'blocked',
          reasonCode: code,
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: input.now,
          lastErrorCode: code,
          lastErrorAt: input.now,
        },
        input.now,
      );
      return emptyResult('blocked', {
        failure: { code, retryAfterAt: null },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    if (classification.action === 'purge_library_scope') {
      await resetSyncScope({ reason: 'library_purged', now: input.now });
      return emptyResult('unbound', {
        failure: { code, retryAfterAt: null },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    if (classification.action === 'purge_plan_scope') {
      const planId = typeof input.planId === 'string' && input.planId.length > 0 ? input.planId : null;
      if (planId) {
        const binding = await readBinding(driver);
        if (binding && binding.state === 'bound' && typeof binding.library_id === 'string') {
          const libraryId = binding.library_id;
          await driver.transaction(async (tx) => {
            const state = purgePlan(await loadBaselineState(tx, libraryId), planId);
            await persistBaselineState(tx, state, input.now);
            await purgePlanScope(tx, {
              planId,
              libraryId,
              epoch: binding.epoch ?? 0,
              now: input.now,
            });
          });
          await runPostCommitGc();
          await updateSyncRuntimeState(
            driver,
            {
              state: 'idle',
              reasonCode: null,
              attemptCount: 0,
              retryAfterAt: null,
              lastAttemptAt: input.now,
              lastErrorCode: code,
              lastErrorAt: input.now,
            },
            input.now,
          );
          return emptyResult('idle', {
            changedPlanIds: [planId],
            changeReason: 'purge',
            failure: { code, retryAfterAt: null },
            cursorLibrarySeq: await readCursor(driver),
          });
        }
      }
      return emptyResult('idle', {
        failure: { code, retryAfterAt: null },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    if (
      classification.action === 'snapshot_repair' ||
      classification.action === 'refresh_preview' ||
      classification.action === 'conflict_repair'
    ) {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'repairing',
          reasonCode: code,
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: input.now,
          lastErrorCode: code,
          lastErrorAt: input.now,
        },
        input.now,
      );
      return emptyResult('repairing', {
        failure: { code, retryAfterAt: null },
        cursorLibrarySeq: await readCursor(driver),
      });
    }
    // idle / 其它：不动数据。
    return emptyResult('idle', {
      failure: { code, retryAfterAt: null },
      cursorLibrarySeq: await readCursor(driver),
    });
  }

  /** 把服务端失败响应归类落地；`CONFLICT(library_not_bound)` 按 LIBRARY_PURGED 处理。 */
  async function failFromResponse(
    response: SyncTransportResponse,
    now: string,
    extra: { network?: boolean } = {},
  ): Promise<SyncPassResult> {
    let status = response.status;
    let code = wireErrorCode(response.json);
    const reason = wireErrorReason(response.json);
    if (code === 'CONFLICT' && reason === 'library_not_bound') {
      status = 410;
      code = 'LIBRARY_PURGED';
    }
    return failResult({
      status,
      code,
      retryAfterMs: wireRetryAfterMs(response),
      planId: wireErrorPlanId(response.json),
      now,
      ...extra,
    });
  }

  async function readCursor(drv: SqliteDriver): Promise<number> {
    const rows = await drv.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
    return Number(rows[0]?.['library_seq'] ?? 0);
  }

  async function send(
    request: Omit<SyncTransportRequest, 'auth'> & { auth?: SyncTransportRequest['auth'] },
    signal: AbortSignal,
  ): Promise<SyncTransportResponse> {
    return transport.send({ auth: 'device', ...request, signal });
  }

  async function handleRepair(input: {
    passGeneration: number;
    now: string;
    signal: AbortSignal;
    bindingLibraryId: string;
    cursor: number;
    triggerCode: SyncFailureCode;
    reasonCode: string;
  }): Promise<SyncPassResult> {
    const snapshotResp = await send(
      {
        method: 'GET',
        path: SYNC_ENDPOINTS.snapshot,
        timeoutMs: SYNC_DEFAULTS.snapshotTimeoutMs,
      },
      input.signal,
    );
    if (snapshotResp.status >= 400) {
      return await failFromResponse(snapshotResp, input.now);
    }
    if (!isRecord(snapshotResp.json)) {
      return failResult({ status: 500, code: 'SERVER_ERROR', now: input.now });
    }
    const wrapper = snapshotResp.json as unknown as SyncSnapshotWrapper;
    if (typeof wrapper.library_id !== 'string' || wrapper.library_id.length === 0 || !isRecord(wrapper.snapshot)) {
      return failResult({ status: 500, code: 'SERVER_ERROR', now: input.now });
    }
    if (wrapper.library_id !== input.bindingLibraryId) {
      // 服务端库已不是本地绑定的那个库：按库被清除处理，仅清同步元数据，业务数据保留。
      return failResult({ status: 410, code: 'LIBRARY_PURGED', now: input.now });
    }
    if (wrapper.protocol_version !== SYNC_PROTOCOL_VERSION || wrapper.snapshot.protocolVersion !== SYNC_PROTOCOL_VERSION) {
      return failResult({ status: 400, code: 'UNSUPPORTED_PROTOCOL_VERSION', now: input.now });
    }
    if (
      wrapper.merge_rules_version !== SYNC_MERGE_RULES_VERSION ||
      wrapper.snapshot.mergeRulesVersion !== SYNC_MERGE_RULES_VERSION
    ) {
      return failResult({ status: 400, code: 'UNSUPPORTED_MERGE_RULES_VERSION', now: input.now });
    }
    assertSnapshotShape(wrapper);

    const ahead = await localAheadOfSnapshot(driver, wrapper);
    if (ahead.ahead) {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'repairing',
          reasonCode: input.reasonCode,
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: input.now,
          lastErrorCode: input.triggerCode,
          lastErrorAt: input.now,
        },
        input.now,
      );
      return emptyResult('repairing', {
        cursorLibrarySeq: input.cursor,
        failure: { code: input.triggerCode, retryAfterAt: null },
      });
    }

    await maintenance.assertBindingGeneration(input.passGeneration);
    const bootstrapped = await snapshotBootstrap(driver, {
      wrapper,
      passGeneration: input.passGeneration,
      now: input.now,
    });
    await updateSyncRuntimeState(
      driver,
      {
        state: 'idle',
        reasonCode: null,
        attemptCount: 0,
        retryAfterAt: null,
        lastAttemptAt: input.now,
        lastSuccessAt: input.now,
        lastErrorCode: null,
        lastErrorAt: null,
      },
      input.now,
    );
    return {
      outcome: bootstrapped.changedPlanIds.length > 0 ? 'pulled' : 'idle',
      pushedOps: 0,
      acceptedAcks: 0,
      pulledOps: 0,
      cursorLibrarySeq: bootstrapped.cursorLibrarySeq,
      changedPlanIds: bootstrapped.changedPlanIds,
      failure: null,
      changeReason: 'bootstrap',
    };
  }

  async function doPass(): Promise<SyncPassResult> {
    const now = clock.nowIso();
    let work;
    try {
      work = await maintenance.beginSyncWork('sync');
    } catch (error) {
      if (error instanceof MaintenanceError && error.code === 'MAINTENANCE_ACTIVE') {
        // 维护期触发：paused，不进 backoff、不写表。
        return emptyResult('paused');
      }
      throw error;
    }

    const controller = new AbortController();
    activeController = controller;
    const onAbort = (): void => controller.abort();
    if (work.signal.aborted) controller.abort();
    else work.signal.addEventListener('abort', onAbort, { once: true });
    const signal = controller.signal;

    let context: { passGeneration: number; bindingLibraryId: string; epoch: number } | null = null;

    try {
      const binding = await readBinding(driver);
      if (!binding || binding.state !== 'bound' || typeof binding.library_id !== 'string' || binding.library_id.length === 0) {
        await updateSyncRuntimeState(driver, { state: 'unbound', attemptCount: 0, retryAfterAt: null }, now);
        return emptyResult('unbound');
      }
      const passGeneration = Number(binding.binding_generation ?? 0);
      const bindingLibraryId = binding.library_id;
      const epoch = binding.epoch ?? 0;
      context = { passGeneration, bindingLibraryId, epoch };

      // 协商：版本、合并规则与最低客户端版本。
      const protocolResp = await send(
        {
          method: 'GET',
          path: SYNC_ENDPOINTS.protocol,
          auth: 'none',
          query: {
            protocol_version: String(SYNC_PROTOCOL_VERSION),
            merge_rules_version: String(SYNC_MERGE_RULES_VERSION),
            client_version: deps.clientVersion,
          },
          timeoutMs: 15_000,
        },
        signal,
      );
      if (protocolResp.status >= 400) {
        return await failFromResponse(protocolResp, now);
      }
      const protocol = protocolResp.json;
      if (!isProtocolResponse(protocol) || protocol.protocolVersion !== SYNC_PROTOCOL_VERSION) {
        return failResult({ status: 400, code: 'UNSUPPORTED_PROTOCOL_VERSION', now });
      }
      if (protocol.mergeRulesVersion !== SYNC_MERGE_RULES_VERSION) {
        return failResult({ status: 400, code: 'UNSUPPORTED_MERGE_RULES_VERSION', now });
      }
      const clientComparison = compareClientVersions(deps.clientVersion, protocol.minClientVersion);
      if (clientComparison === null || clientComparison < 0) {
        return failResult({ status: 400, code: 'CLIENT_VERSION_TOO_OLD', now });
      }

      let pushedOps = 0;
      let acceptedAcks = 0;
      let pulledOps = 0;
      const changedPlanIds = new Set<string>();
      let changeReason: SyncPassResult['changeReason'];

      // 推送：批量。损坏信封就地隔离，继续推送其余有效待发操作。
      const pending = (await listOutbox(driver)).filter((row) => row.state === 'pending');
      const ops: SyncOp[] = [];
      for (const row of pending) {
        if (ops.length >= maxOps) break;
        try {
          ops.push(parseOutboxEnvelope(row));
        } catch (error) {
          if (!(error instanceof BoundSyncError) || error.code !== 'REPLICA_STATE_INVALID') throw error;
          await maintenance.assertBindingGeneration(passGeneration);
          await driver.transaction(async (tx) => {
            await tx.execute(
              `UPDATE sync_outbox
               SET state = 'quarantined', quarantine_code = 'INVALID_ENVELOPE', depends_on_json = '[]'
               WHERE op_id = ? AND state = 'pending'`,
              [row.op_id],
            );
          });
        }
      }
      if (ops.length > 0) {
        const pushResp = await send({ method: 'POST', path: SYNC_ENDPOINTS.push, json: { ops } }, signal);
        if (pushResp.status >= 400) {
          return await failFromResponse(pushResp, now);
        }
        if (!isPushResponse(pushResp.json)) {
          return failResult({ status: 500, code: 'SERVER_ERROR', now });
        }
        const pushBody = pushResp.json;
        if (pushBody.epoch !== epoch) {
          // 服务端库代次已变化：不按过期基线消化 ack，转入修复流程（发件箱保留，待快照/重放收敛）。
          return await handleRepair({
            passGeneration,
            now,
            signal,
            bindingLibraryId,
            cursor: await readCursor(driver),
            triggerCode: 'LIBRARY_EPOCH_CHANGED',
            reasonCode: 'LIBRARY_EPOCH_CHANGED',
          });
        }

        const purgePlanIds = new Set<string>();
        for (const entry of pushBody.results) {
          if (entry.code !== 'PLAN_PURGED') continue;
          if (typeof entry.plan_id === 'string' && entry.plan_id.length > 0) {
            purgePlanIds.add(entry.plan_id);
            continue;
          }
          const rows = await driver.query<Row>('SELECT plan_id FROM sync_outbox WHERE op_id = ?', [entry.op_id]);
          if (typeof rows[0]?.['plan_id'] === 'string') purgePlanIds.add(rows[0]['plan_id'] as string);
        }

        const acks: SyncAck[] = pushBody.results.map((entry) => ({
          opId: entry.op_id,
          status: entry.status,
          ...(entry.code !== undefined ? { code: entry.code } : {}),
          ...(entry.library_seq !== undefined ? { librarySeq: entry.library_seq } : {}),
          epoch: pushBody.epoch,
          receivedAt: now,
        }));
        await maintenance.assertBindingGeneration(passGeneration);
        await boundCommands.applyAcks(acks);
        pushedOps = ops.length;
        acceptedAcks = acks.filter((ack) => ack.status === 'accepted' || ack.status === 'duplicate').length;

        // PLAN_PURGED：只清对应计划作用域（业务行 + 冲突 + 发件箱隔离 + blob 待 GC）。
        for (const planId of [...purgePlanIds].sort()) {
          await maintenance.assertBindingGeneration(passGeneration);
          await driver.transaction(async (tx) => {
            const state = purgePlan(await loadBaselineState(tx, bindingLibraryId), planId);
            await persistBaselineState(tx, state, now);
            await purgePlanScope(tx, { planId, libraryId: bindingLibraryId, epoch, now });
          });
          changedPlanIds.add(planId);
          changeReason = 'purge';
        }
        if (purgePlanIds.size > 0) await runPostCommitGc();
      }

      // 拉取：50 条/页，单 pass 在页数与操作条数预算内循环。
      let cursor = await readCursor(driver);
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const pullResp = await send(
          {
            method: 'GET',
            path: SYNC_ENDPOINTS.pull,
            query: { since: String(cursor), limit: String(pageSize) },
          },
          signal,
        );
        if (pullResp.status >= 400) {
          const pullErrorCode = wireErrorCode(pullResp.json);
          if (
            pullResp.status === 409 &&
            (pullErrorCode === 'CURSOR_AHEAD' || pullErrorCode === 'SNAPSHOT_REQUIRED')
          ) {
            return await handleRepair({
              passGeneration,
              now,
              signal,
              bindingLibraryId,
              cursor,
              triggerCode: pullErrorCode,
              reasonCode: wireErrorReason(pullResp.json) ?? pullErrorCode,
            });
          }
          return await failFromResponse(pullResp, now);
        }
        if (!isPullResponse(pullResp.json)) {
          return failResult({ status: 500, code: 'SERVER_ERROR', now });
        }
        const page = pullResp.json;
        if (page.epoch !== epoch) {
          return await handleRepair({
            passGeneration,
            now,
            signal,
            bindingLibraryId,
            cursor,
            triggerCode: 'LIBRARY_EPOCH_CHANGED',
            reasonCode: 'LIBRARY_EPOCH_CHANGED',
          });
        }
        if (page.ops.length === 0) {
          // 不可见条目仍会推进服务端 next_cursor：必须把游标落库，再按 has_more 继续翻页。
          await maintenance.assertBindingGeneration(passGeneration);
          const advanced = await advancePullCursor(driver, {
            passGeneration,
            epoch: page.epoch,
            nextCursor: page.next_cursor,
            now,
          });
          if (advanced <= cursor) break;
          cursor = advanced;
          if (!page.has_more) break;
          continue;
        }

        await maintenance.assertBindingGeneration(passGeneration);
        const applied = await applyRemotePage(driver, {
          page: {
            epoch: page.epoch,
            library_seq: page.library_seq,
            ops: page.ops,
            next_cursor: page.next_cursor,
            has_more: page.has_more,
          },
          passGeneration,
          now,
        });
        pulledOps += applied.applied + applied.duplicate;
        for (const planId of applied.changedPlanIds) changedPlanIds.add(planId);
        cursor = applied.cursorLibrarySeq;
        if (applied.applied > 0 || applied.duplicate > 0) changeReason = 'pull';
        if (pulledOps >= maxOps) break;
        if (!page.has_more) break;
      }

      await updateSyncRuntimeState(
        driver,
        {
          state: 'idle',
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: now,
          lastSuccessAt: now,
          reasonCode: null,
          lastErrorCode: null,
          lastErrorAt: null,
        },
        now,
      );
      await runPostCommitGc();

      const outcome: SyncPassResult['outcome'] =
        pulledOps > 0 ? 'pulled' : pushedOps > 0 ? 'pushed' : 'idle';
      return {
        outcome,
        pushedOps,
        acceptedAcks,
        pulledOps,
        cursorLibrarySeq: cursor,
        changedPlanIds: [...changedPlanIds].sort(),
        failure: null,
        ...(changeReason !== undefined ? { changeReason } : {}),
      };
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        // 维护抢占：零表写入。
        return emptyResult('cancelled');
      }
      if (error instanceof MaintenanceError) {
        // 代次不匹配等 → 零写入，不进入 backoff。
        return emptyResult('cancelled');
      }
      if (
        error instanceof SyncCoordinatorError &&
        (error.code === 'BINDING_GENERATION_MISMATCH' || error.code === 'NOT_BOUND')
      ) {
        // 落地守卫命中（迟到解绑 / 代次变化）：事务已回滚，零数据写入。
        return emptyResult('cancelled');
      }
      if (error instanceof BoundSyncError && (error.code === 'NOT_BOUND' || error.code === 'READ_ONLY')) {
        return emptyResult('cancelled');
      }
      if (
        (error instanceof SyncCoordinatorError || error instanceof BoundSyncError) &&
        (error.code === 'ACK_APPLY_DEFERRED' ||
          error.code === 'PULL_CURSOR_AHEAD' ||
          error.code === 'LIBRARY_EPOCH_CHANGED')
      ) {
        if (context) {
          try {
            const epochChanged = error.code === 'LIBRARY_EPOCH_CHANGED';
            return await handleRepair({
              passGeneration: context.passGeneration,
              now,
              signal,
              bindingLibraryId: context.bindingLibraryId,
              cursor: await readCursor(driver),
              triggerCode: epochChanged ? 'LIBRARY_EPOCH_CHANGED' : 'CURSOR_AHEAD',
              reasonCode: epochChanged ? 'LIBRARY_EPOCH_CHANGED' : 'ACK_APPLY_DEFERRED',
            });
          } catch {
            return await failResult({ status: 500, code: 'SERVER_ERROR', now });
          }
        }
        return await failResult({ status: 409, code: 'CONFLICT', now });
      }
      if (
        error instanceof SyncCoordinatorError &&
        (error.code === 'SNAPSHOT_INVALID' || error.code === 'SNAPSHOT_HASH_MISMATCH')
      ) {
        return failResult({ status: 500, code: 'SERVER_ERROR', now });
      }
      if (
        (error instanceof SyncCoordinatorError || error instanceof BoundSyncError) &&
        (error.code === 'ACK_INVALID' || error.code === 'ACK_NOT_FOUND' || error.code === 'REPLICA_STATE_INVALID')
      ) {
        return failResult({ status: 409, code: 'CONFLICT', now });
      }

      // 传输级异常：保留服务端错误码、Retry-After 与网络标记，交给统一分类。
      const raw = error as { status?: unknown; code?: unknown; retryAfterMs?: unknown };
      const status = typeof raw.status === 'number' ? raw.status : null;
      const code = typeof raw.code === 'string' ? raw.code : null;
      const retryAfterMs =
        typeof raw.retryAfterMs === 'number' && Number.isFinite(raw.retryAfterMs) ? raw.retryAfterMs : undefined;
      const network = code === 'NETWORK_UNAVAILABLE' || (status === null && code === null);
      try {
        return await failResult({ status, code, network, retryAfterMs, now });
      } catch {
        return emptyResult('backoff', { failure: null });
      }
    } finally {
      work.signal.removeEventListener?.('abort', onAbort);
      activeController = null;
      work.complete();
    }
  }

  function runSyncPass(): Promise<SyncPassResult> {
    if (inFlight) return inFlight;
    inFlight = doPass().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function resetSyncScopeScoped(input: { reason: string; now: string }): Promise<void> {
    await driver.transaction(async (tx) => {
      for (const table of [
        'sync_outbox',
        'sync_ack_receipts',
        'sync_applied_ops',
        'sync_conflicts',
        'sync_blob_cache',
        'sync_snapshot_meta',
        'sync_merge_state',
        'sync_cursor',
        'sync_replica',
        'sync_member_links',
        'sync_private_drafts',
        'sync_private_draft_cursor',
      ]) {
        await tx.execute(`DELETE FROM ${table}`);
      }
      const rows = await tx.query<Row>('SELECT binding_generation FROM sync_binding WHERE id = 1');
      const generation = Number(rows[0]?.['binding_generation'] ?? 0) + 1;
      await tx.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
           replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)
         ON CONFLICT(id) DO UPDATE SET state = 'unbound', library_id = NULL, account_id = NULL,
           instance_id = NULL, epoch = NULL, replica_id = NULL, read_only = 0,
           binding_generation = excluded.binding_generation, bound_at = NULL,
           updated_at = excluded.updated_at`,
        [generation, input.now],
      );
      await updateSyncRuntimeStateInTx(
        tx,
        {
          state: 'unbound',
          reasonCode: input.reason,
          attemptCount: 0,
          retryAfterAt: null,
          lastAttemptAt: null,
          lastErrorCode: null,
          lastErrorAt: null,
        },
        input.now,
      );
    });
  }

  async function resetSyncScope(input: { reason: 'unbind' | 'library_purged' | 'remove_local_copy'; now?: string }): Promise<void> {
    await resetSyncScopeScoped({ reason: input.reason, now: input.now ?? clock.nowIso() });
    await runPostCommitGc();
  }

  async function prepareAfterStartup(): Promise<void> {
    const now = clock.nowIso();
    const current = await readSyncRuntimeState(driver);
    if (current.state === 'syncing') {
      await updateSyncRuntimeState(driver, { state: 'idle' }, now);
    }
    const binding = await readBinding(driver);
    const bound = Boolean(binding && binding.state === 'bound');
    if (!bound && current.state !== 'unbound') {
      await updateSyncRuntimeState(driver, { state: 'unbound' }, now);
    }
  }

  async function readBindingGeneration(): Promise<number> {
    const rows = await driver.query<Row>('SELECT binding_generation FROM sync_binding WHERE id = 1');
    return Number(rows[0]?.['binding_generation'] ?? 0);
  }

  return {
    runSyncPass,
    cancel() {
      activeController?.abort();
    },
    async readRuntime() {
      return toRuntimeSnapshot(await readSyncRuntimeState(driver));
    },
    resetSyncScope,
    prepareAfterStartup,
    readBindingGeneration,
    async read(): Promise<LocalSyncReadModel> {
      return boundCommands.read();
    },
    async getState() {
      const binding = await readBinding(driver);
      const bound = Boolean(binding && binding.state === 'bound');
      const runtime = await readSyncRuntimeState(driver);
      const maintenanceActive = await maintenance.isActive();
      const readOnly = maintenanceActive || (bound && Number(binding?.read_only ?? 0) === 1);
      return { binding: bound ? 'bound' : 'unbound', runtime, readOnly };
    },
  };
}
