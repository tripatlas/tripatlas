import { createHash } from 'node:crypto';

import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { AppError } from '../src/lib/errors.js';
import type { Logger } from '../src/logger.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { requestLogger } from '../src/middleware/requestLogger.js';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface CapturedLog {
  level: string;
  event: string;
  fields: Record<string, unknown>;
}

function createCaptureLogger() {
  const logs: CapturedLog[] = [];
  const logger = {
    debug: (event: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level: 'debug', event, fields });
    },
    info: (event: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level: 'info', event, fields });
    },
    warn: (event: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level: 'warn', event, fields });
    },
    error: (event: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level: 'error', event, fields });
    },
  };
  return { logs, logger: logger as unknown as Logger };
}

function createFakeRequest(overrides: Record<string, unknown> = {}): Request {
  const req: Record<string, unknown> = {
    requestId: 'req-test-1',
    method: 'POST',
    path: '/s/secret-share-token',
    baseUrl: '',
    route: undefined,
    ip: '127.0.0.1',
    user: undefined,
    headers: {},
    header(name: string) {
      return name === 'user-agent' ? 'test-agent' : undefined;
    },
    ...overrides,
  };
  return req as unknown as Request;
}

function createFakeResponse(): Response & { statusCode: number; body: unknown } {
  const res: Record<string, unknown> = {
    headersSent: false,
    statusCode: 200,
    body: undefined,
  };
  res['status'] = (code: number) => {
    res['statusCode'] = code;
    return res;
  };
  res['json'] = (body: unknown) => {
    res['body'] = body;
    return res;
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

describe('同步接口生产 HTTPS 与环境日志安全（TODO 8.3）', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('生产环境对认证与同步端点非 HTTPS 请求 fail-closed', async () => {
    harness.config.isProduction = true;
    try {
      const login = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'nobody@example.com', password: 'password-123' });
      expect(login.status).toBe(403);
      expect(login.body.error.code).toBe('HTTPS_REQUIRED');

      const syncProtocol = await harness.request().get('/api/sync/v1/protocol');
      expect(syncProtocol.status).toBe(403);
      expect(syncProtocol.body.error.code).toBe('HTTPS_REQUIRED');

      const legacyPush = await harness.request().post('/api/sync/push').send({ mutations: [] });
      expect(legacyPush.status).toBe(403);
      expect(legacyPush.body.error.code).toBe('HTTPS_REQUIRED');

      const health = await harness.request().get('/api/health');
      expect(health.status).toBe(200);
    } finally {
      harness.config.isProduction = false;
    }
  });

  it('错误日志只记录错误码、请求号与脱敏原因，不含正文或堆栈', async () => {
    const { logs, logger } = createCaptureLogger();
    const handler = errorHandler(logger);
    const response = createFakeResponse();
    const request = createFakeRequest();

    handler(
      new AppError(
        409,
        'CONFLICT',
        {
          reason: 'baseline_stale',
          title: '机密标题',
          note: '机密备注',
          token: 'secret-token-value',
        },
        '冲突：机密标题机密备注',
      ),
      request,
      response,
      () => undefined,
    );

    expect(response.statusCode).toBe(409);
    expect(logs).toHaveLength(1);
    const entry = logs[0]!;
    expect(entry.event).toBe('http.error');
    expect(entry.level).toBe('warn');
    expect(entry.fields['requestId']).toBe('req-test-1');
    expect(entry.fields['code']).toBe('CONFLICT');
    expect(entry.fields['reason']).toBe('baseline_stale');
    expect(entry.fields['route']).toBe('unmatched');
    expect(entry.fields).not.toHaveProperty('detail');
    expect(entry.fields).not.toHaveProperty('stack');
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('机密标题');
    expect(serialized).not.toContain('机密备注');
    expect(serialized).not.toContain('secret-token-value');

    const errorResponse = createFakeResponse();
    handler(
      new Error('secret-token-leak-internal'),
      createFakeRequest(),
      errorResponse,
      () => undefined,
    );
    expect(errorResponse.statusCode).toBe(500);
    const serverEntry = logs[1]!;
    expect(serverEntry.level).toBe('error');
    expect(serverEntry.fields['code']).toBe('INTERNAL_ERROR');
    expect(serverEntry.fields).not.toHaveProperty('detail');
    expect(serverEntry.fields).not.toHaveProperty('stack');
    expect(JSON.stringify(serverEntry)).not.toContain('secret-token-leak-internal');
  });

  it('访问日志未匹配路由不记录原始路径', async () => {
    const { logs, logger } = createCaptureLogger();
    let finishHandler: (() => void) | undefined;
    const res = {
      statusCode: 404,
      on(event: string, callback: () => void) {
        if (event === 'finish') finishHandler = callback;
      },
    };
    requestLogger(logger)(createFakeRequest(), res as unknown as Response, () => undefined);
    expect(finishHandler).toBeTypeOf('function');
    finishHandler?.();

    expect(logs).toHaveLength(1);
    const entry = logs[0]!;
    expect(entry.event).toBe('http.request');
    expect(entry.fields['route']).toBe('unmatched');
    expect(JSON.stringify(entry)).not.toContain('/s/secret-share-token');
  });

  it('配额拒绝写入仅含元数据的审计记录', async () => {
    const { token, userId } = await registerUser(harness, 'sync-audit@example.com');
    await createPlan(harness, token, '配额审计计划');
    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${token}`)
      .send({ label: '配额审计设备' });
    expect(issued.status).toBe(201);
    const deviceToken = issued.body.token as string;

    const begun = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ manifest_hash: 'quota-audit-manifest' });
    expect(begun.status).toBe(201);

    const originalMaxUploadBytes = harness.config.maxUploadBytes;
    harness.config.maxUploadBytes = 100;
    try {
      const bytes = Buffer.alloc(200, 'x');
      const uploaded = await harness
        .request()
        .post('/api/sync/v1/blobs')
        .set('Authorization', `Bearer ${deviceToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-blob-sha256', sha256Hex(bytes))
        .set('x-blob-mime', 'image/png')
        .send(bytes);
      expect(uploaded.status).toBe(413);
      expect(uploaded.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(uploaded.body.error.details.reason).toBe('blob_too_large');
    } finally {
      harness.config.maxUploadBytes = originalMaxUploadBytes;
    }

    let auditRow: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = await harness.db.query<Record<string, unknown>>(
        "SELECT action, actor_user_id, reason, target_type FROM audit_log WHERE action = 'sync.quota.denied' ORDER BY id DESC LIMIT 1",
      );
      auditRow = result.rows[0];
      if (auditRow) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(auditRow).toBeDefined();
    expect(auditRow?.['actor_user_id']).toBe(userId);
    expect(auditRow?.['reason']).toBe('blob_too_large');
    expect(auditRow?.['target_type']).toBe('plan_library');
  });
});
