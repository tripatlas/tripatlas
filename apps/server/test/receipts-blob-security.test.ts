/**
 * 票据/同步附件共享 blob 引用判断与 participant 票据/付款人越权回归。
 */
import { existsSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/logger.js';
import {
  blobPath,
  blobRootForDataDir,
  sha256HexOfBytes,
  writeBlobBytes,
} from '../src/blob/store.js';
import { sweepExpiredRecycleBin } from '../src/modules/plans/recycleBin.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { seedBoundPlan } from './helpers/boundPlan.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const DAY_MS = 24 * 60 * 60 * 1000;

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

async function setup(): Promise<{
  harness: Harness;
  owner: { token: string; userId: string };
  planId: string;
  ownerMemberId: string;
}> {
  const harness = await createHarness();
  harnesses.push(harness);
  const owner = await registerUser(harness, 'receipt-blob-owner@example.com', 'password-123', '拥有者');
  const plan = await createPlan(harness, owner.token, '票据 Blob 安全计划');
  return { harness, owner, planId: plan.planId, ownerMemberId: plan.ownerMemberId };
}

async function createExpense(
  harness: Harness,
  token: string,
  planId: string,
  payerId: string,
  participants = [payerId],
): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/expenses`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      occurred_on: '2031-05-01',
      category: '餐饮',
      payment_method: '现金',
      payer_id: payerId,
      amount: 1500,
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants,
    });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String(response.body['id']);
}

async function uploadReceipt(
  harness: Harness,
  token: string,
  planId: string,
  expenseId?: string,
): Promise<{ status: number; body: unknown }> {
  const request = harness
    .request()
    .post(`/api/plans/${planId}/receipts`)
    .set('Authorization', `Bearer ${token}`);
  if (expenseId !== undefined) request.field('expense_id', expenseId);
  const response = await request.attach('files', PNG_BYTES, { filename: 'shared.png', contentType: 'image/png' });
  return { status: response.status, body: response.body };
}

async function seedSyncReference(
  harness: Harness,
  input: { userId: string; planId: string; libraryId: string },
): Promise<{ sha256: string; path: string }> {
  const blobRoot = blobRootForDataDir(harness.config.dataDir);
  const written = writeBlobBytes(blobRoot, new Uint8Array(PNG_BYTES));
  const now = new Date().toISOString();
  await harness.db.exec(
    `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
     VALUES (?, ?, 'image/png', ?, ?, ?)`,
    [written.sha256, written.byteSize, `blob:${written.sha256}`, input.userId, now],
  );
  await harness.db.exec(
    `INSERT INTO sync_blob_uploads (library_id, sha256, byte_size, mime_type, uploaded_by_user_id, created_at)
     VALUES (?, ?, ?, 'image/png', ?, ?)`,
    [input.libraryId, written.sha256, written.byteSize, input.userId, now],
  );
  await harness.db.exec(
    `INSERT INTO sync_blob_refs (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
     VALUES (?, ?, ?, ?, 'att_shared', 'exp_shared', ?)`,
    [
      `${input.planId}:att_shared:${written.sha256}`,
      written.sha256,
      input.libraryId,
      input.planId,
      now,
    ],
  );
  return { sha256: written.sha256, path: written.path };
}

describe('票据与同步附件共享 blob 引用', () => {
  it('上传失败清理不会删除仍被同步附件引用的共享 blob', async () => {
    const { harness, owner, planId, ownerMemberId } = await setup();
    const unboundPlan = await createPlan(harness, owner.token, '失败上传计划');
    const seeded = await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);
    const shared = await seedSyncReference(harness, {
      userId: owner.userId,
      planId,
      libraryId: seeded.libraryId,
    });

    const failed = await harness
      .request()
      .post(`/api/plans/${unboundPlan.planId}/receipts`)
      .set('Authorization', `Bearer ${owner.token}`)
      .field('expense_id', 'exp-missing')
      .attach('files', PNG_BYTES, { filename: 'collision.png', contentType: 'image/png' });
    expect(failed.status, JSON.stringify(failed.body)).toBe(404);
    expect(existsSync(shared.path)).toBe(true);
    const blobRow = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_blob_refs WHERE sha256 = ?',
      [shared.sha256],
    );
    expect(Number(blobRow.rows[0]?.count)).toBe(1);
  });

  it('彻底清除已绑定计划不删除仍被其他计划票据引用的共享 blob', async () => {
    const { harness, owner, planId, ownerMemberId } = await setup();
    const otherPlan = await createPlan(harness, owner.token, '票据引用计划');
    const expenseId = await createExpense(harness, owner.token, otherPlan.planId, otherPlan.ownerMemberId);
    const seeded = await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);
    const shared = await seedSyncReference(harness, {
      userId: owner.userId,
      planId,
      libraryId: seeded.libraryId,
    });

    const uploaded = await uploadReceipt(harness, owner.token, otherPlan.planId, expenseId);
    expect(uploaded.status).toBe(201);
    const receiptId = String((uploaded.body as Array<{ id: string }>)[0]?.id);

    const purge = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(purge.status, JSON.stringify(purge.body)).toBe(200);
    expect(Number(purge.body['released_blobs'])).toBe(0);
    expect(existsSync(shared.path)).toBe(true);

    const download = await harness
      .request()
      .get(`/api/receipts/${receiptId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(download.status).toBe(200);
    expect(bytesOf(download.body)).toEqual(PNG_BYTES);
  });

  it('回收站过期清除后回收仅被该计划票据引用的孤儿 blob', async () => {
    const { harness, owner, planId, ownerMemberId } = await setup();
    const expenseId = await createExpense(harness, owner.token, planId, ownerMemberId);
    const uploaded = await uploadReceipt(harness, owner.token, planId, expenseId);
    expect(uploaded.status).toBe(201);
    const sha256 = sha256HexOfBytes(new Uint8Array(PNG_BYTES));
    const path = blobPath(blobRootForDataDir(harness.config.dataDir), sha256);
    expect(existsSync(path)).toBe(true);

    const deleted = await harness
      .request()
      .delete(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect([200, 204]).toContain(deleted.status);
    const oldDeletedAt = new Date(Date.now() - 31 * DAY_MS).toISOString();
    await harness.db.exec('UPDATE plans SET deleted_at = ? WHERE id = ?', [oldDeletedAt, planId]);

    const report = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger: createLogger({ level: 'error', format: 'json' }) },
      { now: new Date().toISOString() },
    );
    expect(report.purged).toBe(1);
    expect(report.plans[0]).toMatchObject({ plan_id: planId, outcome: 'purged', released_blobs: 1 });
    expect(existsSync(path)).toBe(false);
    const remaining = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM receipts WHERE plan_id = ?',
      [planId],
    );
    expect(Number(remaining.rows[0]?.count)).toBe(0);
  });
});

describe('participant 票据与付款人权限', () => {
  let harness: Harness;
  let owner: { token: string; userId: string };
  let participant: { token: string; userId: string };
  let planId: string;
  let ownerMemberId: string;
  let participantMemberId: string;

  async function setupParticipants(): Promise<void> {
    const base = await setup();
    harness = base.harness;
    owner = base.owner;
    planId = base.planId;
    ownerMemberId = base.ownerMemberId;
    participant = await registerUser(
      harness,
      'receipt-participant@example.com',
      'password-123',
      '同行成员',
    );
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accepted = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${participant.token}`)
      .send({ display_name: '同行成员' });
    expect(accepted.status).toBe(200);
    participantMemberId = String(accepted.body['id']);
  }

  it('participant 不能给他人付款的账单上传票据，但可给本人付款账单上传', async () => {
    await setupParticipants();
    const ownerExpenseId = await createExpense(harness, owner.token, planId, ownerMemberId);
    const denied = await uploadReceipt(harness, participant.token, planId, ownerExpenseId);
    expect(denied.status).toBe(403);
    const receiptRows = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM receipts WHERE plan_id = ? AND expense_id = ?',
      [planId, ownerExpenseId],
    );
    expect(Number(receiptRows.rows[0]?.count)).toBe(0);

    const ownExpenseId = await createExpense(harness, participant.token, planId, participantMemberId);
    const allowed = await uploadReceipt(harness, participant.token, planId, ownExpenseId);
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect((allowed.body as Array<{ id: string }>)[0]?.id).toBeTruthy();
  });

  it('凭证随完整账单明细授权：只参与不返凭证编号也不能直读，本人付款与管理角色仍可读', async () => {
    await setupParticipants();
    const ownerExpense = await createExpense(harness, owner.token, planId, ownerMemberId, [ownerMemberId, participantMemberId]);
    const ownExpense = await createExpense(harness, participant.token, planId, participantMemberId, [ownerMemberId, participantMemberId]);
    async function upload(token: string, expenseId?: string): Promise<string> {
      const result = await uploadReceipt(harness, token, planId, expenseId);
      expect(result.status).toBe(201);
      const [receipt] = result.body as { id: string; expense_id: string | null }[];
      expect(receipt?.expense_id).toBe(expenseId ?? null);
      return receipt!.id;
    }
    const ownerReceipt = await upload(owner.token, ownerExpense);
    const ownReceipt = await upload(participant.token, ownExpense);
    const unattached = await upload(owner.token);
    expect((await uploadReceipt(harness, participant.token, planId)).status).toBe(403);

    const listed = await harness.request().get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${participant.token}`).expect(200);
    expect(listed.body).toHaveLength(2);
    expect(listed.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownerExpense, receipts: [], shares: { [participantMemberId]: 750 } }),
      expect.objectContaining({ id: ownExpense, receipts: [ownReceipt], shares: { [ownerMemberId]: 750, [participantMemberId]: 750 } }),
    ]));
    const read = (token: string, id: string) => harness.request().get(`/api/receipts/${id}`).set('Authorization', `Bearer ${token}`);
    await read(participant.token, ownerReceipt).expect(403);
    await read(participant.token, unattached).expect(403);
    expect(bytesOf((await read(participant.token, ownReceipt).expect(200)).body)).toEqual(PNG_BYTES);
    for (const id of [ownerReceipt, ownReceipt, unattached]) {
      expect(bytesOf((await read(owner.token, id).expect(200)).body)).toEqual(PNG_BYTES);
    }

    await harness.request().patch(`/api/plans/${planId}/expenses/${ownExpense}`)
      .set('Authorization', `Bearer ${owner.token}`).send({ payer_id: ownerMemberId }).expect(200);
    await read(participant.token, ownReceipt).expect(403);
    await harness.request().patch(`/api/plans/${planId}/members/${participantMemberId}`)
      .set('Authorization', `Bearer ${owner.token}`).send({ role: 'admin' }).expect(200);
    await read(participant.token, ownerReceipt).expect(200);
    await read(participant.token, unattached).expect(200);
  });

  it('participant 不能把账单 payer_id 改成别人，owner 仍可正常修改', async () => {
    await setupParticipants();
    const ownExpenseId = await createExpense(harness, participant.token, planId, participantMemberId);
    const detail = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${participant.token}`);
    const ownRow = (detail.body as Array<{ id: string; revision: number }>).find(
      (row) => row.id === ownExpenseId,
    );
    expect(ownRow).toBeDefined();

    const hijack = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${ownExpenseId}`)
      .set('Authorization', `Bearer ${participant.token}`)
      .send({ payer_id: ownerMemberId, revision: ownRow?.revision });
    expect(hijack.status).toBe(403);
    const rows = await harness.db.query<{ payer_id: string }>(
      'SELECT payer_id FROM expenses WHERE id = ?',
      [ownExpenseId],
    );
    expect(rows.rows[0]?.payer_id).toBe(participantMemberId);

    const ownNote = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${ownExpenseId}`)
      .set('Authorization', `Bearer ${participant.token}`)
      .send({ note: '本人付款账单可改备注', revision: ownRow?.revision });
    expect(ownNote.status).toBe(200);

    const ownerExpenseId = await createExpense(harness, owner.token, planId, ownerMemberId);
    const ownerDetail = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${owner.token}`);
    const ownerRow = (ownerDetail.body as Array<{ id: string; revision: number }>).find(
      (row) => row.id === ownerExpenseId,
    );
    const ownerPatch = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${ownerExpenseId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payer_id: participantMemberId, revision: ownerRow?.revision });
    expect(ownerPatch.status).toBe(200);
    expect(ownerPatch.body['payer_id']).toBe(participantMemberId);
  });
});

function bytesOf(body: unknown): Buffer {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'object' && body !== null && 'data' in body) {
    return bytesOf((body as { data: unknown }).data);
  }
  return Buffer.alloc(0);
}
