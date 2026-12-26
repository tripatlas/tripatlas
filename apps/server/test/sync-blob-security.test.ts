import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function buildLocalRegisters(ownerMemberId: string, displayName: string, title: string): Record<string, unknown> {
  return {
    'plan/title': title,
    'plan/origin': '成都',
    'plan/destinations': ['拉萨'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName, seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

async function bindPlan(
  harness: Harness,
  input: { token: string; planId: string; ownerMemberId: string; name: string; title: string },
): Promise<{ libraryId: string; deviceToken: string }> {
  const issued = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set('Authorization', `Bearer ${input.token}`)
    .send({ label: `${input.name}设备` });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body['token']);

  const manifestHash = `manifest-${input.planId}`;
  const begin = await harness
    .request()
    .post('/api/sync/v1/bind/begin')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({ manifest_hash: manifestHash });
  expect(begin.status).toBe(201);
  const bindingSessionId = String(begin.body['binding_session_id']);
  const previewToken = String(begin.body['preview_token']);

  const preview = await harness
    .request()
    .post('/api/sync/v1/bind/preview')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      local_plans: { [input.planId]: buildLocalRegisters(input.ownerMemberId, input.name, input.title) },
    });
  expect(preview.status).toBe(200);

  const confirm = await harness
    .request()
    .post('/api/sync/v1/bind/confirm')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      preview_hash: preview.body['preview_hash'],
    });
  expect(confirm.status).toBe(200);
  return { libraryId: String(confirm.body['library_id']), deviceToken };
}

async function getRevision(harness: Harness, token: string, planId: string): Promise<string> {
  const res = await harness.request().get(`/api/plans/${planId}`).set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return String(res.body['revision']);
}

describe('同步 Blob 跨账号去重与 Web 会话附件端到端', () => {
  let harness: Harness;
  let ownerA: { token: string; userId: string };
  let ownerB: { token: string; userId: string };
  let planA: { planId: string; ownerMemberId: string };
  let planB: { planId: string; ownerMemberId: string };
  let deviceA: string;
  let deviceB: string;
  let libraryA: string;

  beforeAll(async () => {
    harness = await createHarness();
    ownerA = await registerUser(harness, 'blob-owner-a@example.com', 'password-a-123', '账号A');
    ownerB = await registerUser(harness, 'blob-owner-b@example.com', 'password-b-123', '账号B');
    planA = await createPlan(harness, ownerA.token, '账号A计划');
    planB = await createPlan(harness, ownerB.token, '账号B计划');
    const boundA = await bindPlan(harness, {
      token: ownerA.token,
      planId: planA.planId,
      ownerMemberId: planA.ownerMemberId,
      name: '账号A',
      title: '账号A计划',
    });
    deviceA = boundA.deviceToken;
    libraryA = boundA.libraryId;
    const boundB = await bindPlan(harness, {
      token: ownerB.token,
      planId: planB.planId,
      ownerMemberId: planB.ownerMemberId,
      name: '账号B',
      title: '账号B计划',
    });
    deviceB = boundB.deviceToken;
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('全局去重不泄露其他账号 blob 的存在性，引用建立与删除只影响本账号', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('content-addressed-shared-receipt-bytes'),
    ]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const uploadHeaders = {
      'Content-Type': 'application/octet-stream',
      'x-blob-sha256': sha,
      'x-blob-mime': 'image/png',
    };

    // 账号 A 通过设备通道上传，不建立任何引用前自身也不可下载（下载必须校验计划引用）。
    const uploadA = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceA}`)
      .set(uploadHeaders)
      .send(bytes);
    expect(uploadA.status).toBe(201);
    const unreferencedA = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceA}`);
    expect(unreferencedA.status).toBe(404);

    // 账号 B 无法下载 A 的 blob（未引用），错误不区分“不存在”与“无权限”。
    const beforeB = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceB}`);
    expect(beforeB.status).toBe(404);
    expect(beforeB.body['error']?.message ?? beforeB.body['error']?.['message']).toBe('附件不存在');

    // 账号 B 上传相同内容：全局 SHA 去重但响应保持统一 201 形状，不暴露该 blob 已被其他账号上传。
    const uploadB = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceB}`)
      .set(uploadHeaders)
      .send(bytes);
    expect(uploadB.status).toBe(201);
    expect(uploadB.body).toEqual({ sha256: sha, byte_size: bytes.length, mime_type: 'image/png' });
    const stillNoRefB = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceB}`);
    expect(stillNoRefB.status).toBe(404);

    // 暂存区上传校验错误对已存在/未存在的 SHA 返回相同通用校验错误。
    const ownerC = await registerUser(harness, 'blob-owner-c@example.com', 'password-c-123', '账号C');
    const issuedC = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerC.token}`)
      .send({ label: '账号C设备' });
    expect(issuedC.status).toBe(201);
    const deviceC = String(issuedC.body['token']);
    const beginC = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceC}`)
      .send({ manifest_hash: 'manifest-staging-probe' });
    expect(beginC.status).toBe(201);
    const sessionId = String(beginC.body['binding_session_id']);
    const previewToken = String(beginC.body['preview_token']);
    const previewC = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set('Authorization', `Bearer ${deviceC}`)
      .send({
        binding_session_id: sessionId,
        preview_token: previewToken,
        manifest_hash: 'manifest-staging-probe',
        local_plans: {},
      });
    expect(previewC.status).toBe(200);
    const stagedKnown = await harness
      .request()
      .post(`/api/sync/v1/bind/${sessionId}/blobs`)
      .set('Authorization', `Bearer ${deviceC}`)
      .set('x-preview-token', previewToken)
      .set('x-blob-sha256', sha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x74, 0x61, 0x6d, 0x70, 0x65, 0x72]));
    const unknownSha = 'f'.repeat(64);
    const stagedUnknown = await harness
      .request()
      .post(`/api/sync/v1/bind/${sessionId}/blobs`)
      .set('Authorization', `Bearer ${deviceC}`)
      .set('x-preview-token', previewToken)
      .set('x-blob-sha256', unknownSha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x74, 0x61, 0x6d, 0x70, 0x65, 0x72]));
    expect(stagedKnown.status).toBe(400);
    expect(stagedUnknown.status).toBe(400);
    expect(stagedKnown.body['error']?.code).toBe(stagedUnknown.body['error']?.code);
    expect(stagedKnown.body['error']?.message).toBe(stagedUnknown.body['error']?.message);

    // 声明 image/png 但正文不是 PNG：统一魔数校验拒绝，且不登记为可用上传。
    const badBytes = Buffer.from('not-a-png-payload');
    const badSha = createHash('sha256').update(badBytes).digest('hex');
    const badHeaders = {
      'Content-Type': 'application/octet-stream',
      'x-blob-sha256': badSha,
      'x-blob-mime': 'image/png',
    };
    const directMismatch = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceA}`)
      .set(badHeaders)
      .send(badBytes);
    expect(directMismatch.status).toBe(400);
    expect(directMismatch.body['error']).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'mime_content_mismatch', mime_type: 'image/png' },
    });
    const commandMismatch = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands/attachments/blobs`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .set(badHeaders)
      .send(badBytes);
    expect(commandMismatch.status).toBe(400);
    expect(commandMismatch.body['error']).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'mime_content_mismatch', mime_type: 'image/png' },
    });
    const badRegistered = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_blob_uploads WHERE sha256 = ?',
      [badSha],
    );
    expect(Number(badRegistered.rows[0]?.count ?? 0)).toBe(0);

    // Web 会话上传端点（不使用设备凭证）：成员能力 + 绑定校验后写入 blob。
    const sessionUpload = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands/attachments/blobs`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .set(uploadHeaders)
      .send(bytes);
    expect(sessionUpload.status).toBe(201);
    expect(sessionUpload.body['sha256']).toBe(sha);

    // 确认账号B（另一账号）不能使用 A 的会话上传路径。
    const crossUpload = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands/attachments/blobs`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .set(uploadHeaders)
      .send(bytes);
    expect(crossUpload.status).toBe(403);

    // 账号 A 通过命令层登记账单与附件。
    const expense = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        command: 'expense.create',
        payload: {
          occurred_on: '2026-12-18',
          category: '餐饮',
          payment_method: '现金',
          payer_id: planA.ownerMemberId,
          amount: 12000,
          unit_basis: 'per_item',
          split_mode: 'equal',
          participants: [planA.ownerMemberId],
          note: '附件测试午餐',
        },
        base_revision_id: await getRevision(harness, ownerA.token, planA.planId),
      });
    expect(expense.status).toBe(200);
    const expenseId = String(expense.body['expense_id']);

    const addAttachment = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        command: 'attachment.add',
        payload: {
          expense_id: expenseId,
          file_name: '共享票据.png',
          mime_type: 'image/png',
          byte_size: bytes.length,
          sha256: sha,
        },
        base_revision_id: await getRevision(harness, ownerA.token, planA.planId),
      });
    expect(addAttachment.status).toBe(200);
    const attachmentId = String(addAttachment.body['attachment_id']);
    expect(addAttachment.body['attachment_ids']).toEqual([attachmentId]);
    expect(addAttachment.body['sha256']).toBe(sha);

    // 登记后账号A设备可下载；账号B仍不可下载。
    const downloadA = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceA}`);
    expect(downloadA.status).toBe(200);
    expect(downloadA.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(downloadA.body as Buffer, bytes)).toBe(0);
    const downloadB = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceB}`);
    expect(downloadB.status).toBe(404);

    // Web 会话内容端点校验成员与附件生命周期后返回同一内容，不暴露文件名/路径。
    const content = await harness
      .request()
      .get(`/api/plans/${planA.planId}/sync-commands/attachments/${attachmentId}/content`)
      .set('Authorization', `Bearer ${ownerA.token}`);
    expect(content.status).toBe(200);
    expect(content.headers['content-type']).toContain('image/png');
    expect(content.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(content.body as Buffer, bytes)).toBe(0);
    const crossContent = await harness
      .request()
      .get(`/api/plans/${planA.planId}/sync-commands/attachments/${attachmentId}/content`)
      .set('Authorization', `Bearer ${ownerB.token}`);
    expect(crossContent.status).toBe(403);

    // 删除附件墓碑后内容端点与 blob 下载均不可用，其他账号内容仍不受影响。
    const deleted = await harness
      .request()
      .post(`/api/plans/${planA.planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        command: 'attachment.delete',
        payload: { expense_id: expenseId, attachment_id: attachmentId },
        base_revision_id: await getRevision(harness, ownerA.token, planA.planId),
      });
    expect(deleted.status).toBe(200);
    const contentAfter = await harness
      .request()
      .get(`/api/plans/${planA.planId}/sync-commands/attachments/${attachmentId}/content`)
      .set('Authorization', `Bearer ${ownerA.token}`);
    expect(contentAfter.status).toBe(404);
    const downloadAfter = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceA}`);
    expect(downloadAfter.status).toBe(404);
    expect(libraryA).toMatch(/^lib_/);
  });

  it('跨账号/跨库引用仅可指向本库已登记上传的 blob，存在性探测返回统一错误', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('cross-library-ownership-blob-bytes'),
    ]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const headers = {
      'Content-Type': 'application/octet-stream',
      'x-blob-sha256': sha,
      'x-blob-mime': 'image/png',
    };

    // 账号 A 上传到自己的库；全局元数据存在，但账号 B 的库未登记上传。
    const uploadA = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceA}`)
      .set(headers)
      .send(bytes);
    expect(uploadA.status).toBe(201);

    const expenseB = await harness
      .request()
      .post(`/api/plans/${planB.planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({
        command: 'expense.create',
        payload: {
          occurred_on: '2026-12-19',
          category: '餐饮',
          payment_method: '现金',
          payer_id: planB.ownerMemberId,
          amount: 6600,
          unit_basis: 'per_item',
          split_mode: 'equal',
          participants: [planB.ownerMemberId],
          note: '跨库 blob 引用测试',
        },
        base_revision_id: await getRevision(harness, ownerB.token, planB.planId),
      });
    expect(expenseB.status).toBe(200);
    const expenseBId = String(expenseB.body['expense_id']);

    const attemptAdd = async (metadata: { byte_size: number; mime_type: string; sha256: string }) =>
      harness
        .request()
        .post(`/api/plans/${planB.planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({
          command: 'attachment.add',
          payload: {
            expense_id: expenseBId,
            file_name: '跨库.png',
            mime_type: metadata.mime_type,
            byte_size: metadata.byte_size,
            sha256: metadata.sha256,
          },
          base_revision_id: await getRevision(harness, ownerB.token, planB.planId),
        });

    // 缺失 sha 与“全局存在但本库未上传登记”的 sha 返回完全一致的统一错误。
    const missingProbe = await attemptAdd({
      sha256: 'd'.repeat(64),
      byte_size: bytes.length,
      mime_type: 'image/png',
    });
    const foreignProbe = await attemptAdd({ sha256: sha, byte_size: bytes.length, mime_type: 'image/png' });
    expect(foreignProbe.status).toBe(409);
    expect(foreignProbe.status).toBe(missingProbe.status);
    expect(foreignProbe.body['error']?.code).toBe(missingProbe.body['error']?.code);
    expect(foreignProbe.body['error']?.message).toBe(missingProbe.body['error']?.message);
    expect(foreignProbe.body['error']?.details).toEqual(missingProbe.body['error']?.details);
    expect(foreignProbe.body['error']?.code).toBe('CONFLICT');
    expect(foreignProbe.body['error']?.details?.reason).toBe('blob_unavailable');

    // 账号 B 合法上传同内容到本库后，元数据不一致仍返回同一统一错误。
    const uploadB = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceB}`)
      .set(headers)
      .send(bytes);
    expect(uploadB.status).toBe(201);
    const mismatchProbe = await attemptAdd({ sha256: sha, byte_size: bytes.length + 1, mime_type: 'image/png' });
    expect(mismatchProbe.status).toBe(409);
    expect(mismatchProbe.body['error']?.code).toBe(missingProbe.body['error']?.code);
    expect(mismatchProbe.body['error']?.message).toBe(missingProbe.body['error']?.message);
    expect(mismatchProbe.body['error']?.details).toEqual(missingProbe.body['error']?.details);

    // 上传登记后可建立本库引用并下载正文；无引用的上传仍不可下载。
    const noRefYet = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceB}`);
    expect(noRefYet.status).toBe(404);
    const addB = await harness
      .request()
      .post(`/api/plans/${planB.planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({
        command: 'attachment.add',
        payload: {
          expense_id: expenseBId,
          file_name: '本库上传.png',
          mime_type: 'image/png',
          byte_size: bytes.length,
          sha256: sha,
        },
        base_revision_id: await getRevision(harness, ownerB.token, planB.planId),
      });
    expect(addB.status).toBe(200);
    const attachmentBId = String(addB.body['attachment_id']);
    const downloadB = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceB}`);
    expect(downloadB.status).toBe(200);
    expect(Buffer.compare(downloadB.body as Buffer, bytes)).toBe(0);
    const contentB = await harness
      .request()
      .get(`/api/plans/${planB.planId}/sync-commands/attachments/${attachmentBId}/content`)
      .set('Authorization', `Bearer ${ownerB.token}`);
    expect(contentB.status).toBe(200);
    expect(Buffer.compare(contentB.body as Buffer, bytes)).toBe(0);
    const downloadAUnref = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha}`)
      .set('Authorization', `Bearer ${deviceA}`);
    expect(downloadAUnref.status).toBe(404);
  });
});
