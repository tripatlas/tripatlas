/**
 * 客户端 ↔ 服务端 v1 线级契约测试（自包含，**刻意不复用** `test/support/syncDoubles.ts`）。
 *
 * 目的：以 `apps/server/src/modules/syncLibrary/syncApi.ts` 的 zod schema 与响应对象字面量为唯一真源，
 * 断言客户端 SyncPort / 协调器**实际发出**的 path/query/body 字段集合、headers 与响应解析。
 *
 * 以 `apps/server/src/modules/syncLibrary/syncApi.ts` 的 zod schema 与响应对象字面量为唯一真源，
 * 断言客户端 SyncPort / 协调器实际发出的 path/query/body 字段集合、headers 与响应解析。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { sha256Bytes } from '@tripatlas/core/contract';
import type {
  AttachmentFileStore,
  SyncBlobDownloadResult,
  SyncCredentialScope,
  SyncCredentialStore,
  SyncDeviceCredentialRecord,
  SyncSessionRecord,
  SyncTransport,
  SyncTransportRequest,
  SyncTransportResponse,
  WorkspaceStore,
} from '@tripatlas/core';
import {
  authorOp,
  createMergeState,
  exportSnapshot,
  hashCanonicalValue,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type SyncOp,
} from '@tripatlas/sync';

import {
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSyncCoordinator,
  createSyncPort,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import type { SqliteDriver } from '../src/driver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LIB = 'lib-contract';
const EPOCH = 1;
const PREVIEW_TOKEN = 'ptok-contract';
const PREVIEW_HASH = 'phash-contract';
const BIND_SESSION = 'bind-contract';
const NOW = '2026-01-01T00:00:00.000Z';
const INSTANCE = 'inst-contract';

/* ── 真实服务端报文片段（照抄 syncApi.ts 的对象字面量 / zod schema） ── */

/** `/protocol` 真实响应：descriptor 由 `currentSyncProtocolDescriptor()` 展开 → **camelCase**。 */
function realProtocolBody(): Record<string, unknown> {
  return {
    instance_id: INSTANCE,
    // descriptor 字段（protocol.ts:70-76 的对象键，camelCase）
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    minClientVersion: '0.2.0',
    quota: { max_storage_bytes: 10_000_000, max_blobs: 1_000 },
  };
}

/** `/pull` 真实响应（syncApi.ts:515-521）：**无 library_id**。 */
function realPullBody(ops: Array<{ library_seq: number; plan_id: string; op: SyncOp }>, nextCursor: number): Record<string, unknown> {
  return { ops, next_cursor: nextCursor, library_seq: nextCursor, epoch: EPOCH, has_more: false };
}

/** `/bind/begin` 真实响应（syncApi.ts:577-587）。 */
function realBeginBody(): Record<string, unknown> {
  return {
    binding_session_id: BIND_SESSION,
    library_id: LIB,
    epoch: EPOCH,
    library_seq: 0,
    protocol_version: SYNC_PROTOCOL_VERSION,
    merge_rules_version: SYNC_MERGE_RULES_VERSION,
    preview_token: PREVIEW_TOKEN,
    expires_at: '2026-01-01T00:10:00.000Z',
    quota: { max_storage_bytes: 10_000_000, max_blobs: 1_000 },
  };
}

/** `/bind/preview` 真实响应（syncApi.ts:671-677 + sessionToPreview）。 */
function realPreviewBody(): Record<string, unknown> {
  return {
    binding_session_id: BIND_SESSION,
    library_id: LIB,
    manifest_hash: 'manifest-hash',
    epoch: EPOCH,
    library_seq: 0,
    status: 'previewed',
    preview_hash: PREVIEW_HASH,
    stats: {},
    baseline_ops_count: 0,
    expires_at: '2026-01-01T00:10:00.000Z',
    confirmed_at: null,
    protocol_version: SYNC_PROTOCOL_VERSION,
    merge_rules_version: SYNC_MERGE_RULES_VERSION,
    conflicts_introduced: 0,
    quota: { max_storage_bytes: 10_000_000, max_blobs: 1_000 },
  };
}

/** `/bind/confirm` 真实响应（syncApi.ts:1012-1026）：冲突是 **conflicts 数组**。 */
function realConfirmBody(conflictCount: number): Record<string, unknown> {
  return {
    binding_session_id: BIND_SESSION,
    library_id: LIB,
    epoch: EPOCH,
    library_seq: 0,
    bound_plan_ids: [],
    baseline_ops: 0,
    conflicts: Array.from({ length: conflictCount }, (_, i) => ({
      plan_id: `p${i}`,
      register: 'plan/title',
      conflict_id: `c${i}`,
      candidates: [],
    })),
    idempotent: false,
  };
}

/** `/snapshot` 真实响应（syncApi.ts:455-473）：包装层 + exportSnapshot 切片。 */
function realSnapshotBody(
  libraryId = LIB,
  epoch = EPOCH,
  librarySeq = 0,
): Record<string, unknown> {
  const snapshot = exportSnapshot(createMergeState({ libraryId }));
  return {
    library_id: libraryId,
    epoch,
    library_seq: librarySeq,
    purge_watermark: 0,
    protocol_version: SYNC_PROTOCOL_VERSION,
    merge_rules_version: SYNC_MERGE_RULES_VERSION,
    state_hash: hashCanonicalValue(snapshot),
    snapshot,
  };
}

/* ── 本地假 transport（仅记录请求，按 method+path 应答；不 import 工程师替身） ── */

type Responder = (request: SyncTransportRequest) => SyncTransportResponse | Promise<SyncTransportResponse>;

class RecordingTransport implements SyncTransport {
  readonly baseUrl = 'https://sync.contract';
  readonly requests: SyncTransportRequest[] = [];
  private readonly handlers = new Map<string, Responder>();

  on(method: SyncTransportRequest['method'], path: string, responder: Responder): this {
    this.handlers.set(`${method} ${path}`, responder);
    return this;
  }

  find(method: SyncTransportRequest['method'], path: string): SyncTransportRequest | undefined {
    return [...this.requests].reverse().find((r) => r.method === method && r.path === path);
  }

  async send(request: SyncTransportRequest): Promise<SyncTransportResponse> {
    this.requests.push(request);
    const handler = this.handlers.get(`${request.method} ${request.path}`);
    if (handler) return handler(request);
    return { status: 200, json: {} };
  }

  async download(): Promise<SyncBlobDownloadResult> {
    throw new Error('contract test 不使用 download');
  }
}

/* ── 内存凭证存储（满足 SyncCredentialStore，不 import syncDoubles） ── */

function scopeKey(scope: SyncCredentialScope): string {
  return `${scope.instanceId}::${scope.accountId}`;
}

class MemoryCredentials implements SyncCredentialStore {
  private readonly devices = new Map<string, SyncDeviceCredentialRecord>();
  private readonly sessions = new Map<string, SyncSessionRecord>();

  async read(scope: SyncCredentialScope): Promise<SyncDeviceCredentialRecord | null> {
    return this.devices.get(scopeKey(scope)) ?? null;
  }
  async write(record: SyncDeviceCredentialRecord): Promise<void> {
    this.devices.set(scopeKey(record.scope), record);
  }
  async markRevoked(input: { scope: SyncCredentialScope; revokedAt: string }): Promise<void> {
    const current = this.devices.get(scopeKey(input.scope));
    if (current) this.devices.set(scopeKey(input.scope), { ...current, state: 'revoked', revokedAt: input.revokedAt });
  }
  async readSession(scope: SyncCredentialScope): Promise<SyncSessionRecord | null> {
    return this.sessions.get(scopeKey(scope)) ?? null;
  }
  async writeSession(record: SyncSessionRecord): Promise<void> {
    this.sessions.set(scopeKey(record.scope), record);
  }
  async clearSyncCredentials(scope?: SyncCredentialScope): Promise<number> {
    if (!scope) {
      const n = this.devices.size + this.sessions.size;
      this.devices.clear();
      this.sessions.clear();
      return n;
    }
    const key = scopeKey(scope);
    let removed = 0;
    if (this.devices.delete(key)) removed += 1;
    if (this.sessions.delete(key)) removed += 1;
    return removed;
  }
}

/* ── Harness ── */

interface Harness {
  driver: SqliteDriver;
  transport: RecordingTransport;
  syncPort: ReturnType<typeof createSyncPort>;
  coordinator: ReturnType<typeof createSyncCoordinator>;
  attachmentFiles: { bytes: Uint8Array | null };
  seedBound(): Promise<void>;
  seedAttachment(input: { id: string; planId: string; sha256: string; byteSize: number; mimeType: string }): Promise<void>;
  seedOutbox(op: SyncOp): Promise<void>;
}

async function setup(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-contract-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);

  const transport = new RecordingTransport();
  const credentials = new MemoryCredentials();
  const clock = { nowIso: () => NOW };
  const boundCommands = createSqliteBoundCommandRunner(driver, { now: () => NOW });
  const maintenance = createSqliteMaintenanceCoordinator(driver, { now: () => NOW });
  const coordinator = createSyncCoordinator({
    driver,
    maintenance,
    transport,
    boundCommands,
    clock,
    random: () => 0.5,
    clientVersion: '0.2.0',
  });

  const attachmentFiles = { bytes: null as Uint8Array | null };
  const fileStore = {
    async get(): Promise<Uint8Array | null> {
      return attachmentFiles.bytes;
    },
  } as unknown as AttachmentFileStore;
  const store = {
    async clearAll(): Promise<void> {
      /* no-op */
    },
  } as unknown as WorkspaceStore;

  // 所有端点用例共用真实 camelCase /protocol（服务端 currentSyncProtocolDescriptor 展开）。
  transport.on('GET', '/api/sync/v1/protocol', () => ({ status: 200, json: realProtocolBody() }));
  transport.on('GET', '/api/sync/v1/snapshot', () => ({ status: 200, json: realSnapshotBody() }));

  const syncPort = createSyncPort({
    driver,
    coordinator,
    boundCommands,
    transport,
    credentials,
    maintenance,
    attachmentFiles: fileStore,
    store,
    clock,
    instanceId: INSTANCE,
    clientVersion: '0.2.0',
    random: () => 0.5,
  });
  // 建立连接 → 设置 serverUrl 并缓存协议版本，供 beginBind/signIn 等端点用例使用。
  await syncPort.connect('https://sync.contract');

  return {
    driver,
    transport,
    syncPort,
    coordinator,
    attachmentFiles,
    async seedBound() {
      await driver.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation, replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'bound', ?, 'acct', ?, ?, 1, 'replica-a', ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET state = 'bound', library_id = excluded.library_id, epoch = excluded.epoch, binding_generation = 1`,
        [LIB, INSTANCE, EPOCH, NOW, NOW],
      );
    },
    async seedAttachment(input) {
      await driver.execute(
        `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
         VALUES (?, ?, NULL, 'f.bin', ?, ?, ?, ?, NULL)`,
        [input.id, input.planId, input.mimeType, input.byteSize, input.sha256, NOW],
      );
    },
    async seedOutbox(op) {
      await driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '[]', NULL, ?)`,
        [op.opId, LIB, op.planId, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
      );
    },
  };
}

describe('客户端 ↔ 服务端 v1 线级契约', () => {
  it('/protocol 真实响应使用 camelCase 字段，SyncPort.connect 应能正确解析', async () => {
    const h = await setup();
    const view = await h.syncPort.connect('https://sync.contract');
    expect(view.protocolVersion).toBe(SYNC_PROTOCOL_VERSION);
    expect(view.mergeRulesVersion).toBe(SYNC_MERGE_RULES_VERSION);
    expect(view.clientCompatible).toBe(true);
  });

  it('协调器遇到真实 camelCase /protocol 应完成一次空闲 pass', async () => {
    const h = await setup();
    await h.seedBound();
    // 空 pull（真实形状，无 library_id 也不会触发落地）
    h.transport.on('GET', '/api/sync/v1/pull', () => ({ status: 200, json: realPullBody([], 0) }));

    const result = await h.coordinator.runSyncPass({ reason: 'manual' });
    expect(result.outcome).toBe('idle');
  });

  it('/pull 真实响应无 library_id，协调器仍应把这一页操作落地', async () => {
    const h = await setup();
    await h.seedBound();
    const state = createMergeState({ libraryId: LIB });
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'p1',
      replicaId: 'replica-remote',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '远端标题' }],
      knowledge: state.knowledge,
      maxLamport: 0,
    });
    h.transport.on('GET', '/api/sync/v1/pull', () => ({
      status: 200,
      json: realPullBody([{ library_seq: 1, plan_id: 'p1', op }], 1),
    }));

    const result = await h.coordinator.runSyncPass({ reason: 'manual' });
    expect(result.pulledOps).toBe(1);
    expect(result.outcome).toBe('pulled');
  });

  it('/auth/device-credentials 请求体应为 {label}（会话走 Authorization，不含 session_token/device_label）', async () => {
    const h = await setup();
    h.transport.on('POST', '/api/auth/login', () => ({
      status: 200,
      json: { token: 'sess-token', user: { id: 'acct', display_name: 'A', email: 'a@b.c' } },
    }));
    h.transport.on('POST', '/api/auth/device-credentials', () => ({
      status: 201,
      json: { credential: { id: 'dev-1', label: '本机' }, token: 'ttd_x' },
    }));

    const view = await h.syncPort.signIn({ email: 'a@b.c', password: 'pw', deviceLabel: '本机' });
    expect(view.account?.displayName).toBe('A');

    const req = h.transport.find('POST', '/api/auth/device-credentials');
    expect(req).toBeDefined();
    expect(req?.auth).toBe('session'); // 会话凭证必须通过 Authorization 头承载
    const body = (req?.json ?? {}) as Record<string, unknown>;
    // 服务端 zod：{ label?: string }.strict() —— 仅允许 label。
    expect(Object.keys(body).sort()).toEqual(['label']);
    expect(body['session_token']).toBeUndefined();
    expect(body['device_label']).toBeUndefined();
  });

  it('/bind/preview 请求体必须包含 begin 返回的 preview_token 与 manifest_hash', async () => {
    const h = await setup();
    h.transport.on('POST', '/api/sync/v1/bind/begin', () => ({ status: 201, json: realBeginBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/preview', () => ({ status: 200, json: realPreviewBody() }));

    await h.syncPort.beginBind();

    const req = h.transport.find('POST', '/api/sync/v1/bind/preview');
    expect(req).toBeDefined();
    const body = (req?.json ?? {}) as Record<string, unknown>;
    // 服务端 previewSchema 必填：binding_session_id / preview_token / manifest_hash / local_plans
    expect(body['preview_token']).toBe(PREVIEW_TOKEN);
    expect(typeof body['manifest_hash']).toBe('string');
    expect(body['binding_session_id']).toBe(BIND_SESSION);
  });

  it('/bind/:id/blobs 请求必须携带 x-preview-token 头', async () => {
    const h = await setup();
    const bytes = new Uint8Array([9, 8, 7, 6, 5]);
    const sha = sha256Bytes(bytes);
    await h.seedAttachment({ id: 'att-1', planId: 'p1', sha256: sha, byteSize: bytes.byteLength, mimeType: 'image/png' });
    h.attachmentFiles.bytes = bytes;

    h.transport.on('POST', '/api/sync/v1/bind/begin', () => ({ status: 201, json: realBeginBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/preview', () => ({ status: 200, json: realPreviewBody() }));
    h.transport.on('POST', `/api/sync/v1/bind/${BIND_SESSION}/blobs`, () => ({
      status: 201,
      json: { binding_session_id: BIND_SESSION, sha256: sha, byte_size: bytes.byteLength, mime_type: 'image/png', staged: true },
    }));
    h.transport.on('POST', '/api/sync/v1/bind/confirm', () => ({ status: 200, json: realConfirmBody(0) }));

    const preview = await h.syncPort.beginBind();
    await h.syncPort.confirmBind({ bindingSessionId: BIND_SESSION, previewHash: preview.previewHash });

    const req = h.transport.find('POST', `/api/sync/v1/bind/${BIND_SESSION}/blobs`);
    expect(req).toBeDefined();
    // 服务端 bindingStagedUploadPrecheck 校验 x-preview-token 哈希，缺失 → 403。
    expect(req?.headers?.['x-preview-token']).toBe(PREVIEW_TOKEN);
    expect(req?.headers?.['x-blob-sha256']).toBe(sha);
  });

  it('/bind/cancel 请求体必须包含 preview_token', async () => {
    const h = await setup();
    h.transport.on('POST', '/api/sync/v1/bind/begin', () => ({ status: 201, json: realBeginBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/preview', () => ({ status: 200, json: realPreviewBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/cancel', () => ({ status: 200, json: { cancelled: true, binding_session_id: BIND_SESSION } }));

    await h.syncPort.beginBind();
    await h.syncPort.cancelBind({ bindingSessionId: BIND_SESSION });

    const req = h.transport.find('POST', '/api/sync/v1/bind/cancel');
    expect(req).toBeDefined();
    const body = (req?.json ?? {}) as Record<string, unknown>;
    // 服务端 cancelSchema 必填：binding_session_id + preview_token（strict）。
    expect(body['preview_token']).toBe(PREVIEW_TOKEN);
  });

  it('/bind/confirm 返回 conflicts 数组，openConflictCount 应等于其长度', async () => {
    const h = await setup();
    h.transport.on('POST', '/api/sync/v1/bind/begin', () => ({ status: 201, json: realBeginBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/preview', () => ({ status: 200, json: realPreviewBody() }));
    h.transport.on('POST', '/api/sync/v1/bind/confirm', () => ({ status: 200, json: realConfirmBody(2) }));

    const preview = await h.syncPort.beginBind();
    const result = await h.syncPort.confirmBind({ bindingSessionId: BIND_SESSION, previewHash: preview.previewHash });

    expect(result.openConflictCount).toBe(2);
  });

  it('④ · deferred 页：第一页落地、第二页整页回滚、游标停在第一页末尾、发件箱不变', async () => {
    const h = await setup();
    await h.seedBound();

    const base = createMergeState({ libraryId: LIB });
    const op1 = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'p1',
      replicaId: 'replica-remote',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '第一页' }],
      knowledge: base.knowledge,
      maxLamport: 0,
    });
    // 第二页的 op 携带未知因果来源（frontier 引用 ghost-replica，但本地从未见过该点）→ 内核判 deferred。
    const ghostKnowledge = { frontier: { 'ghost-replica': 1 }, sparse: [] };
    const op2 = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'p1',
      replicaId: 'replica-ghost-author',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '第二页' }],
      knowledge: ghostKnowledge,
      maxLamport: 1,
    });
    const opOutbox = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'p1',
      replicaId: 'replica-local',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/notes', value: 'pending' }],
      knowledge: base.knowledge,
      maxLamport: 0,
    });
    await h.seedOutbox(opOutbox);

    // push 返回空 results → 不 ack 任何发件箱项（保持 pending）。
    h.transport.on('POST', '/api/sync/v1/push', () => ({
      status: 200,
      json: { library_id: LIB, epoch: EPOCH, library_seq: 0, results: [] },
    }));
    // 真实形状 pull（无 library_id），按 since 分页：page1 有 op1(has_more)，page2 有 deferred op2。
    h.transport.on('GET', '/api/sync/v1/pull', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      if (since <= 0) {
        return { status: 200, json: { ops: [{ library_seq: 1, plan_id: 'p1', op: op1 }], next_cursor: 1, library_seq: 1, epoch: EPOCH, has_more: true } };
      }
      return { status: 200, json: { ops: [{ library_seq: 2, plan_id: 'p1', op: op2 }], next_cursor: 2, library_seq: 2, epoch: EPOCH, has_more: false } };
    });

    await h.coordinator.runSyncPass({ reason: 'manual' });

    const cursorRow = (await h.driver.query<{ library_seq: number }>('SELECT library_seq FROM sync_cursor WHERE id = 1'))[0];
    expect(cursorRow?.library_seq).toBe(1); // 停在第一页末尾，未推进到第二页
    const appliedIds = (await h.driver.query<{ op_id: string }>('SELECT op_id FROM sync_applied_ops')).map((r) => r.op_id);
    expect(appliedIds).toContain(op1.opId);
    expect(appliedIds).not.toContain(op2.opId);
    const outboxRows = await h.driver.query<{ op_id: string }>("SELECT op_id FROM sync_outbox WHERE state = 'pending'");
    expect(outboxRows.length).toBe(1);
    expect(outboxRows[0]?.op_id).toBe(opOutbox.opId);
  });
});
