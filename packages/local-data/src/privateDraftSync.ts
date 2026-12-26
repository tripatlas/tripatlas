/**
 * 私有草稿（仅作者本人及其同账号设备可见）的本地同步通道。
 *
 * 草稿不走计划寄存器与操作日志：本模块在账号凭据可用时（无论当前空间是否绑定
 * 自有计划库，或是仅参与共享副本）直接与 `/api/sync/v1/private-drafts/{push,pull}`
 * 收敛。规则：
 * - 草稿归属「计划 × 作者账号」：当前账号只认领 `author_account_id` 为空的草稿，
 *   其他账号归属的草稿保持在本地但不上传；
 * - 内容哈希与账本 `sync_private_drafts.last_content` 不一致即视为本地有改动，
 *   推送时携带本地账本的服务端序号作为并发基线；账本记录最近一次与服务端一致的
 *   内容、服务端分配的时间戳与服务端序号，用于去重与按序号比较；
 * - 状态收敛完全按 `@tripatlas/sync` 的 `reconcilePrivateDraft`：撤回 > 采纳 >
 *   放弃 > 待确认/打回；同状态按服务端 `syncSeq` 收敛，推送返回 `stale` 后
 *   停止重发旧内容并拉取权威版本；撤回行到达时删除本地草稿；
 * - 拉取游标保存在 `sync_private_draft_cursor`，按服务端账号内 `sync_seq` 分页；
 * - 解绑/清空同步范围时账本与游标随其他同步元数据一起清空，草稿正文与账号归属保留。
 */
import {
  DRAFT_TTL_DAYS,
  SYNC_DEFAULTS,
  SYNC_ENDPOINTS,
  type SyncTransport,
  type SyncTransportResponse,
} from '@tripatlas/core';
import { sha256Hex } from '@tripatlas/core/contract';
import { classifySyncFailure, type SyncFailureCode } from '@tripatlas/core/sync';
import {
  PRIVATE_DRAFT_STATUSES,
  reconcilePrivateDraft,
  type PrivateDraftPullResponse,
  type PrivateDraftPushRequest,
  type PrivateDraftPushResponse,
  type PrivateDraftSyncStatus,
  type PrivateDraftWireDocument,
  type PrivateDraftWireRecord,
} from '@tripatlas/sync';

import { isMaintenanceActive } from './boundSyncState.js';
import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { readWireError, retryAfterAtFromMs, wireRetryAfterMs } from './syncErrors.js';

type Row = Record<string, unknown>;

const PUSH_BATCH_SIZE = 50;
const PULL_PAGE_SIZE = 100;
const MAX_PULL_PAGES = 20;

/** 私有草稿同步失败（与共享副本失败同形，供 syncPort 合并）。 */
export interface PrivateDraftSyncFailure {
  code: SyncFailureCode;
  retryAfterAt: string | null;
}

/** 私有草稿同步 pass 结果。 */
export interface PrivateDraftSyncPassResult {
  outcome: 'idle' | 'pushed' | 'pulled' | 'paused' | 'cancelled' | 'blocked' | 'backoff' | 'needs_relogin';
  pushed: number;
  pulled: number;
  changedPlanIds: string[];
  failure: PrivateDraftSyncFailure | null;
}

/** 私有草稿同步依赖。 */
export interface PrivateDraftSyncPassDeps {
  driver: SqliteDriver;
  transport: Pick<SyncTransport, 'send'>;
  clock: { nowIso(): string };
  accountId: string;
  signal?: AbortSignal;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isSyncStatus(value: string): value is PrivateDraftSyncStatus {
  return (PRIVATE_DRAFT_STATUSES as readonly string[]).includes(value);
}

function defaultExpiresAt(createdAt: string): string {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return createdAt;
  return new Date(ms + DRAFT_TTL_DAYS * 86_400_000).toISOString();
}

function newWriterId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const random =
    cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID()
      : Math.random().toString(36).slice(2, 12);
  return `draft_writer_${random}`;
}

/** 本地草稿正文快照哈希：只包含影响语义的列，不含同步时间戳与归属。 */
function draftContentHash(row: Row): string {
  return sha256Hex(
    JSON.stringify([
      text(row['plan_id']),
      nullableText(row['base_version_id']),
      Number(row['version_no'] ?? 0),
      text(row['payload_json']),
      nullableText(row['issues_json']),
      nullableText(row['ai_reply']),
      nullableText(row['reply']),
      text(row['source_channel']),
      text(row['status']),
      text(row['created_at']),
      nullableText(row['adopted_version_id']),
    ]),
  );
}

function wireContentHash(record: PrivateDraftWireRecord): string {
  return draftContentHash({
    plan_id: record.planId,
    base_version_id: record.baseVersionId,
    version_no: record.versionNo,
    payload_json: record.payload ?? '',
    issues_json: record.issues,
    ai_reply: record.aiReply,
    reply: record.reply,
    source_channel: record.sourceChannel,
    status: record.status,
    created_at: record.createdAt,
    adopted_version_id: record.adoptedVersionId,
  });
}

function buildWireDocument(
  row: Row,
  updatedAt: string,
  writerId: string,
  baseSyncSeq: number,
): PrivateDraftWireDocument {
  const createdAt = text(row['created_at']);
  return {
    id: text(row['id']),
    planId: text(row['plan_id']),
    baseVersionId: nullableText(row['base_version_id']),
    versionNo: Number(row['version_no'] ?? 0),
    payload: text(row['payload_json']),
    issues: nullableText(row['issues_json']),
    sourceChannel: text(row['source_channel']),
    status: text(row['status']) as PrivateDraftSyncStatus,
    reply: nullableText(row['reply']),
    aiReply: nullableText(row['ai_reply']),
    createdAt,
    updatedAt,
    writerId,
    baseSyncSeq,
    expiresAt: nullableText(row['expires_at']) ?? defaultExpiresAt(createdAt),
    adoptedVersionId: nullableText(row['adopted_version_id']),
    revokedReason: null,
  };
}

function outcomeForAction(action: ReturnType<typeof classifySyncFailure>['action']): PrivateDraftSyncPassResult['outcome'] {
  switch (action) {
    case 'pause_needs_relogin':
      return 'needs_relogin';
    case 'blocked':
      return 'blocked';
    case 'cancelled':
      return 'cancelled';
    case 'idle':
      return 'idle';
    default:
      return 'backoff';
  }
}

function classifyThrown(error: unknown): ReturnType<typeof classifySyncFailure> {
  const candidate = error as { status?: unknown; code?: unknown; retryAfterMs?: unknown } | null;
  const status = typeof candidate?.status === 'number' ? candidate.status : null;
  const code = typeof candidate?.code === 'string' ? candidate.code : null;
  const network = code === 'NETWORK_UNAVAILABLE' || (status === null && (code === null || code === 'UNKNOWN'));
  return classifySyncFailure({
    status,
    code,
    network,
    retryAfterMs: typeof candidate?.retryAfterMs === 'number' ? candidate.retryAfterMs : null,
  });
}

function classifyResponse(response: SyncTransportResponse): ReturnType<typeof classifySyncFailure> {
  const info = readWireError(response.json);
  return classifySyncFailure({
    status: response.status,
    code: info.code,
    retryAfterMs: wireRetryAfterMs({ json: response.json, headers: response.headers }),
  });
}

interface LedgerWriteInput {
  draftId: string;
  accountId: string;
  planId: string;
  hash: string;
  updatedAt: string;
  writerId: string;
  serverSeq: number;
  now: string;
}

async function writeLedger(tx: SqliteExecutor, input: LedgerWriteInput): Promise<void> {
  await tx.execute(
    `INSERT INTO sync_private_drafts
       (draft_id, account_id, plan_id, last_content, last_updated_at, last_writer_id, server_seq, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (draft_id) DO UPDATE SET
       account_id = excluded.account_id,
       plan_id = excluded.plan_id,
       last_content = excluded.last_content,
       last_updated_at = excluded.last_updated_at,
       last_writer_id = excluded.last_writer_id,
       server_seq = excluded.server_seq,
       updated_at = excluded.updated_at`,
    [
      input.draftId,
      input.accountId,
      input.planId,
      input.hash,
      input.updatedAt,
      input.writerId,
      input.serverSeq,
      input.now,
    ],
  );
}

interface PendingPush {
  document: PrivateDraftWireDocument;
  hash: string;
}

async function ensureCursor(
  tx: SqliteExecutor,
  accountId: string,
  now: string,
): Promise<{ writerId: string; cursor: number }> {
  const rows = await tx.query<Row>('SELECT * FROM sync_private_draft_cursor WHERE id = 1');
  const existing = rows[0];
  if (!existing) {
    const writerId = newWriterId();
    await tx.execute(
      `INSERT INTO sync_private_draft_cursor (id, account_id, cursor, writer_id, updated_at)
       VALUES (1, ?, 0, ?, ?)`,
      [accountId, writerId, now],
    );
    return { writerId, cursor: 0 };
  }
  if (nullableText(existing['account_id']) !== accountId) {
    // 账号切换（罕见，正常解绑/重绑会清空同步表）：账本、游标与写入者标识从头开始，草稿归属不串号。
    const nextWriterId = newWriterId();
    await tx.execute('DELETE FROM sync_private_drafts', []);
    await tx.execute(
      'UPDATE sync_private_draft_cursor SET account_id = ?, cursor = 0, writer_id = ?, updated_at = ? WHERE id = 1',
      [accountId, nextWriterId, now],
    );
    return { writerId: nextWriterId, cursor: 0 };
  }
  const writerId = text(existing['writer_id']) || newWriterId();
  return { writerId, cursor: Number(existing['cursor'] ?? 0) };
}

/**
 * 推送前准备：认领无归属草稿、清理已消失草稿的账本、为发生变化的草稿推进时间戳。
 * 必须与写入草稿/账本处于同一事务，避免半写状态。
 */
async function preparePushBatch(
  tx: SqliteExecutor,
  accountId: string,
  now: string,
): Promise<{ writerId: string; pending: PendingPush[] }> {
  const { writerId } = await ensureCursor(tx, accountId, now);
  await tx.execute('DELETE FROM sync_private_drafts WHERE account_id = ? AND draft_id NOT IN (SELECT id FROM drafts)', [
    accountId,
  ]);
  const drafts = await tx.query<Row>('SELECT * FROM drafts ORDER BY created_at ASC, id ASC');
  const pending: PendingPush[] = [];
  for (const row of drafts) {
    const draftId = text(row['id']);
    let author = nullableText(row['author_account_id']);
    if (author === null) {
      await tx.execute('UPDATE drafts SET author_account_id = ? WHERE id = ? AND author_account_id IS NULL', [
        accountId,
        draftId,
      ]);
      author = accountId;
      row['author_account_id'] = accountId;
    }
    if (author !== accountId) continue;
    const status = text(row['status']);
    if (!isSyncStatus(status) || status === 'revoked') continue;
    const hash = draftContentHash(row);
    const ledgerRows = await tx.query<Row>('SELECT * FROM sync_private_drafts WHERE draft_id = ?', [draftId]);
    const ledger = ledgerRows[0];
    if (ledger && text(ledger['last_content']) === hash) continue;
    const localUpdatedAt = text(row['updated_at']) || text(row['created_at']);
    const baseSyncSeq = ledger ? Number(ledger['server_seq'] ?? 0) : 0;
    pending.push({ document: buildWireDocument(row, localUpdatedAt, writerId, baseSyncSeq), hash });
  }
  return { writerId, pending };
}

/** 把服务端拉取记录按 LWW 应用到本地；返回本地是否发生变化。 */
async function applyPulledRecord(
  tx: SqliteExecutor,
  record: PrivateDraftWireRecord,
  accountId: string,
  now: string,
): Promise<boolean> {
  if (!isSyncStatus(record.status)) return false;
  const existingRows = await tx.query<Row>('SELECT * FROM drafts WHERE id = ?', [record.id]);
  const existing = existingRows[0];
  if (record.status === 'revoked') {
    await tx.execute('DELETE FROM sync_private_drafts WHERE draft_id = ?', [record.id]);
    if (!existing) return false;
    await tx.execute('DELETE FROM drafts WHERE id = ?', [record.id]);
    return true;
  }
  if (record.payload === null) return false;
  if (existing) {
    const ledgerRows = await tx.query<Row>('SELECT * FROM sync_private_drafts WHERE draft_id = ?', [record.id]);
    const ledger = ledgerRows[0];
    const localStatus = text(existing['status']);
    const localUpdatedAt = text(existing['updated_at']) || text(existing['created_at']);
    const verdict = reconcilePrivateDraft(
      { status: record.status, updatedAt: record.updatedAt, writerId: record.writerId, syncSeq: record.syncSeq },
      {
        status: isSyncStatus(localStatus) ? localStatus : 'pending',
        updatedAt: localUpdatedAt,
        writerId: ledger ? text(ledger['last_writer_id']) : '',
        syncSeq: ledger ? Number(ledger['server_seq'] ?? 0) : 0,
      },
    );
    if (verdict !== 'apply') return false;
  }
  if (existing) {
    await tx.execute(
      `UPDATE drafts
          SET plan_id = ?, base_version_id = ?, version_no = ?, payload_json = ?, issues_json = ?, ai_reply = ?,
              reply = ?, source_channel = ?, status = ?, created_at = ?, updated_at = ?, expires_at = ?,
              adopted_version_id = ?, author_account_id = ?
        WHERE id = ?`,
      [
        record.planId,
        record.baseVersionId,
        record.versionNo,
        record.payload,
        record.issues,
        record.aiReply,
        record.reply,
        record.sourceChannel,
        record.status,
        record.createdAt,
        record.updatedAt,
        record.expiresAt,
        record.adoptedVersionId,
        accountId,
        record.id,
      ],
    );
  } else {
    await tx.execute(
      `INSERT INTO drafts (id, plan_id, base_version_id, version_no, payload_json, issues_json, ai_reply, reply,
         source_channel, status, created_at, updated_at, expires_at, adopted_version_id, author_account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.planId,
        record.baseVersionId,
        record.versionNo,
        record.payload,
        record.issues,
        record.aiReply,
        record.reply,
        record.sourceChannel,
        record.status,
        record.createdAt,
        record.updatedAt,
        record.expiresAt,
        record.adoptedVersionId,
        accountId,
      ],
    );
  }
  await writeLedger(tx, {
    draftId: record.id,
    accountId,
    planId: record.planId,
    hash: wireContentHash(record),
    updatedAt: record.updatedAt,
    writerId: record.writerId,
    serverSeq: record.syncSeq,
    now,
  });
  return true;
}

async function readCursor(driver: SqliteExecutor, accountId: string): Promise<number> {
  const rows = await driver.query<Row>('SELECT * FROM sync_private_draft_cursor WHERE id = 1');
  const row = rows[0];
  if (!row) return 0;
  if (nullableText(row['account_id']) !== accountId) return 0;
  return Number(row['cursor'] ?? 0);
}

/**
 * 执行一次私有草稿同步 pass：Push（本地变化）→ Pull（按游标增量拉取）。
 *
 * 失败不会抛出：返回与共享副本 pass 同形的 `failure`，由 syncPort 合并状态与提示。
 */
export async function runPrivateDraftSyncPass(deps: PrivateDraftSyncPassDeps): Promise<PrivateDraftSyncPassResult> {
  const { driver, transport, clock, accountId } = deps;
  const changed = new Set<string>();
  let pushed = 0;
  let pulled = 0;

  const fail = (
    classification: ReturnType<typeof classifySyncFailure>,
    nowIso: string,
  ): PrivateDraftSyncPassResult => ({
    outcome: outcomeForAction(classification.action),
    pushed,
    pulled,
    changedPlanIds: [...changed].sort(),
    failure: {
      code: classification.code,
      retryAfterAt: retryAfterAtFromMs(classification.retryAfterMs, nowIso),
    },
  });

  try {
    if (await isMaintenanceActive(driver)) {
      return { outcome: 'paused', pushed: 0, pulled: 0, changedPlanIds: [], failure: null };
    }
    const now = clock.nowIso();
    const send = (request: Omit<Parameters<SyncTransport['send']>[0], 'auth'>) =>
      transport.send({
        auth: 'device',
        timeoutMs: SYNC_DEFAULTS.requestTimeoutMs,
        maxResponseBytes: SYNC_DEFAULTS.maxResponseBytes,
        ...request,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });

    // 1. Push：认领与推进时间戳在同一事务内完成。
    const prepared = await driver.transaction(async (tx) => preparePushBatch(tx, accountId, now));
    const pending = prepared.pending;

    for (let offset = 0; offset < pending.length; offset += PUSH_BATCH_SIZE) {
      const batch = pending.slice(offset, offset + PUSH_BATCH_SIZE);
      const payload: PrivateDraftPushRequest = { drafts: batch.map((item) => item.document) };
      const response = await send({
        method: 'POST',
        path: SYNC_ENDPOINTS.privateDraftsPush,
        json: payload,
      });
      if (response.status < 200 || response.status >= 300) return fail(classifyResponse(response), now);
      const body = response.json as PrivateDraftPushResponse | undefined;
      const results = Array.isArray(body?.results) ? body.results : [];
      await driver.transaction(async (tx) => {
        for (const result of results) {
          if (!result || typeof result.id !== 'string') continue;
          const entry = batch.find((item) => item.document.id === result.id);
          if (!entry) continue;
          if (result.outcome === 'applied') {
            const updatedAt =
              typeof result.updatedAt === 'string' && result.updatedAt.length > 0
                ? result.updatedAt
                : entry.document.updatedAt;
            const serverSeq = typeof result.syncSeq === 'number' ? result.syncSeq : 0;
            await tx.execute('UPDATE drafts SET updated_at = ? WHERE id = ?', [updatedAt, result.id]);
            await writeLedger(tx, {
              draftId: result.id,
              accountId,
              planId: entry.document.planId,
              hash: entry.hash,
              updatedAt,
              writerId: entry.document.writerId,
              serverSeq,
              now,
            });
            pushed += 1;
          } else if (result.outcome === 'stale') {
            const staleSeq =
              typeof result.syncSeq === 'number' && Number.isSafeInteger(result.syncSeq) && result.syncSeq >= 0
                ? result.syncSeq
                : null;
            if (staleSeq !== null) {
              const updatedAt =
                typeof result.updatedAt === 'string' && result.updatedAt.length > 0
                  ? result.updatedAt
                  : entry.document.updatedAt;
              // 记录本次本地内容已尝试推送但被服务端更新版本压过：保留下一次拉取应用权威版本，
              // 同时避免旧内容每轮重复推送；server_seq 保持发送基线，让同序号比较可判定远端更新。
              await writeLedger(tx, {
                draftId: result.id,
                accountId,
                planId: entry.document.planId,
                hash: entry.hash,
                updatedAt,
                writerId: entry.document.writerId,
                serverSeq: entry.document.baseSyncSeq ?? 0,
                now,
              });
              const cursorRows = await tx.query<Row>('SELECT * FROM sync_private_draft_cursor WHERE id = 1');
              const cursorRow = cursorRows[0];
              if (cursorRow && nullableText(cursorRow['account_id']) === accountId && staleSeq > 0) {
                const currentCursor = Number(cursorRow['cursor'] ?? 0);
                if (currentCursor >= staleSeq) {
                  await tx.execute('UPDATE sync_private_draft_cursor SET cursor = ?, updated_at = ? WHERE id = 1', [
                    staleSeq - 1,
                    now,
                  ]);
                }
              }
            }
          } else if (result.outcome === 'rejected' && result.code !== 'plan_unavailable') {
            // 不可恢复的拒绝（内容非法、ID 归属他人等）：记下内容哈希避免每轮重发；
            // `plan_unavailable` 可能只是计划尚未同步到服务端，下一轮继续重试。
            await writeLedger(tx, {
              draftId: result.id,
              accountId,
              planId: entry.document.planId,
              hash: entry.hash,
              updatedAt: entry.document.updatedAt,
              writerId: entry.document.writerId,
              serverSeq: 0,
              now,
            });
          }
        }
      });
    }

    // 2. Pull：按账号内 sync_seq 游标分页，逐条 LWW 应用。
    let cursor = await readCursor(driver, accountId);
    let hasMore = true;
    for (let page = 0; hasMore && page < MAX_PULL_PAGES; page += 1) {
      const response = await send({
        method: 'GET',
        path: SYNC_ENDPOINTS.privateDraftsPull,
        query: { since: String(cursor), limit: String(PULL_PAGE_SIZE) },
      });
      if (response.status < 200 || response.status >= 300) return fail(classifyResponse(response), now);
      const body = response.json as Partial<PrivateDraftPullResponse> | undefined;
      const records: PrivateDraftWireRecord[] = Array.isArray(body?.drafts) ? body.drafts : [];
      const nextCursor = typeof body?.nextCursor === 'number' ? body.nextCursor : cursor;
      const pageChanged = await driver.transaction(async (tx) => {
        const pagePlans = new Set<string>();
        for (const record of records) {
          const applied = await applyPulledRecord(tx, record, accountId, now);
          if (applied) {
            pulled += 1;
            pagePlans.add(record.planId);
          }
        }
        await tx.execute(
          `INSERT INTO sync_private_draft_cursor (id, account_id, cursor, writer_id, updated_at)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET account_id = excluded.account_id, cursor = excluded.cursor, updated_at = excluded.updated_at`,
          [accountId, nextCursor, prepared.writerId, now],
        );
        return [...pagePlans];
      });
      for (const planId of pageChanged) changed.add(planId);
      const advanced = nextCursor !== cursor;
      cursor = nextCursor;
      hasMore = body?.hasMore === true && records.length > 0 && advanced;
    }

    const outcome: PrivateDraftSyncPassResult['outcome'] =
      pulled > 0 ? 'pulled' : pushed > 0 ? 'pushed' : 'idle';
    return { outcome, pushed, pulled, changedPlanIds: [...changed].sort(), failure: null };
  } catch (error) {
    return fail(classifyThrown(error), clock.nowIso());
  }
}
