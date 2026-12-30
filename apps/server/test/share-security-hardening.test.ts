/**
 * 分享安全回归：
 * - 并发密码尝试严格受上限约束，锁定期间不延长锁定也不接受正确密码；
 * - 分享缓存有界可清扫，撤销清理公开缓存与该链接查看凭证，计划修改不残留旧缓存；
 * - 公开分享 JSON/预览禁止缓存，HTTPS/生产下查看凭证 Cookie 带 Secure。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TtlCache, SHARE_CACHE_PREFIX, SHARE_VIEW_CACHE_PREFIX } from '../src/lib/cache.js';
import { loadOrCreateShareTokenSalt } from '../src/lib/shareTokens.js';
import { createLogger } from '../src/logger.js';
import { ShareRepository } from '../src/modules/share/repository.js';
import {
  getPublicPlan,
  issueShareViewDedup,
  revokeShareLink,
  type ShareServiceDeps,
} from '../src/modules/share/service.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const harness = await createHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

async function createShare(
  harness: Harness,
  planId: string,
  ownerToken: string,
  body: Record<string, unknown> = {},
): Promise<{ id: string; token: string }> {
  const created = await harness
    .request()
    .post(`/api/plans/${planId}/share-links`)
    .set(auth(ownerToken))
    .send(body);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id: String(created.body['id']), token: String(created.body['token']) };
}

function serviceDeps(harness: Harness, cache: TtlCache, viewCache: TtlCache): ShareServiceDeps {
  return {
    db: harness.db,
    share: new ShareRepository(harness.db),
    logger: createLogger({ level: 'error', format: 'json' }),
    cache,
    viewCache,
    tokenSecret: harness.config.secretKey,
    shareTokenSalt: loadOrCreateShareTokenSalt(harness.dir),
  };
}

describe('分享密码并发尝试与锁定', () => {
  it('并发密码错误不超过尝试上限，锁定后不延长也不接受正确密码', async () => {
    const harness = await setup({
      config: { shareRateMax: 1000, sharePasswordMaxErrors: 3, sharePasswordLockMs: 2 * 60 * 1000 },
    });
    const owner = await registerUser(harness, 'pwd-owner@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '并发锁定计划');
    const link = await createShare(harness, planId, owner.token, { password: '1234' });

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        harness
          .request()
          .get(`/api/public/plans/${link.token}`)
          .set('x-share-password', String(1000 + index)),
      ),
    );
    for (const response of responses) {
      expect(response.status).toBe(423);
    }
    expect(
      responses.some((response) => (response.body as { error: { code: string } }).error.code === 'PASSWORD_LOCKED'),
    ).toBe(true);

    const readLock = async (): Promise<{ failed_attempts: number; locked_until: string | null }> => {
      const { rows } = await harness.db.query<{ failed_attempts: number; locked_until: string | null }>(
        'SELECT failed_attempts, locked_until FROM share_links WHERE id = ?',
        [link.id],
      );
      return { failed_attempts: Number(rows[0]?.failed_attempts ?? 0), locked_until: rows[0]?.locked_until ?? null };
    };
    const locked = await readLock();
    expect(locked.failed_attempts).toBe(3);
    expect(locked.locked_until).toBeTruthy();
    expect(new Date(String(locked.locked_until)).getTime()).toBeGreaterThan(Date.now());

    // 锁定期间继续错误尝试不计数也不延长锁定。
    const extra = await harness
      .request()
      .get(`/api/public/plans/${link.token}`)
      .set('x-share-password', '9999');
    expect(extra.status).toBe(423);
    expect(await readLock()).toEqual(locked);

    const correct = await harness
      .request()
      .get(`/api/public/plans/${link.token}`)
      .set('x-share-password', '1234');
    expect(correct.status).toBe(423);
    expect((correct.body as { error: { code: string } }).error.code).toBe('PASSWORD_LOCKED');
  });

  it('锁定到期后重新计数并允许正确密码访问', async ({ onTestFinished }) => {
    const lockMs = 60_000;
    const harness = await setup({
      config: { shareRateMax: 1000, sharePasswordMaxErrors: 2, sharePasswordLockMs: lockMs },
    });
    const owner = await registerUser(harness, 'expiry-owner@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '锁定到期计划');
    const link = await createShare(harness, planId, owner.token, { password: '4321' });

    // 只控制业务时间，HTTP 和数据库的异步调度仍使用真实计时器。
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const start = Date.now();

    const first = await harness
      .request()
      .get(`/api/public/plans/${link.token}`)
      .set('x-share-password', '0000');
    expect(first.status).toBe(423);
    const second = await harness
      .request()
      .get(`/api/public/plans/${link.token}`)
      .set('x-share-password', '0000');
    expect((second.body as { error: { code: string } }).error.code).toBe('PASSWORD_LOCKED');

    vi.setSystemTime(start + lockMs - 1);
    const locked = await harness.request().get(`/api/public/plans/${link.token}`).set('x-share-password', '4321');
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('PASSWORD_LOCKED');

    vi.setSystemTime(start + lockMs);
    const correct = await harness
      .request()
      .get(`/api/public/plans/${link.token}`)
      .set('x-share-password', '4321');
    expect(correct.status).toBe(200);
    const { rows } = await harness.db.query<{ failed_attempts: number; locked_until: string | null }>(
      'SELECT failed_attempts, locked_until FROM share_links WHERE id = ?',
      [link.id],
    );
    expect(Number(rows[0]?.failed_attempts)).toBe(0);
    expect(rows[0]?.locked_until).toBeNull();
  });
});

describe('有界分享缓存与查看凭证隔离', () => {
  it('TtlCache 超过容量淘汰最久未使用条目，并清扫过期条目', () => {
    const cache = new TtlCache(60_000, { maxEntries: 3 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.get('a')).toBe(1);
    cache.set('d', 4);
    expect(cache.size).toBe(3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    expect(cache.get('d')).toBe(4);

    const expiring = new TtlCache(10, { maxEntries: 10 });
    expiring.set('x', 1);
    expiring.set('y', 2);
    expect(expiring.sweep(Date.now() + 1000)).toBe(2);
    expect(expiring.size).toBe(0);

    expiring.set('prefix:1', 1);
    expiring.set('prefix:2', 2);
    expiring.set('other:1', 3);
    expect(expiring.deleteByPrefix('prefix:')).toBe(2);
    expect(expiring.get('prefix:1')).toBeUndefined();
    expect(expiring.get('other:1')).toBe(3);
  });

  it('撤销链接清理公开缓存与该链接查看凭证，其他链接查看凭证保留', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'cache-owner@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '缓存清理计划');
    const link = await createShare(harness, planId, owner.token);
    const cache = new TtlCache(60_000);
    const viewCache = new TtlCache(60_000);
    const deps = serviceDeps(harness, cache, viewCache);

    cache.set(`${SHARE_CACHE_PREFIX}token-hash:tag`, { stale: true });
    const nonce = issueShareViewDedup(deps, link.id);
    const otherNonce = issueShareViewDedup(deps, 'share_other');
    expect(viewCache.get(`${SHARE_VIEW_CACHE_PREFIX}${link.id}:${nonce}`)).toBe(link.id);
    expect(viewCache.get(`${SHARE_VIEW_CACHE_PREFIX}share_other:${otherNonce}`)).toBe('share_other');

    const changed = await revokeShareLink(deps, planId, link.id);
    expect(changed).toBe(true);
    expect(cache.get(`${SHARE_CACHE_PREFIX}token-hash:tag`)).toBeUndefined();
    expect(viewCache.get(`${SHARE_VIEW_CACHE_PREFIX}${link.id}:${nonce}`)).toBeUndefined();
    expect(viewCache.get(`${SHARE_VIEW_CACHE_PREFIX}share_other:${otherNonce}`)).toBe('share_other');
  });

  it('计划修改后旧缓存条目被替换清理', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'plan-cache@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '旧标题计划');
    const link = await createShare(harness, planId, owner.token);
    const cache = new TtlCache(60_000);
    const viewCache = new TtlCache(60_000);
    const deps = serviceDeps(harness, cache, viewCache);

    const first = await getPublicPlan(deps, link.token, null, '127.0.0.1', null, { countView: false });
    expect(first.plan_public.title).toBe('旧标题计划');
    expect(cache.size).toBe(1);

    const patched = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set(auth(owner.token))
      .send({ name: '新标题计划' });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);

    const second = await getPublicPlan(deps, link.token, null, '127.0.0.1', null, { countView: false });
    expect(second.plan_public.title).toBe('新标题计划');
    expect(cache.size).toBe(1);
  });
});

describe('公开分享响应头与查看凭证 Cookie', () => {
  it('公开分享 JSON 响应禁止缓存并声明 Vary，预览响应禁止缓存', async () => {
    const harness = await setup({ config: { shareRateMax: 1000 } });
    const owner = await registerUser(harness, 'header-owner@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '响应头计划');
    const link = await createShare(harness, planId, owner.token, { password: '1234' });

    const cases: Array<{ password?: string; status: number }> = [
      { status: 423 },
      { password: '0000', status: 423 },
      { password: '1234', status: 200 },
    ];
    for (const entry of cases) {
      const request = harness.request().get(`/api/public/plans/${link.token}`);
      const response = entry.password ? await request.set('x-share-password', entry.password) : await request;
      expect(response.status).toBe(entry.status);
      expect(String(response.headers['cache-control'])).toContain('no-store');
      expect(String(response.headers['pragma'])).toBe('no-cache');
      expect(String(response.headers['vary'])).toMatch(/x-share-password/i);
    }

    const preview = await harness.request().get(`/s/${link.token}`).set('Accept', 'text/html');
    expect(preview.status).toBe(200);
    expect(String(preview.headers['cache-control'])).toContain('no-store');
    expect(String(preview.headers['pragma'])).toBe('no-cache');
  });

  it('HTTPS 与生产环境下查看凭证 Cookie（签发与清除）带 Secure', async () => {
    const httpsHarness = await setup({
      config: { trustProxy: true, trustedProxyCount: 1, shareRateMax: 1000 },
    });
    const httpsOwner = await registerUser(httpsHarness, 'https-owner@example.com', 'password-123', '拥有者');
    const httpsPlan = await createPlan(httpsHarness, httpsOwner.token, 'HTTPS 分享计划');
    const httpsLink = await createShare(httpsHarness, httpsPlan.planId, httpsOwner.token);

    const preview = await httpsHarness
      .request()
      .get(`/s/${httpsLink.token}`)
      .set('Accept', 'text/html')
      .set('X-Forwarded-Proto', 'https');
    expect(preview.status).toBe(200);
    const setCookie = String(preview.headers['set-cookie'] ?? '');
    expect(setCookie).toContain('tripatlas_share_view=');
    expect(setCookie).toContain('Secure');
    const cookiePair = setCookie.split(';')[0] ?? '';

    const api = await httpsHarness
      .request()
      .get(`/api/public/plans/${httpsLink.token}`)
      .set('Cookie', cookiePair)
      .set('X-Forwarded-Proto', 'https');
    expect(api.status).toBe(200);
    const clearCookie = String(api.headers['set-cookie'] ?? '');
    expect(clearCookie).toContain('Max-Age=0');
    expect(clearCookie).toContain('Secure');

    // 非 HTTPS 且非生产环境不附加 Secure。
    const plainPreview = await httpsHarness
      .request()
      .get(`/s/${httpsLink.token}`)
      .set('Accept', 'text/html');
    expect(String(plainPreview.headers['set-cookie'] ?? '')).not.toContain('Secure');

    const prodHarness = await setup({ config: { shareRateMax: 1000 } });
    const prodOwner = await registerUser(prodHarness, 'prod-owner@example.com', 'password-123', '拥有者');
    const prodPlan = await createPlan(prodHarness, prodOwner.token, '生产分享计划');
    const prodLink = await createShare(prodHarness, prodPlan.planId, prodOwner.token);
    prodHarness.config.isProduction = true;
    try {
      const prodPreview = await prodHarness.request().get(`/s/${prodLink.token}`).set('Accept', 'text/html');
      expect(prodPreview.status).toBe(200);
      expect(String(prodPreview.headers['set-cookie'] ?? '')).toContain('Secure');
    } finally {
      prodHarness.config.isProduction = false;
    }
  });
});
