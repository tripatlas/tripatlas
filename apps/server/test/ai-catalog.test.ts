/**
 * AI 模型目录：在线刷新、本地缓存、失败保留、自动更新配置与维护接口。
 */
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/logger.js';
import {
  createAiCatalogService,
  type AiCatalogService,
  type AiCatalogServiceOptions,
} from '../src/modules/ai/catalogService.js';
import { createHarness, promoteToSuperAdmin, registerUser } from './helpers/harness.js';
import { testConfig } from './helpers/harness.js';

const CUSTOM_MODELS_DEV = {
  'custom-gw': {
    id: 'custom-gw',
    name: 'Custom Gateway',
    api: 'https://api.custom-gw.test/v1',
    models: {
      'custom-model': {
        id: 'custom-model',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'max', 'ultra'] }],
        limit: { output: 50000 },
      },
    },
  },
};

const REASONING_DEFAULTS = {
  v: 1,
  providers: [{
    owners: ['openai'],
    protocol: 'openai_chat',
    endpoint: 'https://api.openai.com/v1',
    sources: ['https://docs.example/'],
    models: { 'gpt-5.2': { level: 'high' } },
  }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const logger = createLogger({ level: 'error', format: 'json' });
const tempDirs: string[] = [];
const services: AiCatalogService[] = [];

function makeService(overrides: Partial<AiCatalogServiceOptions> = {}): {
  service: AiCatalogService;
  dir: string;
  config: ReturnType<typeof testConfig>;
  cachePath: string;
  defaultsPath: string;
  settingsPath: string;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-catalog-'));
  tempDirs.push(dir);
  const config = testConfig(dir);
  const service = createAiCatalogService({ config, logger, ...overrides });
  services.push(service);
  return {
    service,
    dir,
    config,
    cachePath: path.join(dir, 'ai-catalog.json'),
    defaultsPath: path.join(dir, 'ai-reasoning-defaults.json'),
    settingsPath: path.join(dir, 'ai-catalog-settings.json'),
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const service of services.splice(0)) service.stopAutoRefresh();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('模型目录运行时服务', () => {
  it('初始使用随包内置目录并给出默认自动更新状态', () => {
    const { service } = makeService();
    const view = service.getView();
    expect(view.meta.origin).toBe('bundled');
    expect(view.meta.providers).toBeGreaterThan(100);
    expect(view.meta.models).toBeGreaterThan(1000);
    expect(view.meta.autoRefresh).toEqual({ enabled: true, intervalHours: 24 });
    expect(view.meta.nextRefreshAt).not.toBeNull();
    expect(view.meta.lastError).toBeNull();
    expect(view.meta.refreshing).toBe(false);
    expect(view.catalog.reasoningDefaults?.v).toBe(1);
    expect(view.catalog.reasoningDefaults?.providers.length).toBeGreaterThan(0);
    expect(service.current.lookup({ baseUrl: 'https://api.custom-gw.test/v1', model: 'custom-model' }).status).toBe(
      'unknown_provider',
    );
  });

  it('同一实例按文件状态热读默认值，原子替换不合并，删除后回到内置值', () => {
    const fetchImpl = vi.fn(async () => jsonResponse(CUSTOM_MODELS_DEV));
    const { service, defaultsPath } = makeService({ fetchImpl });
    const initial = service.getView();
    const active = service.current;
    const mtime = new Date('2026-12-24T00:00:00.000Z');
    writeFileSync(defaultsPath, JSON.stringify(REASONING_DEFAULTS));
    utimesSync(defaultsPath, mtime, mtime);
    const first = service.getView().catalog.reasoningDefaults;
    expect(first).toEqual(REASONING_DEFAULTS);
    expect(service.getView().catalog.reasoningDefaults).toBe(first);

    // 相同的大小和修改时间也不能掩盖原子替换。
    const next = {
      ...REASONING_DEFAULTS,
      providers: [{ ...REASONING_DEFAULTS.providers[0]!, models: { 'gpt-5.1': { level: 'high' } } }],
    };
    const tempPath = `${defaultsPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(next));
    utimesSync(tempPath, mtime, mtime);
    renameSync(tempPath, defaultsPath);
    const updated = service.getView();
    expect(updated.catalog.reasoningDefaults).toEqual(next);
    expect(updated.catalog.providers).toBe(initial.catalog.providers);
    expect(updated.meta).toMatchObject({
      origin: initial.meta.origin,
      source: initial.meta.source,
      fetchedAt: initial.meta.fetchedAt,
      lastAttemptAt: null,
      lastError: null,
    });
    expect(service.current).toBe(active);
    expect(service.current.payload).not.toHaveProperty('reasoningDefaults');
    expect(fetchImpl).not.toHaveBeenCalled();

    rmSync(defaultsPath);
    expect(service.getView().catalog.reasoningDefaults).toEqual(initial.catalog.reasoningDefaults);
  });

  it('损坏的默认值保留上次有效内容，同一坏文件状态只告警一次且不输出内容或路径', () => {
    const warn = vi.fn();
    const { service, defaultsPath } = makeService({ logger: { ...logger, warn } });
    writeFileSync(defaultsPath, JSON.stringify(REASONING_DEFAULTS));
    expect(service.getView().catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);

    const marker = 'DO_NOT_LOG_DEFAULTS_FIXTURE';
    for (const [index, invalid] of [marker, JSON.stringify({ v: marker, providers: [] })].entries()) {
      writeFileSync(defaultsPath, invalid);
      expect(service.getView().catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
      expect(service.getView().catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
      expect(service.getView().meta.lastError).toBeNull();
      expect(warn).toHaveBeenCalledTimes(index + 1);
    }
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(marker);
    expect(logged).not.toContain(JSON.stringify(defaultsPath).slice(1, -1));

    const repaired = {
      ...REASONING_DEFAULTS,
      providers: [{ ...REASONING_DEFAULTS.providers[0]!, sources: ['https://docs.example/repaired'] }],
    };
    writeFileSync(defaultsPath, JSON.stringify(repaired));
    expect(service.getView().catalog.reasoningDefaults).toEqual(repaired);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('本地默认值文件至多 256 KiB，超限即使内容有效也不替换', () => {
    const warn = vi.fn();
    const { service, defaultsPath } = makeService({ logger: { ...logger, warn } });
    const maxBytes = 256 * 1024;
    const text = JSON.stringify(REASONING_DEFAULTS);
    writeFileSync(defaultsPath, text + ' '.repeat(maxBytes - Buffer.byteLength(text)));
    expect(service.getView().catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
    expect(warn).not.toHaveBeenCalled();

    const next = {
      ...REASONING_DEFAULTS,
      providers: [{ ...REASONING_DEFAULTS.providers[0]!, sources: ['https://docs.example/oversized'] }],
    };
    const nextText = JSON.stringify(next);
    writeFileSync(defaultsPath, nextText + ' '.repeat(maxBytes + 1 - Buffer.byteLength(nextText)));
    expect(service.getView().catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('刷新成功后替换生效目录并落盘缓存，重启优先加载缓存', async () => {
    const fetched: string[] = [];
    const { service, config, cachePath, defaultsPath } = makeService({
      fetchImpl: async (input) => {
        fetched.push(input);
        return jsonResponse(CUSTOM_MODELS_DEV);
      },
    });
    writeFileSync(defaultsPath, JSON.stringify(REASONING_DEFAULTS));
    const view = await service.refresh();
    expect(fetched).toEqual(['https://models.dev/api.json']);
    expect(view.meta.origin).toBe('remote');
    expect(view.meta.source).toBe('https://models.dev/api.json');
    expect(view.meta.providers).toBe(1);
    expect(view.meta.models).toBe(1);
    expect(view.meta.lastError).toBeNull();
    expect(view.meta.lastAttemptAt).not.toBeNull();
    expect(view.catalog.providers[0]?.models['custom-model']?.slice(1)).toEqual([50000]);
    expect(view.catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
    expect(service.current.payload).not.toHaveProperty('reasoningDefaults');
    expect(service.current.lookup({ baseUrl: 'https://api.custom-gw.test/v1', model: 'custom-model' }).status).toBe(
      'found',
    );
    expect(existsSync(cachePath)).toBe(true);
    const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as { v: number; providers: unknown[] };
    expect(cached.v).toBe(1);
    expect(cached.providers).toHaveLength(1);
    expect(cached).not.toHaveProperty('reasoningDefaults');

    // 新实例不联网，直接读取缓存目录。
    const reloaded = createAiCatalogService({ config, logger });
    const reloadedView = reloaded.getView();
    expect(reloadedView.meta.origin).toBe('cache');
    expect(reloadedView.meta.providers).toBe(1);
    expect(reloadedView.catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
    expect(fetched).toHaveLength(1);
    expect(
      reloaded.current.lookup({ baseUrl: 'https://api.custom-gw.test/v1', model: 'custom-model' }).status,
    ).toBe('found');

    // 即使缓存文件出现同名字段，视图也不从能力缓存加载默认值。
    rmSync(defaultsPath);
    writeFileSync(cachePath, JSON.stringify({ ...cached, reasoningDefaults: REASONING_DEFAULTS }));
    const cacheOnlyService = createAiCatalogService({ config, logger });
    const cacheOnly = cacheOnlyService.getView();
    expect(cacheOnly.meta.origin).toBe('cache');
    expect(cacheOnly.catalog.reasoningDefaults).toEqual(service.getView().catalog.reasoningDefaults);
    expect(cacheOnly.catalog.reasoningDefaults).not.toEqual(REASONING_DEFAULTS);
    expect(cacheOnlyService.current.payload).not.toHaveProperty('reasoningDefaults');
  });

  it('刷新失败保留已有目录并记录错误状态，按失败原因返回错误码', async () => {
    const { service } = makeService({
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    await expect(service.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'network' },
    });
    let view = service.getView();
    expect(view.meta.origin).toBe('bundled');
    expect(view.meta.lastError).toContain('无法连接模型目录源');
    expect(view.meta.refreshing).toBe(false);
    expect(view.meta.providers).toBeGreaterThan(100);

    const httpFailure = makeService({
      fetchImpl: async () => jsonResponse({ error: 'down' }, 503),
    });
    await expect(httpFailure.service.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'http_status', status: 503 },
    });
    expect(httpFailure.service.getView().meta.origin).toBe('bundled');
    expect(httpFailure.service.getView().meta.lastError).toContain('HTTP 503');

    const invalid = makeService({ fetchImpl: async () => jsonResponse({ nonsense: true }) });
    await expect(invalid.service.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'invalid_payload' },
    });
    view = invalid.service.getView();
    expect(view.meta.origin).toBe('bundled');
    expect(view.meta.lastError).toContain('模型目录数据无效');
    expect(view.meta.refreshing).toBe(false);
  });

  it('并发刷新共享同一轮请求', async () => {
    let calls = 0;
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { service } = makeService({
      fetchImpl: async () => {
        calls += 1;
        return gate;
      },
    });
    const first = service.refresh();
    const second = service.refresh();
    expect(second).toBe(first);
    expect(service.getView().meta.refreshing).toBe(true);
    expect(calls).toBe(1);
    release(jsonResponse(CUSTOM_MODELS_DEV));
    await first;
    expect(service.getView().meta.refreshing).toBe(false);
    expect(calls).toBe(1);
  });

  it('自动更新配置校验、持久化并驱动下次更新时间', async () => {
    const { service, config, settingsPath } = makeService();
    const updated = await service.updateAutoRefresh({ enabled: true, intervalHours: 12 });
    expect(updated.meta.autoRefresh).toEqual({ enabled: true, intervalHours: 12 });
    expect(updated.meta.nextRefreshAt).not.toBeNull();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ enabled: true, intervalHours: 12 });

    await expect(service.updateAutoRefresh({ enabled: true, intervalHours: 0 })).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
    await expect(service.updateAutoRefresh({ enabled: true, intervalHours: 169 })).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
    await expect(service.updateAutoRefresh({ enabled: true, intervalHours: 1.5 })).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });

    const disabled = await service.updateAutoRefresh({ enabled: false, intervalHours: 12 });
    expect(disabled.meta.nextRefreshAt).toBeNull();

    const reloaded = createAiCatalogService({ config, logger });
    expect(reloaded.getView().meta.autoRefresh).toEqual({ enabled: false, intervalHours: 12 });
  });

  it('自动更新定时器到点刷新，失败或关闭后不形成忙循环', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T00:00:00.000Z'));
    let calls = 0;
    let failNext = false;
    const { service } = makeService({
      fetchImpl: async () => {
        calls += 1;
        if (failNext) return jsonResponse({ error: 'down' }, 503);
        return jsonResponse(CUSTOM_MODELS_DEV);
      },
    });
    await service.updateAutoRefresh({ enabled: true, intervalHours: 1 });
    service.startAutoRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(service.getView().meta.origin).toBe('remote');

    // 一个间隔后再次触发；这次失败后应至少等待一个完整间隔再重试。
    failNext = true;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(service.getView().meta.origin).toBe('remote');
    expect(service.getView().meta.lastError).toContain('HTTP 503');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);

    // 关闭自动更新后不再触发。
    await service.updateAutoRefresh({ enabled: false, intervalHours: 1 });
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    expect(calls).toBe(2);
  });
});

describe('模型目录维护接口', () => {
  it('登录用户可读取共享目录但仅超管可刷新与维护自动更新配置，校验使用当前生效目录', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-catalog-api-'));
    tempDirs.push(dir);
    const config = testConfig(dir);
    let fetchCount = 0;
    const catalog = createAiCatalogService({
      config,
      logger,
      fetchImpl: async () => {
        fetchCount += 1;
        return jsonResponse(CUSTOM_MODELS_DEV);
      },
    });
    const harness = await createHarness({ aiCatalog: catalog });
    try {
      const user = await registerUser(harness, 'catalog-user@example.com');
      const admin = await registerUser(harness, 'catalog-admin@example.com');
      await promoteToSuperAdmin(harness, admin.userId);

      expect((await harness.request().get('/api/ai-catalog')).status).toBe(401);

      const initial = await harness
        .request()
        .get('/api/ai-catalog')
        .set('Authorization', `Bearer ${user.token}`);
      expect(initial.status).toBe(200);
      expect(initial.headers['cache-control']).toBe('private, no-store');
      expect(initial.body.meta.origin).toBe('bundled');
      expect(initial.body.catalog.v).toBe(1);
      expect(initial.body.catalog.reasoningDefaults).toMatchObject({ v: 1, providers: expect.any(Array) });
      expect(initial.body.meta.autoRefresh).toEqual({ enabled: true, intervalHours: 24 });

      writeFileSync(path.join(dir, 'ai-reasoning-defaults.json'), JSON.stringify(REASONING_DEFAULTS));
      const withOverride = await harness
        .request()
        .get('/api/ai-catalog')
        .set('Authorization', `Bearer ${user.token}`);
      expect(withOverride.status).toBe(200);
      expect(withOverride.headers['cache-control']).toBe('private, no-store');
      expect(withOverride.body.catalog.reasoningDefaults).toEqual(REASONING_DEFAULTS);
      expect(fetchCount).toBe(0);

      // 更新前目录未收录自定义模型，保存更不被接受。
      const before = await harness
        .request()
        .post('/api/me/ai-configs')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          protocol: 'openai_chat',
          base_url: 'https://api.custom-gw.test/v1',
          model: 'custom-model',
          reasoning_effort: 'ultra',
          api_key: 'sk-catalog-test',
        });
      expect(before.status).toBe(400);
      expect(before.body.error.code).toBe('AI_CONFIG_INVALID');

      const userRefresh = await harness
        .request()
        .post('/api/ai-catalog/refresh')
        .set('Authorization', `Bearer ${user.token}`)
        .send({});
      expect(userRefresh.status).toBe(403);
      expect(fetchCount).toBe(0);

      const refreshed = await harness
        .request()
        .post('/api/ai-catalog/refresh')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({});
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.meta.origin).toBe('remote');
      expect(refreshed.body.meta.providers).toBe(1);
      expect(fetchCount).toBe(1);

      const created = await harness
        .request()
        .post('/api/me/ai-configs')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          protocol: 'openai_chat',
          base_url: 'https://api.custom-gw.test/v1',
          model: 'custom-model',
          reasoning_effort: 'ultra',
          api_key: 'sk-catalog-test',
        });
      expect(created.status).toBe(201);
      expect(created.body.reasoning_effort).toBe('ultra');

      const unsupported = await harness
        .request()
        .post('/api/me/ai-configs')
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          protocol: 'openai_chat',
          base_url: 'https://api.custom-gw.test/v1',
          model: 'custom-model',
          reasoning_effort: 'none',
          api_key: 'sk-catalog-test',
        });
      expect(unsupported.status).toBe(400);
      expect(unsupported.body.error.code).toBe('AI_CONFIG_INVALID');
      expect(unsupported.body.error.details).toEqual({ field: 'reasoning_effort' });

      const forbidden = await harness
        .request()
        .put('/api/admin/ai-catalog/auto-refresh')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ enabled: true, intervalHours: 12 });
      expect(forbidden.status).toBe(403);

      const saved = await harness
        .request()
        .put('/api/admin/ai-catalog/auto-refresh')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ enabled: true, intervalHours: 12 });
      expect(saved.status).toBe(200);
      expect(saved.body.meta.autoRefresh).toEqual({ enabled: true, intervalHours: 12 });
      expect(saved.body.meta.nextRefreshAt).not.toBeNull();

      const badInterval = await harness
        .request()
        .put('/api/admin/ai-catalog/auto-refresh')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ enabled: true, intervalHours: 0 });
      expect(badInterval.status).toBe(400);
      expect(badInterval.body.error.code).toBe('VALIDATION_FAILED');

      const disabled = await harness
        .request()
        .put('/api/admin/ai-catalog/auto-refresh')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ enabled: false, intervalHours: 12 });
      expect(disabled.status).toBe(200);
      expect(disabled.body.meta.autoRefresh).toEqual({ enabled: false, intervalHours: 12 });
      expect(disabled.body.meta.nextRefreshAt).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });
});
