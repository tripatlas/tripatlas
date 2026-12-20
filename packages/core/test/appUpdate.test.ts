import { describe, expect, it } from 'vitest';
import {
  buildAppUpdateRoutes,
  compareSemverVersions,
  parseAppUpdateManifest,
  rankAppUpdateRoutes,
  routeUrl,
  selectAndroidUpdateArtifact,
  isUpdateNewer,
  createAppUpdateController,
  APP_UPDATE_STORAGE_KEY,
  type AppUpdatePort,
  type AppUpdatePreferencesStore,
} from '../src/appUpdate.js';
import {
  buildClientDownloadRoutes,
  detectClientPlatform,
  parseClientReleaseManifest,
  selectArtifactForPlatform,
} from '../src/clientDownload.js';
import { createCapabilityProfile, hasFeature } from '../src/capabilities.js';

const SHA = 'a'.repeat(64);

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    version: '0.2.0',
    versionCode: 12000,
    tag: 'v0.2.0',
    releasedAt: '2026-01-01T00:00:00.000Z',
    notesUrl: 'https://github.com/tripatlas/tripatlas/releases/tag/v0.2.0',
    probe: { url: 'https://github.com/tripatlas/tripatlas/releases/latest/download/probe.bin', size: 65536 },
    artifacts: [
      {
        platform: 'android',
        kind: 'apk',
        fileName: 'tripatlas-0.2.0.apk',
        url: 'https://github.com/tripatlas/tripatlas/releases/download/v0.2.0/tripatlas-0.2.0.apk',
        aliasUrl: 'https://github.com/tripatlas/tripatlas/releases/latest/download/tripatlas-latest.apk',
        sha256: SHA,
        size: 1024,
        versionCode: 12000,
      },
    ],
    ...overrides,
  };
}

describe('appUpdate 核心规则', () => {
  it('解析 latest.json 并拒绝非法制品', () => {
    const parsed = parseAppUpdateManifest(manifest());
    expect(parsed?.versionCode).toBe(12000);
    expect(selectAndroidUpdateArtifact(parsed!)?.sha256).toBe(SHA);
    expect(parseAppUpdateManifest(manifest({ artifacts: [] }))).toBeNull();
    expect(parseAppUpdateManifest(manifest({ versionCode: 0 }))).toBeNull();
    const badSha = manifest();
    (badSha.artifacts[0] as { sha256: string }).sha256 = 'xyz';
    expect(parseAppUpdateManifest(badSha)).toBeNull();
    const httpUrl = manifest();
    (httpUrl.artifacts[0] as { url: string }).url = 'http://example.com/a.apk';
    expect(parseAppUpdateManifest(httpUrl)).toBeNull();
  });

  it('只提示 versionCode 更高的版本且禁止降级', () => {
    const artifact = selectAndroidUpdateArtifact(parseAppUpdateManifest(manifest())!)!;
    expect(isUpdateNewer(artifact, { versionCode: 1000 })).toBe(true);
    expect(isUpdateNewer(artifact, { versionCode: 12000 })).toBe(false);
    expect(isUpdateNewer(artifact, { versionCode: 13000 })).toBe(false);
    expect(compareSemverVersions('0.2.0', '0.1.0')).toBe(1);
    expect(compareSemverVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareSemverVersions('1.0.0-rc.1', '1.0.0')).toBe(0);
    expect(compareSemverVersions('bad', '1.0.0')).toBeNull();
  });

  it('展开线路并优先选择可达且吞吐更高的镜像', () => {
    const routes = buildAppUpdateRoutes([
      { id: 'gh-proxy', label: 'proxy', prefix: 'https://gh-proxy.com' },
    ]);
    expect(routes.map((route) => route.id)).toEqual(['github', 'gh-proxy']);
    expect(routes[1]?.prefix).toBe('https://gh-proxy.com/');
    expect(routeUrl('https://gh-proxy.com/', 'https://github.com/a/b.apk')).toBe(
      'https://gh-proxy.com/https://github.com/a/b.apk',
    );
    const ranked = rankAppUpdateRoutes(routes, new Map([
      ['github', { ok: true, latencyMs: 100, bytesPerSecond: 1000 }],
      ['gh-proxy', { ok: true, latencyMs: 50, bytesPerSecond: 5000 }],
    ]));
    expect(ranked[0]?.id).toBe('gh-proxy');
  });

  it('自动检查按 24 小时节流且手动检查会更新状态', async () => {
    let now = 1_000_000;
    const prefsRaw = new Map<string, string>();
    const prefs: AppUpdatePreferencesStore = {
      get: async (key) => prefsRaw.get(key) ?? null,
      set: async (key, value) => void prefsRaw.set(key, value),
    };
    let textFetches = 0;
    const port: AppUpdatePort = {
      getAppInfo: async () => ({ versionName: '0.1.0', versionCode: 1000 }),
      probe: async () => ({ ok: true, latencyMs: 10, bytesPerSecond: 1000 }),
      fetchText: async () => {
        textFetches += 1;
        return JSON.stringify(manifest());
      },
      downloadApk: async (request) => {
        request.onProgress?.(512, 1024);
        return { fileRef: 'tripatlas-update-12000.apk', sha256: SHA, size: 1024 };
      },
      canRequestPackageInstalls: async () => true,
      openInstallPermissionSettings: async () => undefined,
      installApk: async () => undefined,
      removeDownload: async () => undefined,
    };
    const controller = createAppUpdateController({
      port,
      prefs,
      clientVersion: '0.1.0',
      now: () => now,
      sources: [{ id: 'github', label: 'GitHub', prefix: '' }],
    });
    await controller.initialize();
    expect(controller.getView().autoCheck).toBe(true);
    expect(controller.getView().currentVersionCode).toBe(1000);

    await controller.autoCheckIfDue();
    expect(controller.getView().phase).toBe('available');
    expect(controller.getView().update?.version).toBe('0.2.0');
    expect(textFetches).toBe(1);

    await controller.autoCheckIfDue();
    expect(textFetches).toBe(1);

    now += 25 * 60 * 60 * 1000;
    await controller.autoCheckIfDue();
    expect(textFetches).toBe(2);

    await controller.setAutoCheck(false);
    now += 25 * 60 * 60 * 1000;
    await controller.autoCheckIfDue();
    expect(textFetches).toBe(2);
    expect(JSON.parse(prefsRaw.get(APP_UPDATE_STORAGE_KEY) ?? '{}').autoCheck).toBe(false);

    await controller.checkNow();
    await controller.downloadAndInstall();
    expect(controller.getView().phase).toBe('downloaded');
    expect(controller.getView().error).toBeNull();
  });

  it('校验失败时进入错误状态', async () => {
    const port: AppUpdatePort = {
      getAppInfo: async () => ({ versionName: '0.1.0', versionCode: 1000 }),
      probe: async () => ({ ok: false, latencyMs: 0 }),
      fetchText: async () => JSON.stringify(manifest()),
      downloadApk: async () => ({ fileRef: 'x.apk', sha256: 'b'.repeat(64), size: 1024 }),
      canRequestPackageInstalls: async () => true,
      openInstallPermissionSettings: async () => undefined,
      installApk: async () => undefined,
      removeDownload: async () => undefined,
    };
    const controller = createAppUpdateController({
      port,
      prefs: { get: async () => null, set: async () => undefined },
      clientVersion: '0.1.0',
      sources: [{ id: 'github', label: 'GitHub', prefix: '' }],
    });
    await controller.initialize();
    await controller.checkNow();
    await controller.downloadAndInstall();
    expect(controller.getView().phase).toBe('error');
    expect(controller.getView().error?.code).toBe('checksum');
  });
});

describe('clientDownload 核心规则', () => {
  it('按浏览器线索推断平台且不支持未知平台', () => {
    expect(detectClientPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120' })).toBe('android');
    expect(detectClientPlatform({ platform: 'MacIntel', maxTouchPoints: 5 })).toBe('ios');
    expect(detectClientPlatform({ userAgentDataPlatform: 'Windows', platform: 'Win32' })).toBe('windows');
    expect(detectClientPlatform({ userAgentDataPlatform: 'Chrome OS' })).toBeNull();
  });

  it('按平台筛选产物且没有对应产物时返回 null', () => {
    const artifact = {
      platform: 'android' as const,
      kind: 'apk' as const,
      fileName: 'tripatlas-latest.apk',
      url: 'https://github.com/tripatlas/tripatlas/releases/latest/download/tripatlas-latest.apk',
      version: 'latest',
    };
    const config = { artifacts: [artifact] };
    expect(selectArtifactForPlatform(config, 'android')).toBe(artifact);
    expect(selectArtifactForPlatform(config, 'windows')).toBeNull();
    expect(selectArtifactForPlatform(config, null)).toBeNull();
  });

  it('展开 GitHub 直连与镜像前缀并去重', () => {
    const routes = buildClientDownloadRoutes(
      {
        platform: 'android',
        kind: 'apk',
        fileName: 'a.apk',
        url: 'https://github.com/a/a.apk',
        version: 'latest',
      },
      [
        { id: 'gh-proxy', label: 'gh-proxy', prefix: 'https://gh-proxy.com' },
        { id: 'github', label: 'GitHub', prefix: '' },
        { id: 'dup', label: 'dup', prefix: 'https://gh-proxy.com/' },
      ],
    );
    expect(routes.map((route) => route.sourceId)).toEqual(['gh-proxy', 'github']);
    expect(routes[0]?.url).toBe('https://gh-proxy.com/https://github.com/a/a.apk');
  });

  it('解析发布清单并忽略非法条目', () => {
    const parsed = parseClientReleaseManifest(manifest());
    expect(parsed?.version).toBe('0.2.0');
    expect(parsed?.artifacts).toHaveLength(1);
    expect(parseClientReleaseManifest({ schemaVersion: 1, version: '', artifacts: [] })).toBeNull();
  });

  it('clientDownload/appUpdate 能力只由宿主选项开启，不进入默认档案', () => {
    const cloud = createCapabilityProfile('cloud');
    expect(hasFeature(cloud, 'clientDownload')).toBe(false);
    expect(hasFeature(cloud, 'appUpdate')).toBe(false);
    const web = createCapabilityProfile('cloud', { clientDownload: true });
    expect(hasFeature(web, 'clientDownload')).toBe(true);
    expect(hasFeature(web, 'appUpdate')).toBe(false);
    const mobile = createCapabilityProfile('local', { appUpdate: true });
    expect(hasFeature(mobile, 'appUpdate')).toBe(true);
    expect(hasFeature(mobile, 'clientDownload')).toBe(false);
  });
});
