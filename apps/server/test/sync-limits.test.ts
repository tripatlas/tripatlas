import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, registerUser, createPlan, type Harness } from './helpers/harness.js';

function shaHeader(): string {
  return 'a'.repeat(64);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('同步 API 请求体、配额与限流保护（TODO 7.1/8.3）', () => {
  let harness: Harness;
  let deviceToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const { token } = await registerUser(harness, 'sync-limits@example.com');
    await createPlan(harness, token, '限流测试计划');
    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ label: '限流测试设备' });
    expect(issued.status).toBe(201);
    deviceToken = issued.body.token as string;
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('拒绝压缩请求体与畸形 JSON', async () => {
    const compressed = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send(JSON.stringify({ ops: [{}] }));
    expect(compressed.status).toBe(415);
    expect(compressed.body.error.code).toBe('VALIDATION_FAILED');
    expect(compressed.body.error.details.reason).toBe('content_encoding_not_supported');

    const malformed = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .set('Content-Type', 'application/json')
      .send('{"ops": [');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_FAILED');
    expect(malformed.body.error.details.reason).toBe('invalid_json');
  });

  it('拒绝超过同步推送请求体上限的载荷', async () => {
    const res = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ ops: [{ pad: 'x'.repeat(harness.config.syncPushBodyLimit + 1024) }] });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
    expect(res.body.error.details.reason).toBe('request_body_too_large');
  });

  it('拒绝超过 JSON 嵌套深度上限的载荷', async () => {
    const original = harness.config.syncJsonDepth;
    harness.config.syncJsonDepth = 4;
    try {
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 10; i += 1) deep = { nested: deep };
      const res = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${deviceToken}`)
        .send({ ops: [deep] });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(res.body.error.details.reason).toBe('json_depth_exceeded');
    } finally {
      harness.config.syncJsonDepth = original;
    }
  });

  it('拒绝超过批次数与单条操作大小上限的推送', async () => {
    const originalBatch = harness.config.syncPushMaxBatch;
    const originalOpBytes = harness.config.syncPushMaxOpBytes;
    try {
      const tooMany = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${deviceToken}`)
        .send({ ops: Array.from({ length: originalBatch + 1 }, () => ({})) });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error.code).toBe('VALIDATION_FAILED');

      harness.config.syncPushMaxOpBytes = 128;
      const tooLargeOp = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${deviceToken}`)
        .send({ ops: [{ pad: 'y'.repeat(512) }] });
      expect(tooLargeOp.status).toBe(413);
      expect(tooLargeOp.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(tooLargeOp.body.error.details.reason).toBe('single_op_too_large');
    } finally {
      harness.config.syncPushMaxBatch = originalBatch;
      harness.config.syncPushMaxOpBytes = originalOpBytes;
    }
  });

  it('blob 上传在解析请求体前拒绝超限与非法类型', async () => {
    const original = harness.config.maxUploadBytes;
    harness.config.maxUploadBytes = 64;
    try {
      const tooLarge = await harness
        .request()
        .post('/api/sync/v1/blobs')
        .set('Authorization', `Bearer ${deviceToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-blob-sha256', shaHeader())
        .set('x-blob-mime', 'image/png')
        .send(Buffer.alloc(256, 1));
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(tooLarge.body.error.details.reason).toBe('blob_too_large');

      const badMime = await harness
        .request()
        .post('/api/sync/v1/blobs')
        .set('Authorization', `Bearer ${deviceToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-blob-sha256', shaHeader())
        .set('x-blob-mime', 'image/svg+xml')
        .send(Buffer.from('abc'));
      expect(badMime.status).toBe(400);
      expect(badMime.body.error.code).toBe('VALIDATION_FAILED');
    } finally {
      harness.config.maxUploadBytes = original;
    }
  });

  it('按 IP 限流并返回 429 RATE_LIMITED 与 Retry-After', async () => {
    const originalWindow = harness.config.syncRateWindowMs;
    const originalIp = harness.config.syncRateMaxPerIp;
    const originalDevice = harness.config.syncRateMaxPerDevice;
    harness.config.syncRateWindowMs = 80;
    harness.config.syncRateMaxPerIp = 2;
    harness.config.syncRateMaxPerDevice = 1000;
    try {
      await sleep(120);
      const first = await harness.request().get('/api/sync/v1/protocol');
      const second = await harness.request().get('/api/sync/v1/protocol');
      const third = await harness.request().get('/api/sync/v1/protocol');
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('RATE_LIMITED');
      expect(third.body.error.details.scope).toBe('ip');
      expect(Number(third.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    } finally {
      harness.config.syncRateWindowMs = originalWindow;
      harness.config.syncRateMaxPerIp = originalIp;
      harness.config.syncRateMaxPerDevice = originalDevice;
      await sleep(100);
    }
  });
});
