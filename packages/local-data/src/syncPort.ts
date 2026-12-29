/**
 * SyncPort 装配：登录/凭证、绑定会话、fork 修复、设备、冲突、解绑与变更订阅。
 *
 * 合并/冲突推导/事务边界复用本地同步协调器与共享状态核；网络全部经 `SyncTransport`；
 * `now`/`random` 由外部注入；只覆盖同步引起的变更（本地业务写入不触发事件）。
 */
import type {
  AttachmentFileStore,
  OperatorBindingProvider,
  SyncBindPreviewView,
  SyncVersionIssueView,
  SyncBindResultView,
  SyncChangeEvent,
  SyncConnectionView,
  SyncCredentialScope,
  SyncCredentialStore,
  SyncDeviceCredentialRecord,
  SyncDeviceView,
  SyncPort,
  SyncResolveConflictInput,
  SyncResolveResultView,
  SyncSessionRecord,
  SyncStatusView,
  SyncTransport,
  SyncUnbindResultView,
  SyncBindConfirmationView,
  WorkspaceStore,
} from '@tripatlas/core';
import { SYNC_ENDPOINTS, SYNC_DEFAULTS } from '@tripatlas/core';
import { sha256Bytes } from '@tripatlas/core/contract';
import {
  buildSyncBindConfirmationCopy,
  buildSyncConflictViews,
  authorizeRegisterWriteForRole,
  canResolveRegisterAsRole,
  describeSyncError,
  resolveSyncFailureCopy,
  SYNC_OFFLINE_UNBIND_NOTE,
  unresolvableReasonText,
  type SyncConflictInput,
  type SyncConflictView,
  type SyncFailureCode,
} from '@tripatlas/core/sync';
import {
  applyOp,
  compareClientVersions,
  createMergeState,
  projectPlan,
  SYNC_PROTOCOL_VERSION,
  SYNC_MERGE_RULES_VERSION,
  type MergeState,
  type PlanProjection,
} from '@tripatlas/sync';

import type { SqliteDriver } from './driver.js';
import { createSqliteBoundCommandRunner } from './boundCommands.js';
import type { BoundCommandRunner } from './boundCommands.js';
import {
  assertBoundBinding,
  listOutbox,
  loadBaselineState,
  parseOutboxEnvelope,
  readBinding,
} from './boundSyncState.js';
import type { MaintenanceCoordinator } from './maintenance.js';
import { collectAttachmentGarbage } from './attachmentGc.js';
import type { SyncCoordinator, SyncPassResult } from './syncCoordinator.js';
import { updateSyncRuntimeState, updateSyncRuntimeStateInTx } from './syncCoordinator.js';
import { exportLocalRegisters, type LocalRegisterExportResult } from './localRegisterExport.js';
import { snapshotBootstrapInTx, type SyncSnapshotWrapper } from './snapshotBootstrap.js';
import {
  hasSharedCopies,
  listSharedCopies,
  readSharedCopy,
  readSharedPlanProjection,
  readSharedSyncSummary,
  resolveSharedConflict,
  runSharedSyncPass,
  type SharedSyncPassResult,
} from './sharedSync.js';
import { runPrivateDraftSyncPass } from './privateDraftSync.js';
import { SyncCoordinatorError, wireErrorCode, wireErrorReason } from './syncErrors.js';
import type { DeviceBindingRegistryPort } from './spaceRegistry.js';
import type { SqliteWorkspaceReset } from './workspaceReset.js';

type Row = Record<string, unknown>;

function versionIssueView(issue: SyncVersionIssue): SyncVersionIssueView {
  return {
    clientVersion: issue.clientVersion,
    minClientVersion: issue.minClientVersion,
    recommendedClientVersion: issue.recommendedClientVersion,
    serverVersion: issue.serverVersion,
    protocolVersion: issue.protocolVersion,
    mergeRulesVersion: issue.mergeRulesVersion,
  };
}

interface SyncVersionIssue {
  clientVersion?: string | null;
  minClientVersion?: string | null;
  recommendedClientVersion?: string | null;
  serverVersion?: string | null;
  protocolVersion?: number | null;
  mergeRulesVersion?: number | null;
}

function versionIssueFromError(json: unknown, code: string): SyncVersionIssue & { code: string } {
  const root = isRecord(json) ? json : {};
  const nested = isRecord(root['error']) ? root['error'] : root;
  const details = isRecord(nested['details']) ? nested['details'] : {};
  const server = isRecord(details['server']) ? details['server'] : {};
  return {
    code,
    clientVersion: asString(details['clientVersion']),
    minClientVersion: asString(server['minClientVersion']) ?? asString(details['minClientVersion']),
    recommendedClientVersion:
      asString(server['recommendedClientVersion']) ?? asString(details['recommendedClientVersion']),
    serverVersion: asString(server['serverVersion']) ?? asString(details['serverVersion']),
    protocolVersion: asNumber(server['protocolVersion']) ?? asNumber(details['protocolVersion']),
    mergeRulesVersion: asNumber(server['mergeRulesVersion']) ?? asNumber(details['mergeRulesVersion']),
  };
}

/** SyncPort 编排层错误（风格对齐 BoundSyncError / SyncCoordinatorError）。 */
export type SyncPortErrorCode =
  | 'NOT_CONNECTED'
  | 'NOT_SIGNED_IN'
  | 'PREVIEW_STALE'
  | 'BIND_SESSION_NOT_FOUND'
  | 'PROTOCOL_INCOMPATIBLE'
  | 'DEGRADED_FORK'
  | 'INVALID_STATE'
  | 'CONFIRM_REQUIRED'
  | 'ACTOR_MEMBER_UNRESOLVED'
  | 'BLOB_BYTES_MISSING'
  | 'BLOB_INTEGRITY_MISMATCH'
  | 'ACCOUNT_SWITCH_BLOCKED'
  | 'ACCOUNT_BOUND_IN_OTHER_SPACE'
  | 'CONFLICT_NOT_RESOLVABLE';

export class SyncPortError extends Error {
  constructor(
    readonly code: SyncPortErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SyncPortError';
  }
}

export interface SyncPortDeps {
  readonly driver: SqliteDriver;
  readonly coordinator: SyncCoordinator;
  readonly boundCommands: BoundCommandRunner;
  readonly transport: SyncTransport;
  readonly credentials: SyncCredentialStore;
  readonly maintenance: MaintenanceCoordinator;
  /** 附件文件存储：暂存 blob 时读取真实字节并校验 size/sha256。 */
  readonly attachmentFiles: AttachmentFileStore;
  /** 工作区存储：`removeLocalCopy` 复用其 `clearAll()` 统一清空入口。 */
  readonly store: WorkspaceStore;
  /** 操作者上下文提供器：解析「计划 → 账号成员」以确定命令 actor。 */
  readonly operatorBinding?: OperatorBindingProvider;
  readonly clock: { nowIso(): string };
  /** 端侧实例 ID（凭证命名空间的一部分）。 */
  readonly instanceId: string;
  /** 当前本地空间 ID（凭证命名空间与单账号单绑定约束）。 */
  readonly spaceId?: string;
  /** 设备级空间绑定注册表：同一账号同一时刻只允许一个空间处于绑定态。 */
  readonly deviceBindingRegistry?: DeviceBindingRegistryPort;
  readonly workspaceReset?: SqliteWorkspaceReset;
  readonly clientVersion: string;
  readonly random?: () => number;
}

interface BindSession {
  bindingSessionId: string;
  previewToken: string;
  previewHash: string;
  manifestHash: string;
  localPlans: Record<string, Record<string, unknown>>;
  planIds: string[];
  stagedBlobs: Array<{ sha256: string; byteSize: number; mimeType: string; attachmentId: string; planId: string }>;
  expiresAt: string | null;
  libraryId: string | null;
  epoch: number | null;
  librarySeq: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function confirmationView(input: { estimatedBytes: number; quotaBytes: number }): SyncBindConfirmationView {
  const copy = buildSyncBindConfirmationCopy({ estimatedBytes: input.estimatedBytes, quotaBytes: input.quotaBytes });
  return { title: copy.title, points: copy.points.map((point) => point.text) };
}

export function createSyncPort(deps: SyncPortDeps): SyncPort {
  const { driver, coordinator, boundCommands, transport, credentials, maintenance, clock, attachmentFiles, store } = deps;
  const operatorBinding = deps.operatorBinding;
  const random = deps.random ?? Math.random;
  const instanceId = deps.instanceId;
  const spaceId = deps.spaceId?.trim() || 'space_default';
  const scopeSpaceId = deps.spaceId?.trim() || undefined;
  const bindingRegistry = deps.deviceBindingRegistry;
  const workspaceReset = deps.workspaceReset;

  let serverUrl: string | null = null;
  let protocolVersion: number | null = null;
  let mergeRulesVersion: number | null = null;
  let minClientVersion: string | null = null;
  let serverVersion: string | null = null;
  let recommendedClientVersion: string | null = null;
  let negotiationIssue: (SyncVersionIssue & { code: string }) | null = null;
  let accountId: string | null = null;
  let account: { accountId: string; displayName: string; email: string } | null = null;
  const sessions = new Map<string, BindSession>();
  const listeners = new Set<(event: SyncChangeEvent) => void>();

  const withCredentialWrite = <T>(work: () => Promise<T>): Promise<T> =>
    workspaceReset ? workspaceReset.withCredentialWrite(work) : work();

  workspaceReset?.attachSyncRuntime({
    accountId: () => accountId,
    release: async (device, session) => {
      if (serverUrl) await releaseCredentialRecordsBestEffort(device, session);
    },
    invalidate: (target) => {
      if (accountId !== null && accountId !== target) return;
      sessions.clear();
      accountId = null;
      account = null;
    },
  });

  function emit(event: SyncChangeEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // 订阅者异常不影响同步流程。
      }
    }
  }

  async function readBindingRow(): Promise<Row | undefined> {
    const rows = await driver.query<Row>('SELECT * FROM sync_binding WHERE id = 1');
    return rows[0];
  }

  async function boundAccountId(): Promise<string | null> {
    const binding = await readBindingRow();
    if (!binding || binding['state'] !== 'bound') return null;
    const value = binding['account_id'];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  async function sharedAccountId(): Promise<string | null> {
    const rows = await driver.query<Row>(
      'SELECT account_id FROM sync_shared_copies WHERE account_id IS NOT NULL LIMIT 1',
    );
    const value = rows[0]?.['account_id'];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  function credentialScopeFor(targetAccountId: string): SyncCredentialScope {
    return { instanceId, accountId: targetAccountId, ...(scopeSpaceId ? { spaceId: scopeSpaceId } : {}) };
  }

  async function resolveScope(): Promise<SyncCredentialScope | null> {
    const effective = accountId ?? (await boundAccountId()) ?? (await sharedAccountId());
    return effective ? credentialScopeFor(effective) : null;
  }

  /**
   * 解析计划内操作者成员（已绑定空间必须来自操作者上下文，绝不回退 'local-owner'）。
   *
   * @throws SyncPortError('ACTOR_MEMBER_UNRESOLVED') 未注入 provider 或该计划无映射成员。
   */
  async function resolveActorMemberId(planId: string): Promise<string> {
    if (!operatorBinding) {
      throw new SyncPortError('ACTOR_MEMBER_UNRESOLVED', '未注入操作者上下文，无法解析命令成员', { planId });
    }
    const binding = await operatorBinding();
    const memberId =
      binding.sharedMemberIdByPlan?.[planId] ?? binding.memberIdByPlan?.[planId];
    if (typeof memberId !== 'string' || memberId.length === 0) {
      throw new SyncPortError('ACTOR_MEMBER_UNRESOLVED', `计划 ${planId} 未映射到当前账号成员`, {
        planId,
        bindingState: binding.state,
      });
    }
    return memberId;
  }

  type ConflictActorRole = 'owner' | 'admin' | 'participant';

  /** 解析计划冲突的操作者成员与角色：共享副本优先使用服务端下发的成员身份。 */
  async function resolvePlanActor(
    planId: string,
  ): Promise<{ role: ConflictActorRole | null; memberId: string }> {
    const sharedCopy = await readSharedCopy(driver, planId);
    if (sharedCopy) {
      const role: ConflictActorRole | null =
        sharedCopy.role === 'owner' || sharedCopy.role === 'admin' || sharedCopy.role === 'participant'
          ? sharedCopy.role
          : null;
      return { role, memberId: sharedCopy.member_id };
    }
    const binding = operatorBinding ? await operatorBinding() : null;
    const mapped = binding?.sharedMemberIdByPlan?.[planId] ?? binding?.memberIdByPlan?.[planId] ?? '';
    let members: Array<{ id: string; userId?: string; role: string; status?: string }> = [];
    try {
      members = await store.members.listByPlan(planId);
    } catch {
      members = [];
    }
    let member = mapped ? members.find((item) => item.id === mapped && item.status === 'active') : undefined;
    if (!member && (!binding || binding.state === 'unbound')) {
      member = members.find((item) => item.userId === 'local-owner' && item.status === 'active');
    }
    const role: ConflictActorRole | null =
      member?.role === 'owner' || member?.role === 'admin' || member?.role === 'participant'
        ? member.role
        : null;
    return { role, memberId: member?.id ?? mapped };
  }

  /** 读取计划完整合并投影（共享副本或已绑定自有库的基线 + 待发覆盖层）。 */
  async function loadPlanProjection(planId: string): Promise<PlanProjection | null> {
    const shared = await readSharedPlanProjection(driver, planId);
    if (shared) return shared;
    const rawBinding = await readBinding(driver);
    if (!rawBinding || rawBinding.state !== 'bound') return null;
    let binding: ReturnType<typeof assertBoundBinding>;
    try {
      binding = assertBoundBinding(rawBinding);
    } catch {
      return null;
    }
    let baseline: MergeState;
    try {
      baseline = await loadBaselineState(driver, binding.library_id);
    } catch {
      baseline = createMergeState({ libraryId: binding.library_id });
    }
    const overlay = JSON.parse(JSON.stringify(baseline)) as MergeState;
    for (const row of await listOutbox(driver)) {
      if (row.state !== 'pending') continue;
      try {
        const op = parseOutboxEnvelope(row);
        if (op.libraryId !== binding.library_id) continue;
        applyOp(overlay, op);
      } catch {
        // 损坏或无法应用的待发操作不参与投影，与本地同步读模型保持一致。
      }
    }
    return projectPlan(overlay, planId);
  }

  /** 规范化 sha256（去掉 `sha256:` 前缀并小写）用于比对与请求头。 */
  function normalizeSha(value: string): string {
    const stripped = value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
    return stripped.toLowerCase();
  }

  /** 事务提交后的附件回收；失败只影响回收时机，由下次启动对账重试。 */
  async function collectGarbage(): Promise<void> {
    try {
      await collectAttachmentGarbage({ driver, files: attachmentFiles });
    } catch {
      // 提交后的 GC 不改变已完成的绑定/解绑/清空结果。
    }
  }

  async function sendJson(request: Parameters<SyncTransport['send']>[0]): Promise<{ status: number; json: unknown }> {
    const response = await transport.send(request);
    return { status: response.status, json: response.json };
  }

  function errorCodeOf(json: unknown): string | null {
    return wireErrorCode(json);
  }

  function errorReasonOf(json: unknown): string | null {
    return wireErrorReason(json);
  }

  /**
   * 退出/断开前尽力通知服务端撤销本机设备凭证并注销已存会话。
   * 离线、超时或服务端已撤销都不阻塞本地清理；设备注销用设备凭证自身鉴权，不依赖易过期的普通会话。
   */
  async function releaseServerCredentialsBestEffort(scope: SyncCredentialScope): Promise<void> {
    const credential = await credentials.read(scope).catch(() => null);
    const session = await credentials.readSession(scope).catch(() => null);
    await releaseCredentialRecordsBestEffort(credential, session);
  }

  async function releaseCredentialRecordsBestEffort(
    credential: SyncDeviceCredentialRecord | null,
    session: SyncSessionRecord | null,
  ): Promise<void> {
    const requests: Array<Promise<unknown>> = [];
    if (credential && credential.state === 'active') {
      requests.push(
        sendJson({
          method: 'POST',
          path: SYNC_ENDPOINTS.authDeviceLogout,
          auth: 'device',
          headers: { Authorization: `Bearer ${credential.token}` },
          json: {},
          timeoutMs: 5_000,
        }).catch(() => undefined),
      );
    }
    if (session) {
      requests.push(
        sendJson({
          method: 'POST',
          path: SYNC_ENDPOINTS.authLogout,
          auth: 'session',
          headers: { Authorization: `Bearer ${session.sessionToken}` },
          json: {},
          timeoutMs: 5_000,
        }).catch(() => undefined),
      );
    }
    await Promise.all(requests);
  }

  /** 标记本机设备凭证已撤销；已绑定时暂停同步并要求同账号重新登录。 */
  async function markCredentialRevokedLocally(credentialScope: SyncCredentialScope, now: string): Promise<void> {
    await credentials.markRevoked({ scope: credentialScope, revokedAt: now });
    const binding = await readBindingRow();
    if (binding && binding['state'] === 'bound') {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'needs_relogin',
          reasonCode: 'DEVICE_REVOKED',
          attemptCount: 0,
          retryAfterAt: null,
          lastErrorCode: 'DEVICE_REVOKED',
          lastErrorAt: now,
        },
        now,
      );
    }
    emit({ type: 'connection', connection: await buildConnection() });
    emit({ type: 'status', status: await buildStatus() });
  }

  /**
   * 使用账号会话调用设备管理接口；会话缺失或已过期时用设备凭证自动续期并重试一次。
   * 续期返回 DEVICE_REVOKED 时同步标记本机凭证失效并暂停同步。
   */
  async function sendWithSession(request: {
    method: 'GET' | 'DELETE';
    path: string;
  }): Promise<{ status: number; json: unknown }> {
    const credentialScope = await resolveScope();
    const credential = credentialScope ? await credentials.read(credentialScope) : null;
    if (!credentialScope || !credential || credential.state !== 'active') {
      throw new SyncPortError('NOT_SIGNED_IN', '尚未登录或设备凭证已失效', {
        ...(credential?.state === 'revoked' ? { code: 'DEVICE_REVOKED' } : {}),
      });
    }
    const session = await credentials.readSession(credentialScope);
    if (session) {
      const first = await sendJson({
        method: request.method,
        path: request.path,
        auth: 'session',
        headers: { Authorization: `Bearer ${session.sessionToken}` },
      });
      if (first.status !== 401) return first;
    }
    const exchanged = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.authDeviceSession,
      auth: 'device',
      headers: { Authorization: `Bearer ${credential.token}` },
      json: {},
    });
    if (exchanged.status >= 400 || !isRecord(exchanged.json)) {
      const code = errorCodeOf(exchanged.json);
      if (exchanged.status === 403 && code === 'DEVICE_REVOKED') {
        await markCredentialRevokedLocally(credentialScope, clock.nowIso());
      }
      throw new SyncPortError('INVALID_STATE', '登录态续期失败，请重新登录', {
        status: exchanged.status,
        code,
        reason: errorReasonOf(exchanged.json),
      });
    }
    const token = asString(exchanged.json['token']);
    if (!token) throw new SyncPortError('INVALID_STATE', '登录态续期响应缺少 token', {});
    await withCredentialWrite(async () => {
      if (workspaceReset && (await credentials.read(credentialScope))?.token !== credential.token) {
        throw new SyncPortError('NOT_SIGNED_IN', '登录状态已变化，请重新登录');
      }
      await credentials.writeSession({
        scope: credentialScope,
        sessionToken: token,
        accountId: credentialScope.accountId,
        issuedAt: clock.nowIso(),
      });
    });
    return sendJson({
      method: request.method,
      path: request.path,
      auth: 'session',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  function generateReplicaId(): string {
    let suffix = '';
    for (let index = 0; index < 4; index += 1) {
      const sample = Math.min(1, Math.max(0, random()));
      suffix += Math.floor(sample * 0x1_0000_0000).toString(36).padStart(7, '0');
    }
    return `replica-${instanceId}-${suffix}`;
  }

  function isExpired(expiresAt: string | null, nowIso: string): boolean {
    if (!expiresAt) return false;
    const expiry = Date.parse(expiresAt);
    const now = Date.parse(nowIso);
    if (!Number.isFinite(expiry) || !Number.isFinite(now)) return false;
    return expiry < now;
  }

  async function negotiateInternal(): Promise<void> {
    if (!serverUrl) throw new SyncPortError('NOT_CONNECTED', '尚未配置服务端地址');
    const { status, json } = await sendJson({
      method: 'GET',
      path: SYNC_ENDPOINTS.protocol,
      auth: 'none',
      query: {
        protocol_version: String(SYNC_PROTOCOL_VERSION),
        merge_rules_version: String(SYNC_MERGE_RULES_VERSION),
        client_version: deps.clientVersion,
      },
      timeoutMs: 15_000,
    });
    if (status >= 400 || !isRecord(json)) {
      const code = errorCodeOf(json) ?? 'PROTOCOL_INCOMPATIBLE';
      const issue = versionIssueFromError(json, code);
      negotiationIssue = issue;
      throw new SyncPortError('PROTOCOL_INCOMPATIBLE', '同步协议协商失败', {
        status,
        reason: errorReasonOf(json),
        ...issue,
        code: errorCodeOf(json) ?? code,
      });
    }
    const nextProtocol = asNumber(json['protocolVersion']);
    const nextMergeRules = asNumber(json['mergeRulesVersion']);
    const nextMinClient = asString(json['minClientVersion']);
    const nextServerVersion = asString(json['serverVersion']);
    const nextRecommended = asString(json['recommendedClientVersion']);
    if (nextProtocol !== SYNC_PROTOCOL_VERSION) {
      const code = 'UNSUPPORTED_PROTOCOL_VERSION';
      negotiationIssue = {
        code,
        clientVersion: deps.clientVersion,
        minClientVersion: nextMinClient,
        recommendedClientVersion: nextRecommended,
        serverVersion: nextServerVersion,
        protocolVersion: nextProtocol,
        mergeRulesVersion: nextMergeRules,
      };
      throw new SyncPortError('PROTOCOL_INCOMPATIBLE', '客户端与服务器同步协议版本不兼容', {
        protocolVersion: nextProtocol,
        expectedProtocolVersion: SYNC_PROTOCOL_VERSION,
        ...negotiationIssue,
        code,
      });
    }
    if (nextMergeRules !== SYNC_MERGE_RULES_VERSION) {
      const code = 'UNSUPPORTED_MERGE_RULES_VERSION';
      negotiationIssue = {
        code,
        clientVersion: deps.clientVersion,
        minClientVersion: nextMinClient,
        recommendedClientVersion: nextRecommended,
        serverVersion: nextServerVersion,
        protocolVersion: nextProtocol,
        mergeRulesVersion: nextMergeRules,
      };
      throw new SyncPortError('PROTOCOL_INCOMPATIBLE', '客户端与服务器合并规则版本不兼容', {
        mergeRulesVersion: nextMergeRules,
        expectedMergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        ...negotiationIssue,
        code,
      });
    }
    const comparison = nextMinClient === null ? null : compareClientVersions(deps.clientVersion, nextMinClient);
    if (nextMinClient === null || comparison === null || comparison < 0) {
      const code = 'CLIENT_VERSION_TOO_OLD';
      negotiationIssue = {
        code,
        clientVersion: deps.clientVersion,
        minClientVersion: nextMinClient,
        recommendedClientVersion: nextRecommended,
        serverVersion: nextServerVersion,
        protocolVersion: nextProtocol,
        mergeRulesVersion: nextMergeRules,
      };
      throw new SyncPortError('PROTOCOL_INCOMPATIBLE', '当前客户端版本低于同步最低版本要求', {
        clientVersion: deps.clientVersion,
        minClientVersion: nextMinClient,
        ...negotiationIssue,
        code,
      });
    }
    protocolVersion = nextProtocol;
    mergeRulesVersion = nextMergeRules;
    minClientVersion = nextMinClient;
    serverVersion = nextServerVersion;
    recommendedClientVersion = nextRecommended;
    negotiationIssue = null;
  }

  async function buildConnection(phaseOverride?: SyncConnectionView['phase']): Promise<SyncConnectionView> {
    const credentialScope = await resolveScope();
    const credential = credentialScope ? await credentials.read(credentialScope) : null;
    const runtime = await coordinator.readRuntime().catch(() => null);
    const signedIn = Boolean(credential && credential.state === 'active');
    const clientCompatible =
      protocolVersion === SYNC_PROTOCOL_VERSION &&
      mergeRulesVersion === SYNC_MERGE_RULES_VERSION &&
      minClientVersion !== null &&
      (() => {
        const comparison = compareClientVersions(deps.clientVersion, minClientVersion);
        return comparison !== null && comparison >= 0;
      })();
    let failure: SyncConnectionView['failure'] = null;
    const versionContext = negotiationIssue
      ? negotiationIssue
      : {
          clientVersion: deps.clientVersion,
          minClientVersion,
          recommendedClientVersion,
          serverVersion,
          protocolVersion,
          mergeRulesVersion,
        };
    if (credential && credential.state === 'revoked') {
      const copy = resolveSyncFailureCopy({ code: 'DEVICE_REVOKED' });
      failure = { code: copy.code, message: copy.message, retry: copy.retry };
    } else if (
      runtime &&
      (runtime.state === 'needs_relogin' || runtime.state === 'blocked') &&
      typeof runtime.lastErrorCode === 'string'
    ) {
      const copy = resolveSyncFailureCopy({ code: runtime.lastErrorCode });
      const isVersionIssue =
        runtime.lastErrorCode === 'CLIENT_VERSION_TOO_OLD' ||
        runtime.lastErrorCode === 'UNSUPPORTED_PROTOCOL_VERSION' ||
        runtime.lastErrorCode === 'UNSUPPORTED_MERGE_RULES_VERSION' ||
        runtime.lastErrorCode === 'PROTOCOL_INCOMPATIBLE';
      failure = {
        code: copy.code,
        message: copy.message,
        retry: copy.retry,
        ...(isVersionIssue ? versionIssueView(versionContext) : {}),
      };
    } else if (!clientCompatible && negotiationIssue) {
      const copy = resolveSyncFailureCopy({ code: negotiationIssue.code });
      failure = {
        code: copy.code,
        message: copy.message,
        retry: copy.retry,
        ...versionIssueView(negotiationIssue),
      };
    }
    const requiresRelogin =
      (credential?.state === 'revoked') || runtime?.state === 'needs_relogin';
    let phase: SyncConnectionView['phase'];
    if (phaseOverride) phase = phaseOverride;
    else if (!serverUrl) phase = 'disconnected';
    else if (credential?.state === 'revoked' || runtime?.state === 'needs_relogin' || runtime?.state === 'blocked') {
      phase = 'connected_paused';
    } else if (signedIn) phase = 'connected_signed_in';
    else phase = 'connected_signed_out';
    const accountView =
      account ??
      (signedIn && credentialScope
        ? { accountId: credentialScope.accountId, displayName: '', email: '' }
        : null);
    return {
      phase,
      serverUrl,
      instanceId,
      protocolVersion,
      mergeRulesVersion,
      minClientVersion,
      recommendedClientVersion,
      serverVersion,
      clientVersion: deps.clientVersion,
      clientCompatible,
      account: accountView,
      deviceCredential: credential
        ? { deviceId: credential.deviceId, label: credential.label, issuedAt: credential.issuedAt, state: credential.state }
        : null,
      requiresRelogin,
      failure,
    };
  }

  async function doSignIn(email: string, password: string, deviceLabel: string | undefined): Promise<SyncConnectionView> {
    if (!serverUrl) throw new SyncPortError('NOT_CONNECTED', '尚未配置服务端地址');
    if (protocolVersion === null) await negotiateInternal();
    const login = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.authLogin,
      auth: 'none',
      json: { email, password },
    });
    if (login.status >= 400 || !isRecord(login.json)) {
      throw new SyncPortError('NOT_SIGNED_IN', '登录失败', {
        status: login.status,
        code: errorCodeOf(login.json),
        reason: errorReasonOf(login.json),
      });
    }
    const sessionToken = asString(login.json['token']);
    const user = login.json['user'];
    const nextAccountId = isRecord(user) ? asString(user['id']) : null;
    if (!sessionToken || !nextAccountId || !isRecord(user)) {
      throw new SyncPortError('NOT_SIGNED_IN', '登录响应缺少 token 或用户信息', {});
    }

    const bindingRow = await readBindingRow();
    const boundAccount =
      bindingRow && bindingRow['state'] === 'bound' && typeof bindingRow['account_id'] === 'string'
        ? (bindingRow['account_id'] as string)
        : null;
    if (boundAccount && boundAccount !== nextAccountId) {
      throw new SyncPortError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，请先解绑后再登录新账号', {
        boundAccountId: boundAccount,
        nextAccountId,
      });
    }

    const label = deviceLabel ?? '本机';
    const device = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.deviceCredentials,
      auth: 'session',
      headers: { Authorization: `Bearer ${sessionToken}` },
      json: { label },
    });
    if (device.status >= 400 || !isRecord(device.json)) {
      throw new SyncPortError('NOT_SIGNED_IN', '换取设备凭证失败', {
        status: device.status,
        code: errorCodeOf(device.json),
        reason: errorReasonOf(device.json),
      });
    }
    const credential = isRecord(device.json) ? device.json['credential'] : null;
    const token = asString(isRecord(device.json) ? device.json['token'] : null);
    const deviceId = isRecord(credential) ? asString(credential['id']) : null;
    if (!token || !deviceId) throw new SyncPortError('NOT_SIGNED_IN', '设备凭证响应缺少 id 或 token', {});

    const scopeValue: SyncCredentialScope = credentialScopeFor(nextAccountId);
    await releaseServerCredentialsBestEffort(scopeValue);
    accountId = nextAccountId;
    account = {
      accountId: nextAccountId,
      displayName: asString(user['displayName']) ?? asString(user['display_name']) ?? '',
      email: asString(user['email']) ?? email,
    };
    await credentials.write({
      scope: scopeValue,
      deviceId,
      token,
      label: asString(isRecord(credential) ? credential['label'] : null) ?? label,
      issuedAt: clock.nowIso(),
      state: 'active',
    });
    await credentials.writeSession({
      scope: scopeValue,
      sessionToken,
      accountId: nextAccountId,
      issuedAt: clock.nowIso(),
    });

    const runtime = await coordinator.readRuntime();
    if (runtime.state === 'needs_relogin') {
      await updateSyncRuntimeState(
        driver,
        {
          state: 'idle',
          reasonCode: null,
          attemptCount: 0,
          retryAfterAt: null,
          lastErrorCode: null,
        },
        clock.nowIso(),
      );
    }

    const view = await buildConnection('connected_signed_in');
    emit({ type: 'connection', connection: view });
    emit({ type: 'status', status: await buildStatus() });
    return view;
  }

  async function readModel() {
    const own = await boundCommands.read();
    const shared = await readSharedSyncSummary(driver, clock.nowIso());
    if (
      shared.plans.length === 0 &&
      shared.conflicts.length === 0 &&
      shared.pendingCount === 0 &&
      shared.quarantinedCount === 0
    ) {
      return own;
    }
    const conflictsById = new Map(own.conflicts.map((conflict) => [conflict.conflictId, conflict]));
    for (const conflict of shared.conflicts) conflictsById.set(conflict.conflictId, conflict);
    const conflicts = [...conflictsById.values()];
    const plansById = new Map(own.plans.map((plan) => [plan.planId, plan]));
    for (const plan of shared.plans) plansById.set(plan.planId, plan);
    const plans = [...plansById.values()].sort((a, b) => a.planId.localeCompare(b.planId));
    const pendingCount = own.pendingCount + shared.pendingCount;
    const quarantinedCount = own.quarantinedCount + shared.quarantinedCount;
    const readOnly = own.readOnly;
    const status = readOnly
      ? 'read_only'
      : conflicts.length > 0
        ? 'conflict'
        : pendingCount > 0
          ? 'pending'
          : quarantinedCount > 0
            ? 'quarantined'
            : own.status === 'unbound'
              ? 'idle'
              : own.status;
    return {
      ...own,
      status,
      pendingCount,
      quarantinedCount,
      conflicts,
      plans,
    };
  }

  async function buildStatus(): Promise<SyncStatusView> {
    const model = await readModel();
    const runtime = await coordinator.readRuntime();
    const maintenanceState = await maintenance.getState();
    const credentialScope = await resolveScope();
    const credential = credentialScope ? await credentials.read(credentialScope) : null;
    const pendingCount = model.pendingCount;
    const quarantinedCount = model.quarantinedCount;
    const openConflictCount = model.conflicts.length;
    const readOnly = model.readOnly || model.binding.readOnly || maintenanceState.active;
    const sharedPlanIds = (await listSharedCopies(driver)).map((copy) => copy.plan_id).sort();
    const hasShared = sharedPlanIds.length > 0;
    let failure: SyncStatusView['failure'] = null;
    if (
      runtime.state !== 'idle' &&
      runtime.state !== 'unbound' &&
      typeof runtime.lastErrorCode === 'string'
    ) {
      const copy = resolveSyncFailureCopy({ code: runtime.lastErrorCode });
      failure = {
        code: copy.code,
        message: copy.message,
        ...versionIssueView(
          negotiationIssue ?? {
            clientVersion: deps.clientVersion,
            minClientVersion,
            recommendedClientVersion,
            serverVersion,
            protocolVersion,
            mergeRulesVersion,
          },
        ),
      };
    } else if (credential && credential.state === 'revoked') {
      const copy = describeSyncError('DEVICE_REVOKED');
      failure = { code: copy.code, message: copy.message };
    }
    return {
      binding: model.binding.state,
      libraryId: model.binding.libraryId,
      epoch: model.binding.epoch,
      cursorLibrarySeq: model.cursor.librarySeq,
      runtime: {
        state: runtime.state,
        reasonCode: runtime.reasonCode,
        attemptCount: runtime.attemptCount,
        retryAfterAt: runtime.retryAfterAt,
        lastSuccessAt: runtime.lastSuccessAt,
        lastErrorCode: runtime.lastErrorCode,
      },
      pendingCount,
      quarantinedCount,
      openConflictCount,
      maintenance: { active: maintenanceState.active, reason: maintenanceState.reason },
      readOnly,
      canSync:
        (model.binding.state === 'bound' || hasShared) &&
        !readOnly &&
        runtime.state !== 'blocked' &&
        runtime.state !== 'needs_relogin' &&
        credential?.state === 'active',
      failure,
      ...(sharedPlanIds.length > 0 ? { sharedPlanIds } : {}),
    };
  }

  async function countPendingOutbox(): Promise<number> {
    const rows = await driver.query<Row>("SELECT COUNT(*) AS total FROM sync_outbox WHERE state = 'pending'");
    return Number(rows[0]?.['total'] ?? 0);
  }

  async function beginBindInternal(): Promise<SyncBindPreviewView> {
    if (!serverUrl) throw new SyncPortError('NOT_CONNECTED', '尚未配置服务端地址');
    if (protocolVersion === null) await negotiateInternal();
    const local: LocalRegisterExportResult = await exportLocalRegisters(driver);
    const begin = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.bindBegin,
      auth: 'device',
      json: { manifest_hash: local.manifestHash, plan_ids: local.planIds },
    });
    if (begin.status >= 400 || !isRecord(begin.json)) {
      throw new SyncPortError('INVALID_STATE', '绑定会话创建失败', {
        status: begin.status,
        code: errorCodeOf(begin.json),
        reason: errorReasonOf(begin.json),
      });
    }
    const beginRow = begin.json as Row;
    const bindingSessionId = asString(beginRow['binding_session_id']);
    const previewToken = asString(beginRow['preview_token']);
    if (!bindingSessionId || !previewToken) {
      throw new SyncPortError('INVALID_STATE', '绑定会话响应缺少 binding_session_id 或 preview_token', {});
    }
    const beginProtocol = asNumber(beginRow['protocol_version']);
    const beginMerge = asNumber(beginRow['merge_rules_version']);
    if (
      (beginProtocol !== null && beginProtocol !== SYNC_PROTOCOL_VERSION) ||
      (beginMerge !== null && beginMerge !== SYNC_MERGE_RULES_VERSION)
    ) {
      throw new SyncPortError('PROTOCOL_INCOMPATIBLE', '绑定会话协议版本与客户端不兼容', {
        protocolVersion: beginProtocol,
        mergeRulesVersion: beginMerge,
      });
    }
    const beginQuota = isRecord(beginRow['quota']) ? (beginRow['quota'] as Row) : {};
    const beginExpiresAt = asString(beginRow['expires_at']);
    const beginLibraryId = asString(beginRow['library_id']);
    const beginEpoch = asNumber(beginRow['epoch']);
    const beginLibrarySeq = asNumber(beginRow['library_seq']);

    const preview = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.bindPreview,
      auth: 'device',
      json: {
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: local.manifestHash,
        local_plans: local.localPlans,
      },
    });
    if (preview.status >= 400 || !isRecord(preview.json)) {
      await sendJson({
        method: 'POST',
        path: SYNC_ENDPOINTS.bindCancel,
        auth: 'device',
        json: { binding_session_id: bindingSessionId, preview_token: previewToken },
      }).catch(() => undefined);
      throw new SyncPortError('INVALID_STATE', '绑定预览失败', {
        status: preview.status,
        code: errorCodeOf(preview.json),
        reason: errorReasonOf(preview.json),
      });
    }
    const pj = preview.json as Row;
    const previewHash = asString(pj['preview_hash']);
    if (!previewHash) throw new SyncPortError('INVALID_STATE', '绑定预览响应缺少 preview_hash', {});
    const statsRaw = isRecord(pj['stats']) ? (pj['stats'] as Row) : {};
    const quota = isRecord(pj['quota']) ? (pj['quota'] as Row) : beginQuota;
    const maxStorageBytes = asNumber(quota['max_storage_bytes']) ?? 0;
    const maxBlobs = asNumber(quota['max_blobs']) ?? 0;

    const readyRows = await driver.query<Row>("SELECT sha256 FROM sync_blob_cache WHERE state = 'ready'");
    const ready = new Set(readyRows.map((row) => normalizeSha(String(row['sha256']))));
    const stagedBlobs = local.blobRefs.filter((blob) => !ready.has(normalizeSha(blob.sha256)));
    const estimatedUploadBytes = stagedBlobs.reduce((sum, blob) => sum + blob.byteSize, 0);

    const expiresAt = asString(pj['expires_at']) ?? beginExpiresAt;
    sessions.set(bindingSessionId, {
      bindingSessionId,
      previewToken,
      previewHash,
      manifestHash: local.manifestHash,
      localPlans: local.localPlans,
      planIds: local.planIds,
      stagedBlobs,
      expiresAt,
      libraryId: asString(pj['library_id']) ?? beginLibraryId,
      epoch: asNumber(pj['epoch']) ?? beginEpoch,
      librarySeq: asNumber(pj['library_seq']) ?? beginLibrarySeq,
    });

    return {
      bindingSessionId,
      previewToken,
      previewHash,
      manifestHash: local.manifestHash,
      localPlanCount: local.planIds.length,
      stats: {
        localPlans: asNumber(statsRaw['localPlans']) ?? local.planIds.length,
        remoteOnlyPlans: asNumber(statsRaw['remoteOnlyPlans']) ?? 0,
        localOnlyPlans: asNumber(statsRaw['localOnlyPlans']) ?? local.planIds.length,
        sameIdPlans: asNumber(statsRaw['sameIdPlans']) ?? 0,
        baselineOps: asNumber(statsRaw['baselineOps']) ?? 0,
        equalRegisters: asNumber(statsRaw['equalRegisters']) ?? 0,
        localOnlyRegisters: asNumber(statsRaw['localOnlyRegisters']) ?? 0,
        concurrentRegisters: asNumber(statsRaw['concurrentRegisters']) ?? 0,
      },
      conflictsIntroduced: asNumber(pj['conflicts_introduced']) ?? 0,
      quota: { maxStorageBytes, maxBlobs },
      estimatedUploadBytes,
      stagedBlobCount: stagedBlobs.length,
      expiresAt: expiresAt ?? clock.nowIso(),
      confirmation: confirmationView({ estimatedBytes: estimatedUploadBytes, quotaBytes: maxStorageBytes }),
    };
  }

  async function confirmBindInternal(
    input: { bindingSessionId: string; previewHash: string },
  ): Promise<{ view: SyncBindResultView; changedPlanIds: string[] }> {
    const session = sessions.get(input.bindingSessionId);
    if (!session) throw new SyncPortError('BIND_SESSION_NOT_FOUND', '绑定会话不存在或已过期');
    if (input.previewHash !== session.previewHash) {
      throw new SyncPortError('PREVIEW_STALE', '预览哈希不匹配，请重新预览');
    }
    if (isExpired(session.expiresAt, clock.nowIso())) {
      sessions.delete(session.bindingSessionId);
      throw new SyncPortError('PREVIEW_STALE', '绑定预览已过期，请重新预览');
    }
    // 预览到确认之间本地寄存器可能被继续修改：确认前重新导出并比对清单哈希，
    // 避免服务端按旧预览生成快照，确认后被 snapshotBootstrapInTx 静默覆盖。
    const fresh = await exportLocalRegisters(driver);
    if (fresh.manifestHash !== session.manifestHash) {
      sessions.delete(session.bindingSessionId);
      throw new SyncPortError('PREVIEW_STALE', '本地数据在预览后发生变化，请重新预览绑定', {
        expectedManifestHash: session.manifestHash,
        actualManifestHash: fresh.manifestHash,
      });
    }
    const scopeAccount = accountId ?? (await boundAccountId());
    if (scopeAccount && bindingRegistry) {
      const conflict = await bindingRegistry.findConflict({
        spaceId,
        instanceId,
        accountId: scopeAccount,
      });
      if (conflict) {
        throw new SyncPortError(
          'ACCOUNT_BOUND_IN_OTHER_SPACE',
          '同一账号在此设备上已有其他处于绑定态的本地空间，请先解绑那个空间',
          { spaceId: conflict.spaceId, accountId: scopeAccount },
        );
      }
    }

    // 先暂存 blob（读取真实字节并校验 size/sha256），再 confirm。
    for (const blob of session.stagedBlobs) {
      const bytes = await attachmentFiles.get(blob.attachmentId);
      if (!bytes) {
        throw new SyncPortError('BLOB_BYTES_MISSING', `附件 ${blob.attachmentId} 的字节缺失，无法暂存`, {
          planId: blob.planId,
          attachmentId: blob.attachmentId,
          sha256: blob.sha256,
        });
      }
      const normalizedSha = normalizeSha(blob.sha256);
      const digest = sha256Bytes(bytes);
      if (bytes.byteLength !== blob.byteSize || digest !== normalizedSha) {
        throw new SyncPortError('BLOB_INTEGRITY_MISMATCH', `附件 ${blob.attachmentId} 的字节与元数据不一致`, {
          planId: blob.planId,
          attachmentId: blob.attachmentId,
          sha256: blob.sha256,
          expectedBytes: blob.byteSize,
          actualBytes: bytes.byteLength,
          actualSha256: digest,
        });
      }
      const staged = await transport.send({
        method: 'POST',
        path: SYNC_ENDPOINTS.bindBlobs(session.bindingSessionId),
        auth: 'device',
        headers: {
          'x-preview-token': session.previewToken,
          'x-blob-sha256': normalizedSha,
          'x-blob-mime': blob.mimeType,
        },
        body: { bytes, contentType: blob.mimeType, sha256: normalizedSha, byteSize: bytes.byteLength },
      });
      if (staged.status >= 400) {
        const code = errorCodeOf(staged.json);
        if (code === 'PREVIEW_STALE') {
          sessions.delete(session.bindingSessionId);
          throw new SyncPortError('PREVIEW_STALE', '暂存 blob 时预览已过期，请重新预览');
        }
        throw new SyncPortError('INVALID_STATE', '暂存 blob 失败', {
          status: staged.status,
          code,
          reason: errorReasonOf(staged.json),
        });
      }
    }

    const confirm = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.bindConfirm,
      auth: 'device',
      json: {
        binding_session_id: session.bindingSessionId,
        preview_token: session.previewToken,
        manifest_hash: session.manifestHash,
        preview_hash: session.previewHash,
      },
    });
    if (confirm.status >= 400 || !isRecord(confirm.json)) {
      if (confirm.status === 409 && errorCodeOf(confirm.json) === 'PREVIEW_STALE') {
        sessions.delete(session.bindingSessionId);
        throw new SyncPortError('PREVIEW_STALE', '绑定预览已过期，请重新预览后再确认');
      }
      throw new SyncPortError('INVALID_STATE', '绑定确认失败', {
        status: confirm.status,
        code: errorCodeOf(confirm.json),
        reason: errorReasonOf(confirm.json),
      });
    }
    const cj = confirm.json as Row;
    const libraryId = asString(cj['library_id']);
    const epoch = asNumber(cj['epoch']) ?? session.epoch ?? 0;
    const librarySeq = asNumber(cj['library_seq']) ?? session.librarySeq ?? 0;
    const boundPlanIds = Array.isArray(cj['bound_plan_ids'])
      ? (cj['bound_plan_ids'] as unknown[]).filter((id): id is string => typeof id === 'string')
      : session.planIds;
    if (!libraryId) throw new SyncPortError('INVALID_STATE', '绑定确认响应缺少 library_id', {});
    if (session.libraryId !== null && session.libraryId !== libraryId) {
      sessions.delete(session.bindingSessionId);
      throw new SyncPortError('PREVIEW_STALE', '绑定期间账号计划库已变化，请重新预览');
    }
    const confirmConflictCount = Array.isArray(cj['conflicts']) ? (cj['conflicts'] as unknown[]).length : 0;

    // 服务端合并已生效：取最新快照作为本地权威起点（保留未覆盖的发件箱）。
    const snapshotResp = await sendJson({
      method: 'GET',
      path: SYNC_ENDPOINTS.snapshot,
      auth: 'device',
      timeoutMs: SYNC_DEFAULTS.snapshotTimeoutMs,
    });
    if (snapshotResp.status >= 400 || !isRecord(snapshotResp.json)) {
      throw new SyncPortError('INVALID_STATE', '绑定后获取账号计划库快照失败', {
        status: snapshotResp.status,
        code: errorCodeOf(snapshotResp.json),
        reason: errorReasonOf(snapshotResp.json),
      });
    }
    const wrapper = snapshotResp.json as unknown as SyncSnapshotWrapper;
    if (wrapper.library_id !== libraryId) {
      throw new SyncPortError('INVALID_STATE', '绑定后快照所属账号计划库与确认结果不一致', {
        libraryId,
        snapshotLibraryId: wrapper.library_id,
      });
    }

    // 先做本地绑定前置校验，避免 claim 成功后才发现本地库/账号冲突。
    const preBinding = await readBindingRow();
    const preExistingBound = Boolean(preBinding && preBinding['state'] === 'bound');
    const preExistingLibrary =
      typeof preBinding?.['library_id'] === 'string' ? (preBinding['library_id'] as string) : null;
    const preExistingAccount =
      typeof preBinding?.['account_id'] === 'string' ? (preBinding['account_id'] as string) : null;
    if (preExistingBound && preExistingLibrary && preExistingLibrary !== libraryId) {
      throw new SyncPortError('INVALID_STATE', '当前本地空间已绑定其他账号计划库，不能直接切换', {
        boundLibraryId: preExistingLibrary,
        nextLibraryId: libraryId,
      });
    }
    if (preExistingBound && preExistingAccount && scopeAccount && preExistingAccount !== scopeAccount) {
      throw new SyncPortError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，不能直接用该凭证绑定', {
        boundAccountId: preExistingAccount,
        nextAccountId: scopeAccount,
      });
    }

    // 设备级绑定占位必须在本地绑定事务提交之前成功；claim 冲突不留下本地已绑定状态。
    let claimed = false;
    if (scopeAccount && bindingRegistry) {
      try {
        await bindingRegistry.claim({
          spaceId,
          instanceId,
          accountId: scopeAccount,
          libraryId,
        });
        claimed = true;
      } catch (error) {
        sessions.delete(session.bindingSessionId);
        const code =
          error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
        if (code === 'ACCOUNT_BOUND_IN_OTHER_SPACE' || code === 'SPACE_BOUND_OTHER_ACCOUNT') {
          throw new SyncPortError('ACCOUNT_BOUND_IN_OTHER_SPACE', error instanceof Error ? error.message : '账号已绑定其他本地空间', {
            code,
          });
        }
        throw error;
      }
    }

    const now = clock.nowIso();
    let changedPlanIds: string[] = [];
    try {
      await driver.transaction(async (tx) => {
        const rows = await tx.query<Row>('SELECT * FROM sync_binding WHERE id = 1');
        const existing = rows[0];
        const existingBound = Boolean(existing && existing['state'] === 'bound');
        const existingLibrary = typeof existing?.['library_id'] === 'string' ? (existing['library_id'] as string) : null;
        const existingAccount = typeof existing?.['account_id'] === 'string' ? (existing['account_id'] as string) : null;
        const existingReplica = typeof existing?.['replica_id'] === 'string' ? (existing['replica_id'] as string) : null;
        if (existingBound && existingLibrary && existingLibrary !== libraryId) {
          throw new SyncPortError('INVALID_STATE', '当前本地空间已绑定其他账号计划库，不能直接切换', {
            boundLibraryId: existingLibrary,
            nextLibraryId: libraryId,
          });
        }
        if (existingBound && existingAccount && scopeAccount && existingAccount !== scopeAccount) {
          throw new SyncPortError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，不能直接用该凭证绑定', {
            boundAccountId: existingAccount,
            nextAccountId: scopeAccount,
          });
        }
        const generation = Number(existing?.['binding_generation'] ?? 0) + 1;
        const replicaId =
          existingBound && existingLibrary === libraryId && existingReplica
            ? existingReplica
            : generateReplicaId();

        if (!existingBound) {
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
          ]) {
            await tx.execute(`DELETE FROM ${table}`);
          }
        }

        const boundAt = typeof existing?.['bound_at'] === 'string' ? (existing['bound_at'] as string) : now;
        const bindingAccount = scopeAccount ?? existingAccount ?? null;
        await tx.execute(
          `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
             replica_id, bound_at, updated_at, read_only)
           VALUES (1, 'bound', ?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(id) DO UPDATE SET state = 'bound', library_id = excluded.library_id,
             account_id = excluded.account_id, instance_id = excluded.instance_id, epoch = excluded.epoch,
             binding_generation = excluded.binding_generation, replica_id = excluded.replica_id,
             bound_at = excluded.bound_at, updated_at = excluded.updated_at, read_only = 0`,
          [libraryId, bindingAccount, instanceId, epoch, generation, replicaId, boundAt, now],
        );
        const bootstrapped = await snapshotBootstrapInTx(tx, {
          wrapper,
          passGeneration: generation,
          now,
        });
        changedPlanIds = bootstrapped.changedPlanIds;
        await updateSyncRuntimeStateInTx(
          tx,
          {
            state: 'idle',
            reasonCode: null,
            attemptCount: 0,
            retryAfterAt: null,
            lastAttemptAt: now,
            lastSuccessAt: now,
            lastErrorCode: null,
            lastErrorAt: null,
          },
          now,
        );
      });
    } catch (error) {
      // 本地事务失败时回滚本次新占用的设备级绑定；原本已绑定的空间保留原占位。
      if (claimed && !preExistingBound && bindingRegistry) {
        await bindingRegistry.release(spaceId).catch(() => undefined);
      }
      if (error instanceof SyncCoordinatorError) {
        throw new SyncPortError('INVALID_STATE', `绑定后快照引导失败：${error.message}`, { code: error.code });
      }
      throw error;
    }
    sessions.delete(session.bindingSessionId);
    await collectGarbage();

    emit({ type: 'binding', state: 'bound', libraryId });
    if (changedPlanIds.length > 0) {
      emit({ type: 'data-changed', planIds: changedPlanIds, reason: 'bootstrap' });
    }
    const status = await buildStatus();
    emit({ type: 'status', status });
    emit({ type: 'conflict', openCount: confirmConflictCount });

    return {
      view: {
        libraryId,
        epoch: wrapper.epoch ?? epoch,
        librarySeq: wrapper.library_seq ?? librarySeq,
        boundPlanIds,
        baselineOps: asNumber(cj['baseline_ops']) ?? 0,
        openConflictCount: confirmConflictCount,
        idempotent: cj['idempotent'] === true,
      },
      changedPlanIds,
    };
  }

  async function cancelBindInternal(input: { bindingSessionId: string }): Promise<void> {
    const session = sessions.get(input.bindingSessionId);
    if (!session) {
      throw new SyncPortError('BIND_SESSION_NOT_FOUND', '绑定会话不存在或已过期');
    }
    if (isExpired(session.expiresAt, clock.nowIso())) {
      sessions.delete(session.bindingSessionId);
      throw new SyncPortError('PREVIEW_STALE', '绑定预览已过期，无需取消');
    }
    const cancel = await sendJson({
      method: 'POST',
      path: SYNC_ENDPOINTS.bindCancel,
      auth: 'device',
      json: { binding_session_id: session.bindingSessionId, preview_token: session.previewToken },
    });
    if (cancel.status >= 400) {
      if (cancel.status === 404) {
        sessions.delete(session.bindingSessionId);
        throw new SyncPortError('BIND_SESSION_NOT_FOUND', '绑定会话不存在或已过期');
      }
      throw new SyncPortError('INVALID_STATE', '取消绑定会话失败', {
        status: cancel.status,
        code: errorCodeOf(cancel.json),
        reason: errorReasonOf(cancel.json),
      });
    }
    sessions.delete(session.bindingSessionId);
  }

  async function attemptForkRepair(): Promise<{ degraded: boolean; reason: string | null; changedPlanIds: string[] }> {
    return maintenance.runExclusive('bind', async () => {
      await workspaceReset?.assertNoPending();
      let preview: SyncBindPreviewView;
      try {
        preview = await beginBindInternal();
      } catch (error) {
        if (error instanceof SyncPortError) {
          const status = typeof error.details['status'] === 'number' ? error.details['status'] : null;
          if (error.code === 'INVALID_STATE' && status !== null && status >= 400) {
            const code = typeof error.details['code'] === 'string' ? error.details['code'] : String(status);
            return { degraded: true, reason: `bind_rejected:${code}`, changedPlanIds: [] };
          }
        }
        throw error;
      }
      try {
        const result = await confirmBindInternal({
          bindingSessionId: preview.bindingSessionId,
          previewHash: preview.previewHash,
        });
        return { degraded: false, reason: null, changedPlanIds: result.changedPlanIds };
      } catch (error) {
        if (error instanceof SyncPortError) {
          return { degraded: true, reason: `fork_failed:${error.code}`, changedPlanIds: [] };
        }
        throw error;
      }
    });
  }

  async function markCredentialRevokedIfNeeded(code: SyncFailureCode | null | undefined): Promise<void> {
    if (code !== 'DEVICE_REVOKED') return;
    const scopeValue = await resolveScope();
    if (!scopeValue) return;
    await credentials.markRevoked({ scope: scopeValue, revokedAt: clock.nowIso() });
    emit({ type: 'connection', connection: await buildConnection() });
  }

  async function connectInternal(url: string): Promise<SyncConnectionView> {
    const previousServerUrl = serverUrl;
    const previousProtocol = protocolVersion;
    const previousMerge = mergeRulesVersion;
    const previousMin = minClientVersion;
    const previousServerVersion = serverVersion;
    const previousRecommended = recommendedClientVersion;
    serverUrl = url;
    negotiationIssue = null;
    try {
      await negotiateInternal();
    } catch (error) {
      if (previousServerUrl) {
        serverUrl = previousServerUrl;
        protocolVersion = previousProtocol;
        mergeRulesVersion = previousMerge;
        minClientVersion = previousMin;
        serverVersion = previousServerVersion;
        recommendedClientVersion = previousRecommended;
      }
      throw error;
    }
    const view = await buildConnection();
    emit({ type: 'connection', connection: view });
    return view;
  }

  async function adoptDeviceCredential(input: Parameters<SyncPort['adoptDeviceCredential']>[0]): Promise<SyncConnectionView> {
      if (!input.serverUrl.trim() || !input.token.trim() || !input.deviceId.trim() || !input.account.accountId) {
        throw new SyncPortError('NOT_SIGNED_IN', '登录移交信息不完整', {});
      }
      const boundAccount = await boundAccountId();
      if (boundAccount && boundAccount !== input.account.accountId) {
        throw new SyncPortError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，请先解绑后再登录新账号', {
          boundAccountId: boundAccount,
          nextAccountId: input.account.accountId,
        });
      }
      const targetUrl = input.serverUrl.replace(/\/+$/, '');
      if (serverUrl !== targetUrl) {
        await connectInternal(targetUrl);
      } else if (protocolVersion === null) {
        await negotiateInternal();
      }
      const scopeValue = credentialScopeFor(input.account.accountId);
      await releaseServerCredentialsBestEffort(scopeValue);
      accountId = input.account.accountId;
      account = { ...input.account };
      await credentials.write({
        scope: scopeValue,
        deviceId: input.deviceId,
        token: input.token,
        label: input.label?.trim() || 'Android 客户端（网页登录移交）',
        issuedAt: input.issuedAt ?? clock.nowIso(),
        state: 'active',
      });
      const runtime = await coordinator.readRuntime();
      if (runtime.state === 'needs_relogin') {
        await updateSyncRuntimeState(
          driver,
          {
            state: 'idle',
            reasonCode: null,
            attemptCount: 0,
            retryAfterAt: null,
            lastErrorCode: null,
          },
          clock.nowIso(),
        );
      }
      const view = await buildConnection('connected_signed_in');
      emit({ type: 'connection', connection: view });
      emit({ type: 'status', status: await buildStatus() });
      return view;
  }

  return {
    async connect(url: string): Promise<SyncConnectionView> {
      return connectInternal(url);
    },

    async negotiate(): Promise<SyncConnectionView> {
      await negotiateInternal();
      return buildConnection();
    },

    async signIn(input): Promise<SyncConnectionView> {
      return withCredentialWrite(() => doSignIn(input.email, input.password, input.deviceLabel));
    },

    async adoptDeviceCredential(input): Promise<SyncConnectionView> {
      return withCredentialWrite(() => adoptDeviceCredential(input));
    },

    async relogin(input): Promise<SyncConnectionView> {
      return withCredentialWrite(() => doSignIn(input.email, input.password, undefined));
    },

    async signOut(): Promise<SyncConnectionView> {
      const credentialScope = await resolveScope();
      if (credentialScope) {
        await releaseServerCredentialsBestEffort(credentialScope);
        await credentials.clearSyncCredentials(credentialScope);
      }
      sessions.clear();
      accountId = null;
      account = null;
      const view = await buildConnection('connected_signed_out');
      emit({ type: 'connection', connection: view });
      emit({ type: 'status', status: await buildStatus() });
      return view;
    },

    async disconnect(): Promise<SyncConnectionView> {
      const credentialScope = await resolveScope();
      if (credentialScope) {
        await releaseServerCredentialsBestEffort(credentialScope);
        await credentials.clearSyncCredentials(credentialScope);
      }
      sessions.clear();
      accountId = null;
      account = null;
      serverUrl = null;
      protocolVersion = null;
      mergeRulesVersion = null;
      minClientVersion = null;
      serverVersion = null;
      recommendedClientVersion = null;
      negotiationIssue = null;
      const view = await buildConnection('disconnected');
      emit({ type: 'connection', connection: view });
      emit({ type: 'status', status: await buildStatus() });
      return view;
    },

    async readConnection(): Promise<SyncConnectionView> {
      return buildConnection();
    },

    async beginBind(): Promise<SyncBindPreviewView> {
      return maintenance.runExclusive('bind', async () => {
        await workspaceReset?.assertNoPending();
        return beginBindInternal();
      });
    },

    async confirmBind(input): Promise<SyncBindResultView> {
      return maintenance.runExclusive('bind', async () => {
        await workspaceReset?.assertNoPending();
        const result = await confirmBindInternal(input);
        return result.view;
      });
    },

    async cancelBind(input): Promise<void> {
      return maintenance.runExclusive('bind', () => cancelBindInternal(input));
    },

    async readStatus(): Promise<SyncStatusView> {
      return buildStatus();
    },

    async syncNow(input) {
      await workspaceReset?.assertNoPending();
      const binding = await readBindingRow();
      const bound = Boolean(binding && binding['state'] === 'bound');
      const sharedCopiesExist = await hasSharedCopies(driver);
      const credentialScope = await resolveScope();
      const credential = credentialScope ? await credentials.read(credentialScope) : null;
      const runtimeBefore = await coordinator.readRuntime();
      const needsRelogin =
        runtimeBefore.state === 'needs_relogin' ||
        (credential !== null && credential.state === 'revoked');
      if ((bound || sharedCopiesExist) && (needsRelogin || !credential || credential.state !== 'active')) {
        const code: SyncFailureCode =
          credential?.state === 'revoked' || runtimeBefore.lastErrorCode === 'DEVICE_REVOKED'
            ? 'DEVICE_REVOKED'
            : 'SESSION_EXPIRED';
        const now = clock.nowIso();
        await updateSyncRuntimeState(
          driver,
          {
            state: 'needs_relogin',
            reasonCode: code,
            attemptCount: 0,
            retryAfterAt: null,
            lastAttemptAt: now,
            lastErrorCode: code,
            lastErrorAt: now,
          },
          now,
        );
        const status = await buildStatus();
        emit({ type: 'status', status });
        emit({ type: 'connection', connection: await buildConnection() });
        const copy = describeSyncError(code);
        return {
          outcome: 'needs_relogin',
          pushedOps: 0,
          acceptedAcks: 0,
          pulledOps: 0,
          cursorLibrarySeq: status.cursorLibrarySeq,
          changedPlanIds: [],
          failure: { code: copy.code, message: copy.message, retryAfterAt: null },
        };
      }

      const firstPass: SyncPassResult = await coordinator.runSyncPass({ reason: input?.reason });
      let pass = firstPass;
      let degraded = false;
      let degradedReason: string | null = null;
      let forkChangedPlanIds: string[] = [];
      if (firstPass.outcome === 'repairing') {
        const fork = await attemptForkRepair();
        degraded = fork.degraded;
        degradedReason = fork.reason;
        forkChangedPlanIds = fork.changedPlanIds;
        if (!fork.degraded) {
          pass = await coordinator.runSyncPass({ reason: input?.reason ?? 'manual' });
        }
      }

      let sharedResult: SharedSyncPassResult | null = null;
      let sharedChangedPlanIds: string[] = [];
      let sharedRemovedPlanIds: string[] = [];
      let sharedFailure: { code: SyncFailureCode; retryAfterAt: string | null } | null = null;
      const sharedRoleLabels: Record<string, string> = {
        owner: '所有者',
        admin: '管理员',
        participant: '参与者',
      };
      const sharedNotices: string[] = [];
      if (credential?.state === 'active' && credentialScope) {
        sharedResult = await runSharedSyncPass({
          driver,
          transport,
          clock,
          accountId: credentialScope.accountId,
          generateReplicaId,
        });
        sharedChangedPlanIds = [...sharedResult.changedPlanIds];
        sharedRemovedPlanIds = [...sharedResult.removedPlanIds];
        for (const change of sharedResult.roleChanges) {
          sharedNotices.push(
            `计划 ${change.planId} 的角色已由 ${sharedRoleLabels[change.previousRole] ?? change.previousRole} 变更为 ${sharedRoleLabels[change.role] ?? change.role}，超出新权限的离线修改将在同步时被隔离。`,
          );
        }
        for (const removal of sharedResult.removedPlans) {
          const reasonText =
            removal.reason === 'account_changed'
              ? '账号已切换'
              : removal.reason === 'plan_unavailable'
                ? '共享计划已不可用'
                : '你已不再是该计划的有效成员或账号已解绑';
          sharedNotices.push(`计划 ${removal.planId} 的本地共享副本已清理（${reasonText}）。`);
        }
        const discoveredData =
          sharedCopiesExist ||
          sharedChangedPlanIds.length > 0 ||
          sharedRemovedPlanIds.length > 0 ||
          sharedResult.pushedOps > 0 ||
          sharedResult.pulledOps > 0;
        if (sharedResult.failure && discoveredData) {
          sharedFailure = {
            code: sharedResult.failure.code,
            retryAfterAt: sharedResult.failure.retryAfterAt,
          };
        }
        if (sharedChangedPlanIds.length > 0 || sharedRemovedPlanIds.length > 0) {
          if (sharedResult.outcome === 'pulled' || sharedRemovedPlanIds.length > 0) {
            if (pass.outcome === 'idle' || pass.outcome === 'unbound') pass = { ...pass, outcome: 'pulled' };
          } else if (sharedResult.outcome === 'pushed' && sharedResult.pushedOps > 0) {
            if (pass.outcome === 'idle' || pass.outcome === 'unbound') pass = { ...pass, outcome: 'pushed' };
          }
        }
        if (sharedFailure && (pass.outcome === 'idle' || pass.outcome === 'unbound')) {
          const outcome =
            sharedResult.outcome === 'needs_relogin'
              ? 'needs_relogin'
              : sharedResult.outcome === 'blocked'
                ? 'blocked'
                : sharedResult.outcome === 'paused'
                  ? 'paused'
                  : sharedResult.outcome === 'cancelled'
                    ? 'cancelled'
                    : 'backoff';
          pass = { ...pass, outcome };
        }
        if (sharedResult.outcome !== 'idle' && sharedResult.outcome !== 'pulled' && sharedResult.outcome !== 'pushed') {
          // 共享同步被暂停/阻塞时保留原因，供状态栏与恢复重登提示使用。
          if (!pass.failure && sharedFailure) pass = { ...pass, failure: sharedFailure };
        }
        if (sharedResult.outcome === 'paused' && pass.outcome === 'idle' && forkChangedPlanIds.length === 0) {
          pass = { ...pass, outcome: 'paused' };
        }
      }

      let privateDraftChangedPlanIds: string[] = [];
      let privateDraftFailure: { code: SyncFailureCode; retryAfterAt: string | null } | null = null;
      if (credential?.state === 'active' && credentialScope) {
        const draftResult = await runPrivateDraftSyncPass({
          driver,
          transport,
          clock,
          accountId: credentialScope.accountId,
        });
        privateDraftChangedPlanIds = [...draftResult.changedPlanIds];
        if (draftResult.failure) {
          privateDraftFailure = {
            code: draftResult.failure.code,
            retryAfterAt: draftResult.failure.retryAfterAt,
          };
        }
        if (
          (draftResult.pushed > 0 || draftResult.pulled > 0) &&
          (pass.outcome === 'idle' || pass.outcome === 'unbound')
        ) {
          pass = { ...pass, outcome: draftResult.pulled > 0 ? 'pulled' : 'pushed' };
        }
        if (privateDraftFailure && (pass.outcome === 'idle' || pass.outcome === 'unbound')) {
          pass = { ...pass, outcome: draftResult.outcome };
        }
        if (privateDraftFailure && !pass.failure) {
          pass = { ...pass, failure: privateDraftFailure };
        }
      }

      const failureCode = pass.failure?.code ?? sharedFailure?.code ?? privateDraftFailure?.code ?? null;
      await markCredentialRevokedIfNeeded(failureCode);

      const status = await buildStatus();
      const changedPlanIds = [
        ...new Set([
          ...forkChangedPlanIds,
          ...pass.changedPlanIds,
          ...sharedChangedPlanIds,
          ...sharedRemovedPlanIds,
          ...privateDraftChangedPlanIds,
        ]),
      ].sort();
      if (changedPlanIds.length > 0) {
        const reason =
          sharedRemovedPlanIds.length > 0
            ? 'purge'
            : pass.changeReason ?? (forkChangedPlanIds.length > 0 ? 'bootstrap' : 'pull');
        emit({
          type: 'data-changed',
          planIds: changedPlanIds,
          reason,
          ...(sharedRemovedPlanIds.length > 0 ? { removedPlanIds: sharedRemovedPlanIds } : {}),
        });
      }
      emit({ type: 'status', status });
      emit({ type: 'conflict', openCount: status.openConflictCount });

      const finalFailure = pass.failure ?? sharedFailure;
      const failure = finalFailure
        ? {
            code: finalFailure.code,
            message: describeSyncError(finalFailure.code).message,
            retryAfterAt: finalFailure.retryAfterAt,
          }
        : null;
      const outcome =
        pass.outcome === 'unbound' && (sharedCopiesExist || changedPlanIds.length > 0)
          ? 'idle'
          : pass.outcome === 'idle' && forkChangedPlanIds.length > 0
            ? 'pulled'
            : pass.outcome;
      return {
        outcome,
        pushedOps: pass.pushedOps + (sharedResult?.pushedOps ?? 0),
        acceptedAcks: pass.acceptedAcks + (sharedResult?.acceptedAcks ?? 0),
        pulledOps: pass.pulledOps + (sharedResult?.pulledOps ?? 0),
        cursorLibrarySeq: pass.cursorLibrarySeq,
        changedPlanIds,
        failure,
        ...(degraded ? { degraded: true, degradedReason } : {}),
        ...(sharedNotices.length > 0 ? { notices: sharedNotices } : {}),
      };
    },

    async listDevices(): Promise<SyncDeviceView[]> {
      const { status, json } = await sendWithSession({
        method: 'GET',
        path: SYNC_ENDPOINTS.meDeviceCredentials,
      });
      if (status >= 400) {
        throw new SyncPortError('INVALID_STATE', '设备列表获取失败', {
          status,
          code: errorCodeOf(json),
          reason: errorReasonOf(json),
        });
      }
      const items = isRecord(json) && Array.isArray(json['items']) ? (json['items'] as unknown[]) : [];
      const credentialScope = await resolveScope();
      const current = credentialScope ? await credentials.read(credentialScope) : null;
      return items.filter(isRecord).map((device) => {
        const credentialId = asString(device['id']) ?? '';
        return {
          credentialId,
          label: asString(device['label']) ?? '设备',
          tokenHint: asString(device['token_hint']) ?? '',
          createdAt: asString(device['created_at']) ?? '',
          lastUsedAt: asString(device['last_used_at']),
          revokedAt: asString(device['revoked_at']),
          isThisDevice: Boolean(current && current.deviceId === credentialId),
        };
      });
    },

    async revokeDevice(input): Promise<void> {
      const { status, json } = await sendWithSession({
        method: 'DELETE',
        path: SYNC_ENDPOINTS.meDeviceCredential(input.credentialId),
      });
      if (status >= 400) {
        throw new SyncPortError('INVALID_STATE', '撤销设备失败', {
          status,
          code: errorCodeOf(json),
          reason: errorReasonOf(json),
        });
      }
      const credentialScope = await resolveScope();
      const current = credentialScope ? await credentials.read(credentialScope) : null;
      if (credentialScope && current && current.deviceId === input.credentialId) {
        await markCredentialRevokedLocally(credentialScope, clock.nowIso());
      }
    },

    async listConflicts(): Promise<SyncConflictView[]> {
      const model = await readModel();
      const actorByPlan = new Map<string, { role: ConflictActorRole | null; memberId: string }>();
      const projectionByPlan = new Map<string, PlanProjection | null>();
      const actorForPlan = async (planId: string) => {
        const cached = actorByPlan.get(planId);
        if (cached) return cached;
        const actor = await resolvePlanActor(planId);
        actorByPlan.set(planId, actor);
        return actor;
      };
      const projectionForPlan = async (planId: string): Promise<PlanProjection | null> => {
        if (!projectionByPlan.has(planId)) {
          projectionByPlan.set(planId, await loadPlanProjection(planId));
        }
        return projectionByPlan.get(planId) ?? null;
      };
      const inputs: SyncConflictInput[] = [];
      for (const conflict of model.conflicts) {
        const actor = await actorForPlan(conflict.planId);
        const projection = await projectionForPlan(conflict.planId);
        const auth = canResolveRegisterAsRole({
          role: actor.role,
          actorMemberId: actor.memberId,
          register: conflict.register,
          projection: projection ?? undefined,
        });
        inputs.push({
          conflictId: conflict.conflictId,
          planId: conflict.planId,
          register: conflict.register,
          candidates: conflict.candidates.map((candidate) => ({
            opId: candidate.opId,
            origin: { replicaId: candidate.replicaId, replicaSeq: candidate.replicaSeq },
            value: candidate.value,
            valueHash: candidate.valueHash,
          })),
          resolvable: auth.allowed,
          ...(auth.allowed
            ? {}
            : {
                unresolvableReason: auth.reason ?? 'capability_denied',
                unresolvableReasonText: unresolvableReasonText(auth.reason),
              }),
        });
      }
      return buildSyncConflictViews(inputs);
    },

    async resolveConflict(input: SyncResolveConflictInput): Promise<SyncResolveResultView> {
      const model = await readModel();
      const conflict = model.conflicts.find((item) => item.conflictId === input.conflictId);
      if (!conflict || conflict.planId !== input.planId || conflict.register !== input.register) {
        throw new SyncPortError('INVALID_STATE', '冲突不存在、已解决或与指定计划/寄存器不匹配', {
          conflictId: input.conflictId,
          planId: input.planId,
          register: input.register,
        });
      }
      const actorMemberId = await resolveActorMemberId(input.planId);
      const actor = await resolvePlanActor(input.planId);
      const projection = await loadPlanProjection(input.planId);
      let chosenValue: unknown;
      if ('candidateId' in input.chosen) {
        const candidateId = input.chosen.candidateId;
        const candidate = conflict.candidates.find((item) => item.opId === candidateId);
        if (!candidate) {
          throw new SyncPortError('INVALID_STATE', '冲突候选不存在或已失效', {
            conflictId: input.conflictId,
            candidateId,
            planId: input.planId,
            register: input.register,
          });
        }
        chosenValue = candidate.value;
      } else {
        chosenValue = input.chosen.value;
      }
      const authorization = authorizeRegisterWriteForRole({
        role: actor.role,
        actorMemberId,
        register: input.register,
        value: chosenValue,
        projection: projection ?? undefined,
      });
      if (!authorization.allowed) {
        throw new SyncPortError(
          'CONFLICT_NOT_RESOLVABLE',
          `无法解决此冲突：${unresolvableReasonText(authorization.reason)}`,
          {
            conflictId: input.conflictId,
            planId: input.planId,
            register: input.register,
            reason: authorization.reason ?? 'capability_denied',
          },
        );
      }
      const chosen =
        'candidateId' in input.chosen ? { chosenCandidateId: input.chosen.candidateId } : { chosenValue: input.chosen.value };
      const sharedCopy = await readSharedCopy(driver, input.planId);
      if (sharedCopy) {
        const resolved = await resolveSharedConflict(driver, {
          planId: input.planId,
          register: input.register,
          resolvedCandidateIds: input.resolvedCandidateIds,
          chosen: 'candidateId' in input.chosen ? { candidateId: input.chosen.candidateId } : { value: input.chosen.value },
          now: clock.nowIso(),
        });
        let pushed = false;
        const credentialScope = await resolveScope();
        const credential = credentialScope ? await credentials.read(credentialScope) : null;
        if (credential?.state === 'active' && credentialScope) {
          const sharedPass = await runSharedSyncPass({
            driver,
            transport,
            clock,
            accountId: credentialScope.accountId,
            generateReplicaId,
          });
          await markCredentialRevokedIfNeeded(sharedPass.failure?.code ?? null);
          pushed = sharedPass.pushedOps > 0 || sharedPass.pulledOps > 0;
        }
        const status = await buildStatus();
        emit({ type: 'status', status });
        emit({ type: 'conflict', openCount: status.openConflictCount });
        return { planId: input.planId, register: input.register, conflictId: input.conflictId, opId: resolved.opId, pushed };
      }
      const op = await boundCommands.run(
        { planId: input.planId, actorMemberId },
        (ctx) =>
          ctx.resolve({
            register: input.register,
            resolvedCandidateIds: input.resolvedCandidateIds,
            ...chosen,
          }),
      );
      const pass = await coordinator.runSyncPass({ reason: 'manual' });
      await markCredentialRevokedIfNeeded(pass.failure?.code ?? null);
      const pushed = pass.outcome === 'pushed' || pass.outcome === 'pulled';
      const status = await buildStatus();
      emit({ type: 'status', status });
      emit({ type: 'conflict', openCount: status.openConflictCount });
      return { planId: input.planId, register: input.register, conflictId: input.conflictId, opId: op.opId, pushed };
    },

    async readMaintenance() {
      const state = await maintenance.getState();
      const active = state.active || (await maintenance.isActive());
      return { active, reason: state.reason, readOnly: active };
    },

    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async unbind(input): Promise<SyncUnbindResultView> {
      if (input.mode === 'offline_clear_pending') {
        const pending = await countPendingOutbox();
        // 离线仅返回二次确认语义与未发送操作去向说明，不立即清除。
        return {
          mode: 'offline_clear_pending',
          clearedPendingOps: pending,
          localDataRetained: true,
          remoteLibraryRetained: true,
          note: SYNC_OFFLINE_UNBIND_NOTE,
        };
      }
      let pending = 0;
      await maintenance.runExclusive('unbind', async () => {
        pending = await countPendingOutbox();
        const credentialScope = await resolveScope();
        if (credentialScope) await releaseServerCredentialsBestEffort(credentialScope);
        await coordinator.resetSyncScope({ reason: 'unbind' });
        // 解绑后本地空间不再归属任何账号：与备份恢复保持同一口径，剥离业务表里的账号身份，
        // 让本地 owner 占位（local-owner）在降级为本地能力档案后仍能通过成员/权限判定。
        await driver.transaction(async (tx) => {
          await tx.execute(`UPDATE plans SET owner_user_id = 'local-owner' WHERE owner_user_id <> 'local-owner' OR owner_user_id IS NULL`);
          await tx.execute(`UPDATE plan_member_accounts SET user_id = NULL, contact_type = 'none', contact_value = NULL`);
        });
        await collectGarbage();
        if (credentialScope) await credentials.clearSyncCredentials(credentialScope);
        if (bindingRegistry) await bindingRegistry.release(spaceId);
        sessions.clear();
        accountId = null;
        account = null;
      });
      const planRows = await driver.query<{ id: string }>('SELECT id FROM plans ORDER BY id ASC');
      emit({ type: 'binding', state: 'unbound', libraryId: null });
      emit({ type: 'data-changed', planIds: planRows.map((row) => row.id), reason: 'unbind' });
      emit({ type: 'status', status: await buildStatus() });
      emit({ type: 'connection', connection: await buildConnection() });
      return {
        mode: 'online',
        clearedPendingOps: pending,
        localDataRetained: true,
        remoteLibraryRetained: true,
        note: null,
      };
    },

    async prepareSyncCredentialCleanup(): Promise<() => Promise<void>> {
      const credentialScope = await resolveScope();
      let completed = false;
      return async () => {
        if (completed) return;
        try {
          if (credentialScope) {
            await releaseServerCredentialsBestEffort(credentialScope);
            await credentials.clearSyncCredentials(credentialScope);
          }
          completed = true;
        } finally {
          sessions.clear();
          accountId = null;
          account = null;
        }
      };
    },

    async removeLocalCopy(input): Promise<void> {
      if (!input.confirmed) throw new SyncPortError('CONFIRM_REQUIRED', '移除本机副本需要显式确认');
      await maintenance.runExclusive('clear', async () => {
        // 复用既有统一清空入口（WorkspaceStore.clearAll 同时清业务表与同步表）。
        // clearAll 会删除 sync_binding，必须先解析当前空间凭证 scope，避免误清其他空间凭证。
        const credentialScope = await resolveScope();
        if (credentialScope) await releaseServerCredentialsBestEffort(credentialScope);
        const rows = await driver.query<Row>('SELECT binding_generation FROM sync_binding WHERE id = 1');
        const generation = Number(rows[0]?.['binding_generation'] ?? 0) + 1;
        await store.clearAll();
        const now = clock.nowIso();
        await driver.transaction(async (tx) => {
          // clearAll 已删除 sync_binding 行：重建 unbound 行并把代次 +1。
          await tx.execute(
            `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
               replica_id, bound_at, updated_at, read_only)
             VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)
             ON CONFLICT(id) DO UPDATE SET state = 'unbound', library_id = NULL, account_id = NULL,
               instance_id = NULL, epoch = NULL, binding_generation = excluded.binding_generation,
               replica_id = NULL, bound_at = NULL, read_only = 0, updated_at = excluded.updated_at`,
            [generation, now],
          );
          await updateSyncRuntimeStateInTx(
            tx,
            {
              state: 'unbound',
              reasonCode: 'remove_local_copy',
              attemptCount: 0,
              retryAfterAt: null,
              lastAttemptAt: null,
              lastErrorCode: null,
              lastErrorAt: null,
            },
            now,
          );
        });
        await collectGarbage();
        if (credentialScope) await credentials.clearSyncCredentials(credentialScope);
        if (bindingRegistry) await bindingRegistry.release(spaceId);
        sessions.clear();
        accountId = null;
        account = null;
      });
      emit({ type: 'binding', state: 'unbound', libraryId: null });
      emit({ type: 'status', status: await buildStatus() });
      emit({ type: 'connection', connection: await buildConnection() });
    },
  };
}

// 默认用 boundCommands 构造只读模型/命令。
export function createDefaultBoundCommands(driver: SqliteDriver, now: () => string): BoundCommandRunner {
  return createSqliteBoundCommandRunner(driver, { now });
}
