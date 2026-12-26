/**
 * 生产环境 HTTPS 守卫：归一化路径覆盖全部 `/api` 挂载点、健康探针豁免、
 * trust proxy / `X-Forwarded-Proto` 判定，以及 MCP 通配 CORS 收紧后的白名单行为。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppError } from '../src/lib/errors.js';
import { createHttpsGuard, isHttpsGuardedRequest, normalizeGuardPath } from '../src/middleware/httpsGuard.js';
import { createHarness, type Harness } from './helpers/harness.js';

interface GuardCase {
  method: 'GET' | 'POST' | 'OPTIONS';
  path: string;
}

describe('HTTPS 守卫路径归一化', () => {
  it.each([
    ['/api/auth/login', '/api/auth/login'],
    ['/API/Auth/Login', '/api/auth/login'],
    ['/api//auth///login', '/api/auth/login'],
    ['//api/plans', '/api/plans'],
    ['/%61pi/plans', '/api/plans'],
    ['/%2561pi/plans', '/api/plans'],
    ['/api/%70lans/', '/api/plans'],
    ['/api/./plans', '/api/plans'],
    ['/foo/../api/plans', '/api/plans'],
    ['/api\\plans', '/api/plans'],
    ['/api/health/', '/api/health'],
  ])('归一化 %s → %s', (rawPath, expected) => {
    expect(normalizeGuardPath(rawPath)).toBe(expected);
  });

  it('无法解码或编码层数异常的路径按 fail-closed 受保护处理', () => {
    expect(normalizeGuardPath('/api/%E0%A4%A')).toBeNull();
    expect(normalizeGuardPath('/api/%')).toBeNull();
    expect(isHttpsGuardedRequest('GET', '/api/%E0%A4%A')).toBe(true);
    expect(isHttpsGuardedRequest('GET', '/%25252525252561pi/plans')).toBe(true);
  });

  it('只豁免健康探针的读取方法，其他 /api 方法全部受保护', () => {
    expect(isHttpsGuardedRequest('GET', '/api/health')).toBe(false);
    expect(isHttpsGuardedRequest('HEAD', '/api/health/')).toBe(false);
    expect(isHttpsGuardedRequest('POST', '/api/health')).toBe(true);
    expect(isHttpsGuardedRequest('OPTIONS', '/api/health')).toBe(true);
    expect(isHttpsGuardedRequest('GET', '/healthz')).toBe(false);
    expect(isHttpsGuardedRequest('GET', '/s/share-token')).toBe(false);
    expect(isHttpsGuardedRequest('GET', '/api')).toBe(true);
  });

  it('直接 TLS（req.secure 为真）放行受保护路径，非生产环境跳过守卫', () => {
    const invoke = (guard: ReturnType<typeof createHttpsGuard>, req: Record<string, unknown>): unknown => {
      let result: unknown;
      guard(req as never, {} as never, (error?: unknown) => {
        result = error;
      });
      return result;
    };
    expect(invoke(createHttpsGuard({ isProduction: true }), { secure: true, protocol: 'https', method: 'GET', path: '/api/plans' })).toBeUndefined();
    const blocked = invoke(createHttpsGuard({ isProduction: true }), {
      secure: false,
      protocol: 'http',
      method: 'GET',
      path: '/api/plans',
    });
    expect(blocked).toBeInstanceOf(AppError);
    expect((blocked as AppError).status).toBe(403);
    expect((blocked as AppError).code).toBe('HTTPS_REQUIRED');
    expect(
      invoke(createHttpsGuard({ isProduction: false }), { secure: false, protocol: 'http', method: 'GET', path: '/api/plans' }),
    ).toBeUndefined();
  });
});

describe('生产环境 HTTPS 守卫（应用装配）', () => {
  let harness: Harness;
  let proxyHarness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
    proxyHarness = await createHarness({
      config: {
        trustProxy: true,
        trustedProxyCount: 1,
        corsOrigins: ['https://app.example.com'],
      },
    });
  });

  afterAll(async () => {
    await harness.cleanup();
    await proxyHarness.cleanup();
  });

  it('大小写、重复斜杠、点段、编码变体下的 /api 请求全部返回 HTTPS_REQUIRED', async () => {
    harness.config.isProduction = true;
    try {
      const cases: GuardCase[] = [
        { method: 'POST', path: '/api/auth/login' },
        { method: 'POST', path: '/API/AUTH/LOGIN' },
        { method: 'GET', path: '/Api/Me' },
        { method: 'GET', path: '/api//auth/login' },
        { method: 'GET', path: '/api//plans' },
        { method: 'GET', path: '/%61pi/auth/login' },
        { method: 'GET', path: '/api/%61uth/login' },
        { method: 'GET', path: '/%2561pi/plans' },
        { method: 'GET', path: '/api%2Fplans' },
        { method: 'GET', path: '/%2Fapi/plans' },
        { method: 'GET', path: '/foo/%2e%2e/api/plans' },
        { method: 'GET', path: '/api/./plans' },
        { method: 'GET', path: '/api/sync/v1/protocol' },
        { method: 'GET', path: '/API/SYNC/v1/protocol' },
        { method: 'GET', path: '/api//sync/v1/protocol' },
        { method: 'POST', path: '/api/mcp' },
        { method: 'OPTIONS', path: '/api/mcp' },
        { method: 'GET', path: '/api/plans' },
        { method: 'GET', path: '/api/plans/plan-1/expenses' },
        { method: 'GET', path: '/api/admin/users' },
        { method: 'GET', path: '/api/admin/registration-policy' },
        { method: 'GET', path: '/api/drafts/draft-1' },
        { method: 'GET', path: '/api/public/plans/share-token' },
        { method: 'GET', path: '/api/me/ai-configs' },
        { method: 'GET', path: '/api/plans/plan-1/ai-channels' },
        { method: 'GET', path: '/api/capabilities' },
      ];
      for (const entry of cases) {
        const agent = harness.request();
        const response =
          entry.method === 'POST'
            ? await agent.post(entry.path).send({ jsonrpc: '2.0', id: 1, method: 'ping' })
            : entry.method === 'OPTIONS'
              ? await agent.options(entry.path)
              : await agent.get(entry.path);
        expect({
          method: entry.method,
          path: entry.path,
          status: response.status,
          code: response.body?.error?.code,
        }).toEqual({
          method: entry.method,
          path: entry.path,
          status: 403,
          code: 'HTTPS_REQUIRED',
        });
      }
    } finally {
      harness.config.isProduction = false;
    }
  });

  it('生产环境仅放行健康探针读取，非 /api 路径走原有路由', async () => {
    harness.config.isProduction = true;
    try {
      const health = await harness.request().get('/api/health');
      expect(health.status).toBe(200);
      const healthHead = await harness.request().head('/api/health');
      expect(healthHead.status).toBe(200);
      const healthPost = await harness.request().post('/api/health').send({});
      expect(healthPost.status).toBe(403);
      expect(healthPost.body.error.code).toBe('HTTPS_REQUIRED');

      expect((await harness.request().get('/healthz')).status).toBe(200);
      expect((await harness.request().get('/readyz')).status).toBe(200);
      const unmatched = await harness.request().get('/not-api');
      expect(unmatched.status).toBe(404);
      expect(unmatched.body.error.code).toBe('NOT_FOUND');
    } finally {
      harness.config.isProduction = false;
    }

    const devLogin = await harness
      .request()
      .post('/API/auth/login')
      .send({ email: 'nobody@example.com', password: 'password-123' });
    expect(devLogin.status).toBe(401);
    expect(devLogin.body.error.code).not.toBe('HTTPS_REQUIRED');
  });

  it('受信代理转发 https 协议时放行，未受信来源伪造头或明文协议仍拒绝', async () => {
    harness.config.isProduction = true;
    proxyHarness.config.isProduction = true;
    try {
      const spoofed = await harness
        .request()
        .post('/api/auth/login')
        .set('X-Forwarded-Proto', 'https')
        .send({ email: 'nobody@example.com', password: 'password-123' });
      expect(spoofed.status).toBe(403);
      expect(spoofed.body.error.code).toBe('HTTPS_REQUIRED');

      const viaProxy = await proxyHarness
        .request()
        .post('/api/auth/login')
        .set('X-Forwarded-Proto', 'https')
        .send({ email: 'nobody@example.com', password: 'password-123' });
      expect(viaProxy.status).toBe(401);
      expect(viaProxy.body.error.code).not.toBe('HTTPS_REQUIRED');

      const uppercaseProto = await proxyHarness
        .request()
        .get('/api/plans')
        .set('X-Forwarded-Proto', 'HTTPS');
      expect(uppercaseProto.status).toBe(401);

      const admin = await proxyHarness
        .request()
        .get('/api/admin/users')
        .set('X-Forwarded-Proto', 'https');
      expect(admin.status).toBe(401);

      const mcp = await proxyHarness
        .request()
        .post('/api/mcp')
        .set('X-Forwarded-Proto', 'https')
        .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(mcp.status).toBe(503);
      expect(mcp.body.error.code).toBe('MCP_DISABLED');

      const plainProto = await proxyHarness
        .request()
        .get('/api/plans')
        .set('X-Forwarded-Proto', 'http');
      expect(plainProto.status).toBe(403);
      expect(plainProto.body.error.code).toBe('HTTPS_REQUIRED');

      const mixedProto = await proxyHarness
        .request()
        .get('/api/plans')
        .set('X-Forwarded-Proto', 'http, https');
      expect(mixedProto.status).toBe(403);
      expect(mixedProto.body.error.code).toBe('HTTPS_REQUIRED');
    } finally {
      harness.config.isProduction = false;
      proxyHarness.config.isProduction = false;
    }
  });

  it('生产环境明文 OPTIONS 预检先被 HTTPS 守卫拒绝，HTTPS 预检按白名单应答', async () => {
    proxyHarness.config.isProduction = true;
    try {
      const insecurePreflight = await proxyHarness
        .request()
        .options('/api/mcp')
        .set('Origin', 'https://app.example.com')
        .set('Access-Control-Request-Method', 'POST');
      expect(insecurePreflight.status).toBe(403);
      expect(insecurePreflight.body.error.code).toBe('HTTPS_REQUIRED');
      expect(insecurePreflight.headers['access-control-allow-origin']).toBeUndefined();

      const securePreflight = await proxyHarness
        .request()
        .options('/api/mcp')
        .set('Origin', 'https://app.example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization, mcp-protocol-version')
        .set('X-Forwarded-Proto', 'https');
      expect(securePreflight.status).toBe(204);
      expect(securePreflight.headers['access-control-allow-origin']).toBe('https://app.example.com');
      expect(String(securePreflight.headers['access-control-allow-headers']).toLowerCase()).toContain(
        'mcp-protocol-version',
      );
      expect(String(securePreflight.headers['access-control-allow-methods'])).toContain('POST');
    } finally {
      proxyHarness.config.isProduction = false;
    }
  });
});

describe('MCP CORS 白名单', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness({ config: { corsOrigins: ['https://app.example.com'] } });
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('预检只对白名单来源返回 204 与允许头，其他来源 403 且无 ACAO', async () => {
    const allowed = await harness
      .request()
      .options('/api/mcp')
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization, content-type, accept, mcp-protocol-version');
    expect(allowed.status).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(allowed.headers['access-control-allow-origin']).not.toBe('*');
    expect(String(allowed.headers['access-control-allow-methods'])).toContain('POST');
    expect(String(allowed.headers['access-control-allow-headers']).toLowerCase()).toContain('mcp-protocol-version');
    expect(String(allowed.headers['vary'])).toBe('Origin');

    const blocked = await harness
      .request()
      .options('/api/mcp')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(blocked.status).toBe(403);
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('POST 响应不再输出通配 ACAO：白名单来源精确回显，其他来源与非浏览器客户端不带 ACAO', async () => {
    const allowed = await harness
      .request()
      .post('/api/mcp')
      .set('Origin', 'https://app.example.com')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(allowed.status).toBe(503);
    expect(allowed.body.error.code).toBe('MCP_DISABLED');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(allowed.headers['access-control-allow-origin']).not.toBe('*');
    expect(String(allowed.headers['vary'])).toBe('Origin');

    const blocked = await harness
      .request()
      .post('/api/mcp')
      .set('Origin', 'https://evil.example')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('MCP_DISABLED');
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();

    const nonBrowser = await harness
      .request()
      .post('/api/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(nonBrowser.status).toBe(503);
    expect(nonBrowser.headers['access-control-allow-origin']).toBeUndefined();
  });
});
