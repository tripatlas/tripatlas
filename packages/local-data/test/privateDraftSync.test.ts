import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SYNC_ENDPOINTS } from '@tripatlas/core';
import type { PrivateDraftPushRequest, PrivateDraftPushResponse, PrivateDraftWireRecord } from '@tripatlas/sync';
import { afterEach, describe, expect, it } from 'vitest';

import { sha256Hex } from '@tripatlas/core/contract';
import { LOCAL_MIGRATIONS, migrate, runPrivateDraftSyncPass } from '../src/index.js';
import type { SqliteDriver } from '../src/driver.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { createSequenceClock, FakeSyncServerTransport } from './support/syncDoubles.js';

type Row = Record<string, unknown>;

const PUSH_PATH = SYNC_ENDPOINTS.privateDraftsPush;
const PULL_PATH = SYNC_ENDPOINTS.privateDraftsPull;

const drivers: SqliteDriver[] = [];
const dirs: string[] = [];

async function openDriver(): Promise<SqliteDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-private-drafts-'));
  dirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  return driver;
}

async function insertDraft(
  driver: SqliteDriver,
  input: {
    id: string;
    planId?: string;
    status?: string;
    createdAt?: string;
    updatedAt?: string;
    author?: string | null;
    payload?: string;
  },
): Promise<void> {
  const createdAt = input.createdAt ?? '2026-02-01T00:00:00.000Z';
  await driver.execute(
    `INSERT INTO drafts (id, plan_id, base_version_id, version_no, payload_json, issues_json, ai_reply,
       source_channel, status, created_at, adopted_version_id, updated_at, author_account_id)
     VALUES (?, ?, NULL, 0, ?, NULL, NULL, 'manual', ?, ?, NULL, ?, ?)`,
    [
      input.id,
      input.planId ?? 'plan-1',
      input.payload ?? JSON.stringify({ title: input.id }),
      input.status ?? 'pending',
      createdAt,
      input.updatedAt ?? createdAt,
      input.author ?? null,
    ],
  );
}

function wireRecord(overrides: Partial<PrivateDraftWireRecord> & { id: string }): PrivateDraftWireRecord {
  const { id, ...rest } = overrides;
  return {
    id,
    planId: 'plan-1',
    baseVersionId: null,
    versionNo: 0,
    payload: JSON.stringify({ title: `远程 ${overrides.id}` }),
    issues: null,
    sourceChannel: 'manual',
    status: 'pending',
    reply: null,
    aiReply: null,
    createdAt: '2026-03-05T00:00:00.000Z',
    updatedAt: '2026-03-05T00:00:00.000Z',
    writerId: 'remote-writer',
    expiresAt: '2026-04-04T00:00:00.000Z',
    adoptedVersionId: null,
    revokedReason: null,
    syncSeq: 10,
    ...rest,
  };
}

function contentHash(record: PrivateDraftWireRecord): string {
  return sha256Hex(
    JSON.stringify([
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
      record.adoptedVersionId,
    ]),
  );
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    await driver.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('私有草稿同步通道', () => {
  it('认领无归属草稿、推送并写账本，第二轮空转不重复推送', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock('2026-03-01T00:00:00.000Z', 1_000);
    const pushed: PrivateDraftPushRequest[] = [];
    const serverUpdatedAt = '2026-03-01T00:00:05.000Z';
    transport.onPost(PUSH_PATH, (request) => {
      const body = request.json as PrivateDraftPushRequest;
      pushed.push(body);
      const json: PrivateDraftPushResponse = {
        results: body.drafts.map((draft, index) => ({
          id: draft.id,
          outcome: 'applied',
          syncSeq: index + 1,
          updatedAt: serverUpdatedAt,
        })),
      };
      return { status: 200, json };
    });
    await insertDraft(driver, { id: 'dr_claim' });

    const first = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(first.failure).toBeNull();
    expect(first.outcome).toBe('pushed');
    expect(first.pushed).toBe(1);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.drafts).toHaveLength(1);
    const doc = pushed[0]!.drafts[0]!;
    expect(doc.id).toBe('dr_claim');
    expect(doc.updatedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(doc.baseSyncSeq).toBe(0);
    expect(doc.expiresAt).toBe('2026-03-03T00:00:00.000Z');

    const drafts = await driver.query<Row>('SELECT author_account_id, updated_at FROM drafts WHERE id = ?', ['dr_claim']);
    expect(drafts[0]?.['author_account_id']).toBe('acc-1');
    expect(drafts[0]?.['updated_at']).toBe(serverUpdatedAt);

    const ledger = await driver.query<Row>('SELECT * FROM sync_private_drafts WHERE draft_id = ?', ['dr_claim']);
    expect(ledger[0]?.['account_id']).toBe('acc-1');
    expect(ledger[0]?.['last_writer_id']).toBe(doc.writerId);
    expect(ledger[0]?.['server_seq']).toBe(1);
    expect(ledger[0]?.['last_updated_at']).toBe(serverUpdatedAt);

    const cursor = await driver.query<Row>('SELECT * FROM sync_private_draft_cursor WHERE id = 1');
    expect(cursor[0]?.['writer_id']).toBe(doc.writerId);

    const second = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(second.failure).toBeNull();
    expect(second.outcome).toBe('idle');
    expect(transport.count('POST', PUSH_PATH)).toBe(1);
  });

  it('拉取新草稿写入本地并推进游标，较旧的远端版本不覆盖本地', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock('2026-03-10T00:00:00.000Z', 1_000);
    const remote = wireRecord({ id: 'dr_remote', syncSeq: 7, updatedAt: '2026-03-05T00:00:00.000Z' });
    transport.onGet(PULL_PATH, () => ({
      status: 200,
      json: { drafts: [remote], nextCursor: 7, hasMore: false },
    }));

    const first = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(first.failure).toBeNull();
    expect(first.outcome).toBe('pulled');
    expect(first.pulled).toBe(1);
    expect(first.changedPlanIds).toEqual(['plan-1']);

    const local = await driver.query<Row>('SELECT * FROM drafts WHERE id = ?', ['dr_remote']);
    expect(local[0]?.['author_account_id']).toBe('acc-1');
    expect(local[0]?.['payload_json']).toBe(remote.payload);
    expect(local[0]?.['updated_at']).toBe(remote.updatedAt);
    expect(local[0]?.['expires_at']).toBe(remote.expiresAt);

    const cursor = await driver.query<Row>('SELECT cursor FROM sync_private_draft_cursor WHERE id = 1');
    expect(cursor[0]?.['cursor']).toBe(7);
    const ledger = await driver.query<Row>('SELECT * FROM sync_private_drafts WHERE draft_id = ?', ['dr_remote']);
    expect(ledger[0]?.['last_content']).toBe(contentHash(remote));
    expect(ledger[0]?.['server_seq']).toBe(7);
    expect(ledger[0]?.['last_writer_id']).toBe('remote-writer');

    // 本地在更新时间更晚的版本之后被编辑：较旧的远端草稿不能覆盖本地内容。
    await driver.execute('UPDATE drafts SET updated_at = ?, payload_json = ? WHERE id = ?', [
      '2026-03-12T00:00:00.000Z',
      JSON.stringify({ title: '本地修改' }),
      'dr_remote',
    ]);
    const remoteAgain = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(remoteAgain.failure).toBeNull();
    const kept = await driver.query<Row>('SELECT payload_json FROM drafts WHERE id = ?', ['dr_remote']);
    expect(kept[0]?.['payload_json']).toBe(JSON.stringify({ title: '本地修改' }));

    // 服务端序号更高时即使服务端时间更旧，也必须覆盖本地。
    const newerRemote = wireRecord({
      id: 'dr_remote',
      syncSeq: 8,
      updatedAt: '2026-03-01T00:00:00.000Z',
      payload: JSON.stringify({ title: '远端新序号' }),
    });
    transport.onGet(PULL_PATH, () => ({
      status: 200,
      json: { drafts: [newerRemote], nextCursor: 8, hasMore: false },
    }));
    const replaced = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(replaced.failure).toBeNull();
    expect(replaced.pulled).toBe(1);
    const replacedRow = await driver.query<Row>('SELECT payload_json, updated_at FROM drafts WHERE id = ?', ['dr_remote']);
    expect(replacedRow[0]?.['payload_json']).toBe(JSON.stringify({ title: '远端新序号' }));
    expect(replacedRow[0]?.['updated_at']).toBe('2026-03-01T00:00:00.000Z');
    const replacedLedger = await driver.query<Row>('SELECT server_seq FROM sync_private_drafts WHERE draft_id = ?', ['dr_remote']);
    expect(replacedLedger[0]?.['server_seq']).toBe(8);
    const replacedCursor = await driver.query<Row>('SELECT cursor FROM sync_private_draft_cursor WHERE id = 1');
    expect(replacedCursor[0]?.['cursor']).toBe(8);
  });

  it('拉取撤回墓碑时删除本地草稿与账本并上报计划变更', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock();
    await insertDraft(driver, { id: 'dr_revoked', author: 'acc-1', updatedAt: '2026-03-08T00:00:00.000Z' });
    await driver.execute(
      `INSERT INTO sync_private_drafts (draft_id, account_id, plan_id, last_content, last_updated_at, last_writer_id, server_seq, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['dr_revoked', 'acc-1', 'plan-1', 'old-hash', '2026-03-01T00:00:00.000Z', 'local-writer', 3, '2026-03-01T00:00:00.000Z'],
    );
    const revoked = wireRecord({
      id: 'dr_revoked',
      status: 'revoked',
      payload: null,
      issues: null,
      adoptedVersionId: null,
      revokedReason: 'plan_purged',
      updatedAt: '2026-03-09T00:00:00.000Z',
      syncSeq: 9,
    });
    transport.onGet(PULL_PATH, () => ({
      status: 200,
      json: { drafts: [revoked], nextCursor: 9, hasMore: false },
    }));

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(result.failure).toBeNull();
    expect(result.pulled).toBe(1);
    expect(result.changedPlanIds).toEqual(['plan-1']);
    expect(await driver.query('SELECT 1 FROM drafts WHERE id = ?', ['dr_revoked'])).toHaveLength(0);
    expect(await driver.query('SELECT 1 FROM sync_private_drafts WHERE draft_id = ?', ['dr_revoked'])).toHaveLength(0);
  });

  it('其他账号归属的草稿不认领也不推送', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock();
    await insertDraft(driver, { id: 'dr_other', author: 'acc-old' });

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-new' });
    expect(result.failure).toBeNull();
    expect(result.outcome).toBe('idle');
    expect(result.pushed).toBe(0);
    expect(transport.count('POST', PUSH_PATH)).toBe(0);
    const rows = await driver.query<Row>('SELECT author_account_id, updated_at FROM drafts WHERE id = ?', ['dr_other']);
    expect(rows[0]?.['author_account_id']).toBe('acc-old');
    expect(rows[0]?.['updated_at']).toBe('2026-02-01T00:00:00.000Z');
  });

  it('计划暂不可用时下轮重试，成功后写账本', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock('2026-03-01T00:00:00.000Z', 5_000);
    let calls = 0;
    transport.onPost(PUSH_PATH, (request) => {
      calls += 1;
      const body = request.json as PrivateDraftPushRequest;
      const json: PrivateDraftPushResponse =
        calls === 1
          ? { results: body.drafts.map((draft) => ({ id: draft.id, outcome: 'rejected', code: 'plan_unavailable' })) }
          : { results: body.drafts.map((draft) => ({ id: draft.id, outcome: 'applied', syncSeq: 4 })) };
      return { status: 200, json };
    });
    await insertDraft(driver, { id: 'dr_retry' });

    const first = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(first.pushed).toBe(0);
    expect(await driver.query('SELECT 1 FROM sync_private_drafts WHERE draft_id = ?', ['dr_retry'])).toHaveLength(0);

    const second = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(second.failure).toBeNull();
    expect(second.pushed).toBe(1);
    expect(transport.count('POST', PUSH_PATH)).toBe(2);
    const ledger = await driver.query<Row>('SELECT server_seq FROM sync_private_drafts WHERE draft_id = ?', ['dr_retry']);
    expect(ledger[0]?.['server_seq']).toBe(4);
  });

  it('切换账号时重置游标与账本，只认领无归属草稿', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock();
    await insertDraft(driver, { id: 'dr_old_author', author: 'acc-old' });
    await insertDraft(driver, { id: 'dr_free' });
    await driver.execute(
      `INSERT INTO sync_private_drafts (draft_id, account_id, plan_id, last_content, last_updated_at, last_writer_id, server_seq, updated_at)
       VALUES ('dr_old_author', 'acc-old', 'plan-1', 'old', '2026-01-01T00:00:00.000Z', 'w-old', 50, '2026-01-01T00:00:00.000Z')`,
    );
    await driver.execute(
      `INSERT INTO sync_private_draft_cursor (id, account_id, cursor, writer_id, updated_at)
       VALUES (1, 'acc-old', 50, 'w-old', '2026-01-01T00:00:00.000Z')`,
    );
    const pushedIds: string[] = [];
    transport.onPost(PUSH_PATH, (request) => {
      const body = request.json as PrivateDraftPushRequest;
      pushedIds.push(...body.drafts.map((draft) => draft.id));
      return { status: 200, json: { results: body.drafts.map((draft) => ({ id: draft.id, outcome: 'stale' as const })) } };
    });

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-new' });
    expect(result.failure).toBeNull();
    expect(pushedIds).toEqual(['dr_free']);

    const oldAuthored = await driver.query<Row>('SELECT author_account_id FROM drafts WHERE id = ?', ['dr_old_author']);
    expect(oldAuthored[0]?.['author_account_id']).toBe('acc-old');
    const free = await driver.query<Row>('SELECT author_account_id FROM drafts WHERE id = ?', ['dr_free']);
    expect(free[0]?.['author_account_id']).toBe('acc-new');

    const ledger = await driver.query<Row>('SELECT draft_id, account_id FROM sync_private_drafts');
    expect(ledger).toEqual([]);
    const cursor = await driver.query<Row>('SELECT account_id, cursor, writer_id FROM sync_private_draft_cursor WHERE id = 1');
    expect(cursor[0]?.['account_id']).toBe('acc-new');
    expect(cursor[0]?.['cursor']).toBe(0);
    expect(cursor[0]?.['writer_id']).not.toBe('w-old');
  });

  it('拉取分页按 hasMore 继续请求并逐页推进游标', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock();
    const firstPage = wireRecord({ id: 'dr_page_1', syncSeq: 1, updatedAt: '2026-03-01T00:00:00.000Z' });
    const secondPage = wireRecord({ id: 'dr_page_2', syncSeq: 2, updatedAt: '2026-03-02T00:00:00.000Z' });
    transport.onGet(PULL_PATH, (request) => {
      const since = Number(request.query?.['since'] ?? 0);
      if (since === 0) {
        return { status: 200, json: { drafts: [firstPage], nextCursor: 1, hasMore: true } };
      }
      return { status: 200, json: { drafts: [secondPage], nextCursor: 2, hasMore: false } };
    });

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(result.failure).toBeNull();
    expect(result.pulled).toBe(2);
    expect(transport.count('GET', PULL_PATH)).toBe(2);
    const cursor = await driver.query<Row>('SELECT cursor FROM sync_private_draft_cursor WHERE id = 1');
    expect(cursor[0]?.['cursor']).toBe(2);
    const ids = await driver.query<Row>('SELECT id FROM drafts ORDER BY id ASC');
    expect(ids.map((row) => row['id'])).toEqual(['dr_page_1', 'dr_page_2']);
  });

  it('推送 stale 返回服务端序号与时间时等待拉取权威版本并回退游标', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = createSequenceClock('2026-03-02T00:00:00.000Z', 1_000);
    const pushed: PrivateDraftPushRequest[] = [];
    transport.onPost(PUSH_PATH, (request) => {
      pushed.push(request.json as PrivateDraftPushRequest);
      return {
        status: 200,
        json: {
          results: [
            {
              id: 'dr_stale',
              outcome: 'stale',
              syncSeq: 5,
              updatedAt: '2026-03-02T00:00:00.000Z',
            },
          ],
        },
      };
    });
    const sinceValues: number[] = [];
    const remote = wireRecord({
      id: 'dr_stale',
      syncSeq: 5,
      payload: JSON.stringify({ title: '服务端权威' }),
      updatedAt: '2026-03-02T00:00:00.000Z',
      writerId: 'remote-writer',
    });
    transport.onGet(PULL_PATH, (request) => {
      const since = Number(request.query?.['since'] ?? 0);
      sinceValues.push(since);
      return { status: 200, json: { drafts: [remote], nextCursor: 5, hasMore: false } };
    });
    await insertDraft(driver, { id: 'dr_stale' });
    await driver.execute(
      `INSERT INTO sync_private_draft_cursor (id, account_id, cursor, writer_id, updated_at)
       VALUES (1, 'acc-1', 10, 'writer-old', '2026-03-01T00:00:00.000Z')`,
    );

    const first = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(first.failure).toBeNull();
    expect(first.outcome).toBe('pulled');
    expect(first.pushed).toBe(0);
    expect(first.pulled).toBe(1);
    expect(first.changedPlanIds).toEqual(['plan-1']);
    expect(pushed[0]?.drafts[0]?.baseSyncSeq).toBe(0);
    expect(sinceValues).toEqual([4]);
    const local = await driver.query<Row>('SELECT payload_json, updated_at FROM drafts WHERE id = ?', ['dr_stale']);
    expect(local[0]?.['payload_json']).toBe(remote.payload);
    expect(local[0]?.['updated_at']).toBe(remote.updatedAt);
    const ledger = await driver.query<Row>('SELECT server_seq FROM sync_private_drafts WHERE draft_id = ?', ['dr_stale']);
    expect(ledger[0]?.['server_seq']).toBe(5);
    const cursor = await driver.query<Row>('SELECT cursor FROM sync_private_draft_cursor WHERE id = 1');
    expect(cursor[0]?.['cursor']).toBe(5);

    const second = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(second.failure).toBeNull();
    expect(second.outcome).toBe('idle');
    expect(second.pulled).toBe(0);
    expect(transport.count('POST', PUSH_PATH)).toBe(1);
    expect(sinceValues).toEqual([4, 5]);
  });

  it('429 Retry-After 转为 retryAfterAt 交给调度', async () => {
    const driver = await openDriver();
    const transport = new FakeSyncServerTransport();
    const clock = { nowIso: () => '2026-03-01T00:00:00.000Z' };
    transport.onPost(PUSH_PATH, () => ({
      status: 429,
      headers: { 'Retry-After': '2' },
      json: { error: { code: 'RATE_LIMITED', message: '限流' } },
    }));
    await insertDraft(driver, { id: 'dr_rate_limited' });

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(result.outcome).toBe('backoff');
    expect(result.failure).toEqual({
      code: 'RATE_LIMITED',
      retryAfterAt: '2026-03-01T00:00:02.000Z',
    });
  });

  it('抛出带 retryAfterMs 的失败时也换算 retryAfterAt', async () => {
    const driver = await openDriver();
    const clock = { nowIso: () => '2026-03-01T00:00:00.000Z' };
    const transport = {
      async send() {
        throw Object.assign(new Error('限流'), { status: 429, code: 'RATE_LIMITED', retryAfterMs: 1500 });
      },
    };
    await insertDraft(driver, { id: 'dr_retry_after_error' });

    const result = await runPrivateDraftSyncPass({ driver, transport, clock, accountId: 'acc-1' });
    expect(result.outcome).toBe('backoff');
    expect(result.failure).toEqual({
      code: 'RATE_LIMITED',
      retryAfterAt: '2026-03-01T00:00:01.500Z',
    });
  });
});
