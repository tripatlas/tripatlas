/**
 * 票据上传/下载与分享访问计数、密码锁定的行为用例。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('票据上传、下载与分享访问控制', () => {
  let harness: Harness;
  let ownerToken: string;
  let outsiderToken: string;
  let planId: string;
  let ownerMemberId: string;
  let expenseId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'receipt-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const outsider = await registerUser(harness, 'receipt-outsider@example.com', 'password-123', '局外人');
    outsiderToken = outsider.token;
    const plan = await createPlan(harness, ownerToken, '票据测试计划');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;
    const expense = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-04-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: ownerMemberId,
        amount: 1500,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expenseId = String(expense.body['id']);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const uploadsDir = () => join(harness.dir, 'uploads');
  const uploadedFiles = () => (existsSync(uploadsDir()) ? readdirSync(uploadsDir()) : []);

  it('一次上传多张返回完整数组，并同步更新账单票据列表与 revision', async () => {
    const before = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const beforeRow = (before.body as Array<Record<string, unknown>>).find((row) => row['id'] === expenseId);

    const response = await harness
      .request()
      .post(`/api/plans/${planId}/receipts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('expense_id', expenseId)
      .attach('files', PNG_BYTES, { filename: 'a.png', contentType: 'image/png' })
      .attach('files', PNG_BYTES, { filename: 'b.png', contentType: 'image/png' });
    expect(response.status).toBe(201);
    const created = response.body as Array<{ id: string; url: string }>;
    expect(Array.isArray(created)).toBe(true);
    expect(created).toHaveLength(2);

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const afterRow = (after.body as Array<Record<string, unknown>>).find((row) => row['id'] === expenseId);
    expect(afterRow?.['receipts']).toEqual([created[0]?.id, created[1]?.id]);
    expect(Number(afterRow?.['revision'])).toBe(Number(beforeRow?.['revision']) + 1);
  });

  it('下载要求登录且仅计划成员可读，响应带 nosniff', async () => {
    const list = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const row = (list.body as Array<Record<string, unknown>>).find((item) => item['id'] === expenseId);
    const receiptId = (row?.['receipts'] as string[])[0];

    const anonymous = await harness.request().get(`/api/receipts/${receiptId}`);
    expect(anonymous.status).toBe(401);
    const outsider = await harness
      .request()
      .get(`/api/receipts/${receiptId}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsider.status).toBe(403);
    const owner = await harness
      .request()
      .get(`/api/receipts/${receiptId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(owner.status).toBe(200);
    expect(owner.headers['x-content-type-options']).toBe('nosniff');
    expect(owner.headers['content-type']).toContain('image/png');
  });

  it('伪装 MIME 的文件被拒绝且落盘无残留', async () => {
    const countBefore = uploadedFiles().length;
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/receipts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('expense_id', expenseId)
      .attach('files', Buffer.from('not a png'), { filename: 'fake.png', contentType: 'image/png' });
    expect(response.status).toBe(400);
    expect(uploadedFiles()).toHaveLength(countBefore);
  });

  it('关联不存在或属于其他计划的账单被拒绝，且不落盘', async () => {
    const countBefore = uploadedFiles().length;
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/receipts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('expense_id', 'exp-not-exist')
      .attach('files', PNG_BYTES, { filename: 'a.png', contentType: 'image/png' });
    expect(response.status).toBe(404);
    expect(uploadedFiles()).toHaveLength(countBefore);
  });

  it('超过每笔 3 张上限时整批拒绝且无残留文件/票据', async () => {
    const receiptsBefore = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM receipts WHERE expense_id = ?',
      [expenseId],
    );
    const filesBefore = uploadedFiles().length;
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/receipts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('expense_id', expenseId)
      .attach('files', PNG_BYTES, { filename: 'c.png', contentType: 'image/png' })
      .attach('files', PNG_BYTES, { filename: 'd.png', contentType: 'image/png' });
    expect(response.status).toBe(409);
    const receiptsAfter = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM receipts WHERE expense_id = ?',
      [expenseId],
    );
    expect(Number(receiptsAfter.rows[0]?.count)).toBe(Number(receiptsBefore.rows[0]?.count));
    expect(uploadedFiles()).toHaveLength(filesBefore);
  });
});

describe('分享访问计数、上限与密码锁定', () => {
  let harness: Harness;
  let ownerToken: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'share-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const plan = await createPlan(harness, ownerToken, '分享测试计划');
    planId = plan.planId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('缓存命中仍累加访问次数、写日志，并严格执行 max_views', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ max_views: 2 });
    const linkId = String(created.body['id']);
    const token = String(created.body['token']);

    const first = await harness.request().get(`/api/public/plans/${token}`);
    const second = await harness.request().get(`/api/public/plans/${token}`);
    const third = await harness.request().get(`/api/public/plans/${token}`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(410);
    expect((third.body as { error: { details: Record<string, unknown> } }).error.details['reason']).toBe('max_views');

    const row = await harness.db.query<{ view_count: number }>('SELECT view_count FROM share_links WHERE id = ?', [linkId]);
    expect(Number(row.rows[0]?.view_count)).toBe(2);
    const logs = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM share_access_log WHERE share_link_id = ?',
      [linkId],
    );
    expect(Number(logs.rows[0]?.count)).toBe(2);
  });

  it('client_mutation_id 重复创建分享链接返回同一链接，不新增记录', async () => {
    const payload = { include_budget: true, client_mutation_id: 'share-idem-1' };
    const first = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(payload);
    const second = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(payload);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body['id']).toBe(first.body['id']);
    expect(second.body['token']).toBe(first.body['token']);

    const rows = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM share_links WHERE plan_id = ? AND id = ?',
      [planId, first.body['id']],
    );
    expect(Number(rows.rows[0]?.count)).toBe(1);
  });

  it('密码错误锁定时间与提示遵循配置，而非写死 30 分钟', async () => {
    harness.config.sharePasswordLockMs = 2 * 60 * 1000;
    harness.config.sharePasswordMaxErrors = 2;
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ password: '1234' });
    const token = String(created.body['token']);

    const wrong1 = await harness.request().get(`/api/public/plans/${token}`).set('x-share-password', '0000');
    const wrong2 = await harness.request().get(`/api/public/plans/${token}`).set('x-share-password', '0000');
    const correct = await harness.request().get(`/api/public/plans/${token}`).set('x-share-password', '1234');
    expect(wrong1.status).toBe(423);
    expect(wrong2.status).toBe(423);
    const error = (wrong2.body as { error: { code: string; details: Record<string, unknown>; message: string } }).error;
    expect(error.code).toBe('PASSWORD_LOCKED');
    expect(error.details['retry_after_minutes']).toBe(2);
    expect(error.message).toContain('2 分钟');
    expect(error.message).not.toContain('30 分钟');
    expect(correct.status).toBe(423);
    expect((correct.body as { error: { code: string } }).error.code).toBe('PASSWORD_LOCKED');
  });
});
