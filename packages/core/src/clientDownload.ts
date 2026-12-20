/**
 * 客户端下载的跨端纯规则：平台推断、产物筛选与下载线路构造。
 *
 * 浏览器环境信息由宿主采集后传入（`BrowserPlatformHints`）；共享 UI 不直接读取
 * navigator / window。下载线路是对同一个产物 URL 应用镜像前缀得到的有序候选列表。
 */

/** 当前已支持推断的客户端平台标识。 */
export type ClientPlatformId = 'android' | 'ios' | 'windows' | 'macos' | 'linux';

/** 宿主采集的浏览器平台线索（全部为可选，缺失时按顺序回退）。 */
export interface BrowserPlatformHints {
  readonly userAgentDataPlatform?: string;
  readonly platform?: string;
  readonly userAgent?: string;
  readonly maxTouchPoints?: number;
}

/** 下载线路：镜像前缀 + 固定资产 URL。`prefix` 为空串表示直连源站。 */
export interface ClientDownloadSource {
  readonly id: string;
  readonly label: string;
  readonly prefix: string;
}

/** 某平台的可下载产物（由发布配置注入）。 */
export interface ClientDownloadArtifact {
  readonly platform: ClientPlatformId;
  readonly kind: 'apk' | 'exe' | 'msi' | 'dmg' | 'zip';
  readonly fileName: string;
  readonly url: string;
  readonly version: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly notesUrl?: string;
}

/** 客户端下载配置。 */
export interface ClientDownloadConfig {
  readonly artifacts: readonly ClientDownloadArtifact[];
  readonly sources: readonly ClientDownloadSource[];
  /** 网络测速探针（小文件，随 Release 发布）。未配置时仅做轻量可达性探测。 */
  readonly probe?: { readonly url: string; readonly size: number };
}

/** 已展开的一条下载线路。 */
export interface ClientDownloadRoute {
  readonly sourceId: string;
  readonly label: string;
  readonly url: string;
  readonly direct: boolean;
}

/** 客户端更新版本清单（latest.json）。 */
export interface ClientReleaseManifest {
  readonly schemaVersion: number;
  readonly version: string;
  readonly tag?: string;
  readonly releasedAt?: string;
  readonly notesUrl?: string;
  readonly probe?: { readonly fileName?: string; readonly size?: number; readonly url?: string };
  readonly artifacts: readonly ClientDownloadArtifact[];
}

function normalizePlatform(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * 从宿主提供的浏览器线索推断客户端平台。
 * 优先 UA-CH 的 platform，其次 navigator.platform，再退回 UA 字符串；iPadOS 桌面模式按触摸点识别为 ios。
 */
export function detectClientPlatform(hints: BrowserPlatformHints): ClientPlatformId | null {
  const ua = normalizePlatform(hints.userAgent);
  const uaData = normalizePlatform(hints.userAgentDataPlatform);
  const platform = normalizePlatform(hints.platform);
  const touchPoints = typeof hints.maxTouchPoints === 'number' ? hints.maxTouchPoints : 0;

  const combined = `${uaData} ${platform} ${ua}`;
  if (/android/.test(combined)) return 'android';
  if (/iphone|ipad|ipod/.test(combined)) return 'ios';
  if ((platform === 'macintel' || uaData === 'macos') && touchPoints > 1) return 'ios';
  if (/windows|win32|win64/.test(combined)) return 'windows';
  if (/macos|macintosh|macintel|macppc|mac68k|mac/.test(combined)) return 'macos';
  if (/cros/.test(combined)) return null;
  if (/linux|x11/.test(combined)) return 'linux';
  return null;
}

/** 按平台筛选第一个匹配产物；没有对应平台产物时返回 null（UI 隐藏入口）。 */
export function selectArtifactForPlatform(
  config: Pick<ClientDownloadConfig, 'artifacts'>,
  platform: ClientPlatformId | null,
): ClientDownloadArtifact | null {
  if (!platform) return null;
  return config.artifacts.find((artifact) => artifact.platform === platform) ?? null;
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/** 按配置顺序展开下载线路：直连源站 + 各镜像前缀；去重并忽略空 URL。 */
export function buildClientDownloadRoutes(
  artifact: ClientDownloadArtifact,
  sources: readonly ClientDownloadSource[],
): ClientDownloadRoute[] {
  const routes: ClientDownloadRoute[] = [];
  const seen = new Set<string>();
  const ordered: ClientDownloadSource[] =
    sources.length > 0 ? [...sources] : [{ id: 'github', label: 'GitHub', prefix: '' }];
  if (!ordered.some((source) => normalizePrefix(source.prefix) === '')) {
    ordered.unshift({ id: 'github', label: 'GitHub', prefix: '' });
  }
  for (const source of ordered) {
    const prefix = normalizePrefix(source.prefix);
    const url = prefix ? `${prefix}${artifact.url}` : artifact.url;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    routes.push({ sourceId: source.id, label: source.label, url, direct: prefix === '' });
  }
  return routes;
}

/** 解析并校验 latest.json；字段缺失或版本为空时返回 null。 */
export function parseClientReleaseManifest(raw: unknown): ClientReleaseManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const version = typeof record['version'] === 'string' ? record['version'].trim() : '';
  if (!version || typeof record['schemaVersion'] !== 'number' || !Array.isArray(record['artifacts'])) {
    return null;
  }
  const artifacts: ClientDownloadArtifact[] = [];
  for (const item of record['artifacts']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    const platform = a['platform'];
    const kind = a['kind'];
    const fileName = typeof a['fileName'] === 'string' ? a['fileName'].trim() : '';
    const url = typeof a['url'] === 'string' ? a['url'].trim() : '';
    if (
      typeof platform !== 'string' ||
      !['android', 'ios', 'windows', 'macos', 'linux'].includes(platform) ||
      typeof kind !== 'string' ||
      !['apk', 'exe', 'msi', 'dmg', 'zip'].includes(kind) ||
      !fileName ||
      !url
    ) {
      continue;
    }
    const artifact: ClientDownloadArtifact = {
      platform: platform as ClientPlatformId,
      kind: kind as ClientDownloadArtifact['kind'],
      fileName,
      url,
      version: typeof a['version'] === 'string' && a['version'].trim() ? a['version'].trim() : version,
    };
    if (typeof a['sha256'] === 'string' && a['sha256'].trim()) {
      (artifact as { sha256?: string }).sha256 = a['sha256'].trim();
    }
    if (typeof a['size'] === 'number' && Number.isFinite(a['size']) && a['size'] > 0) {
      (artifact as { size?: number }).size = a['size'];
    }
    if (typeof a['notesUrl'] === 'string' && a['notesUrl'].trim()) {
      (artifact as { notesUrl?: string }).notesUrl = a['notesUrl'].trim();
    }
    artifacts.push(artifact);
  }
  if (artifacts.length === 0) return null;
  const manifest: ClientReleaseManifest = {
    schemaVersion: record['schemaVersion'] as number,
    version,
    artifacts,
  };
  const out = manifest as {
    tag?: string;
    releasedAt?: string;
    notesUrl?: string;
    probe?: { fileName?: string; size?: number; url?: string };
  };
  if (typeof record['tag'] === 'string') out.tag = record['tag'];
  if (typeof record['releasedAt'] === 'string') out.releasedAt = record['releasedAt'];
  if (typeof record['notesUrl'] === 'string') out.notesUrl = record['notesUrl'];
  const probeRaw = record['probe'];
  if (probeRaw && typeof probeRaw === 'object' && !Array.isArray(probeRaw)) {
    const probe = probeRaw as Record<string, unknown>;
    const parsed: { fileName?: string; size?: number; url?: string } = {};
    if (typeof probe['fileName'] === 'string') parsed.fileName = probe['fileName'];
    if (typeof probe['size'] === 'number' && Number.isFinite(probe['size'])) parsed.size = probe['size'];
    if (typeof probe['url'] === 'string') parsed.url = probe['url'];
    out.probe = parsed;
  }
  return manifest;
}
