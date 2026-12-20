/**
 * Android 客户端更新核心规则：清单解析、版本比较、线路排序与更新状态机。
 *
 * 不依赖 React、浏览器或原生实现；宿主注入 `AppUpdatePort`、设备级偏好存储与时钟。
 * 更新检查与 APK 下载只访问公开的 GitHub Releases 与配置的镜像地址，与自托管服务端无关。
 */
import type {
  AppUpdateAppInfo,
  AppUpdateDownloadResult,
  AppUpdatePort,
  AppUpdateProbeResult,
} from './ports/appUpdate.js';

export type { AppUpdatePort } from './ports/appUpdate.js';

export const APP_UPDATE_MANIFEST_URL =
  'https://github.com/tripatlas/tripatlas/releases/latest/download/latest.json';
export const APP_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const APP_UPDATE_MAX_APK_BYTES = 200 * 1024 * 1024;
export const APP_UPDATE_MANIFEST_MAX_BYTES = 256 * 1024;
export const APP_UPDATE_TIMEOUT_MS = 15_000;
export const APP_UPDATE_PROBE_TIMEOUT_MS = 2_500;
export const APP_UPDATE_PROBE_RANGE_BYTES = 128 * 1024;
export const APP_UPDATE_STORAGE_KEY = 'tripatlas.appUpdate.v1';

/** 允许下载清单与安装包的主机白名单（含 GitHub 资产重定向域名）。 */
export const APP_UPDATE_ALLOWED_HOSTS: readonly string[] = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'gh-proxy.com',
  'ghproxy.xyz',
  'ghproxy.io',
  'fastgit.cc',
];

/** 更新下载线路：镜像前缀 + 固定 GitHub Release URL。 */
export interface AppUpdateSource {
  readonly id: string;
  readonly label: string;
  readonly prefix: string;
}

/** 默认线路：GitHub 直连与公开镜像前缀（不包含已失效的代理）。 */
export const DEFAULT_APP_UPDATE_SOURCES: readonly AppUpdateSource[] = [
  { id: 'github', label: 'GitHub', prefix: '' },
  { id: 'gh-proxy', label: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
  { id: 'ghproxy-xyz', label: 'ghproxy.xyz', prefix: 'https://ghproxy.xyz/' },
  { id: 'ghproxy-io', label: 'ghproxy.io', prefix: 'https://ghproxy.io/' },
  { id: 'fastgit-cc', label: 'fastgit.cc', prefix: 'https://fastgit.cc/' },
];

/** 清单中的 Android APK 产物。 */
export interface AppUpdateArtifact {
  readonly platform: 'android';
  readonly kind: 'apk';
  readonly fileName: string;
  readonly url: string;
  readonly aliasFileName?: string;
  readonly aliasUrl?: string;
  readonly sha256: string;
  readonly size: number;
  readonly versionCode: number;
  readonly version: string;
}

/** 已校验的 latest.json 清单。 */
export interface AppUpdateManifest {
  readonly schemaVersion: number;
  readonly version: string;
  readonly versionCode: number;
  readonly tag?: string;
  readonly releasedAt?: string;
  readonly notesUrl?: string;
  readonly probe?: { readonly url?: string; readonly size?: number };
  readonly artifacts: readonly AppUpdateArtifact[];
}

/** 更新错误码。 */
export type AppUpdateErrorCode =
  | 'network'
  | 'manifest'
  | 'checksum'
  | 'permission'
  | 'unsupported'
  | 'unknown';

/** 更新失败信息。 */
export interface AppUpdateError {
  readonly code: AppUpdateErrorCode;
  readonly message: string;
}

/** 更新流程阶段。 */
export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

/** 可用更新信息。 */
export interface AvailableAppUpdate {
  readonly version: string;
  readonly versionCode: number;
  readonly size: number;
  readonly releasedAt: string | null;
  readonly notesUrl: string | null;
  readonly sourceId: string;
  readonly sourceLabel: string;
}

/** 可持久化的更新偏好（设备级，不随本地空间变化）。 */
export interface AppUpdatePreferences {
  readonly autoCheck: boolean;
  readonly lastCheckAt: number | null;
  readonly selectedSourceId: string | null;
}

/** 设备级键值存储（由宿主注入）。 */
export interface AppUpdatePreferencesStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/** 共享 UI 读取的更新视图快照。 */
export interface AppUpdateView {
  readonly phase: AppUpdatePhase;
  readonly currentVersion: string;
  readonly currentVersionCode: number | null;
  readonly autoCheck: boolean;
  readonly update: AvailableAppUpdate | null;
  readonly download: { readonly received: number; readonly total: number | null } | null;
  readonly permissionRequired: boolean;
  readonly error: AppUpdateError | null;
}

/** 应用更新服务（仅移动宿主注入；Web 不注入、不展示入口）。 */
export interface AppUpdateService {
  getView(): AppUpdateView;
  subscribe(listener: () => void): () => void;
  initialize(): Promise<void>;
  autoCheckIfDue(): Promise<void>;
  checkNow(options?: { silent?: boolean }): Promise<void>;
  setAutoCheck(enabled: boolean): Promise<void>;
  selectSource(sourceId: string): void;
  downloadAndInstall(): Promise<void>;
  installDownloaded(): Promise<void>;
  openInstallPermissionSettings(): Promise<void>;
  retry(): Promise<void>;
  dispose(): void;
}

interface SemverParts {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(value: string): SemverParts | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** 比较语义化版本号（忽略预发布标识）；无法解析时返回 null。 */
export function compareSemverVersions(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;
  return 0;
}

function isHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 解析并校验 latest.json；缺少 Android APK 或校验值非法时返回 null。 */
export function parseAppUpdateManifest(raw: unknown): AppUpdateManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const version = typeof record['version'] === 'string' ? record['version'].trim() : '';
  const versionCode = record['versionCode'];
  if (
    !version ||
    parseSemver(version) === null ||
    record['schemaVersion'] !== 1 ||
    typeof versionCode !== 'number' ||
    !Number.isSafeInteger(versionCode) ||
    versionCode <= 0 ||
    !Array.isArray(record['artifacts'])
  ) {
    return null;
  }
  const artifacts: AppUpdateArtifact[] = [];
  for (const item of record['artifacts']) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    const fileName = typeof a['fileName'] === 'string' ? a['fileName'].trim() : '';
    const url = typeof a['url'] === 'string' ? a['url'].trim() : '';
    const sha256 = typeof a['sha256'] === 'string' ? a['sha256'].trim().toLowerCase() : '';
    const size = a['size'];
    const artifactVersionCode = typeof a['versionCode'] === 'number' ? a['versionCode'] : versionCode;
    if (
      a['platform'] !== 'android' ||
      a['kind'] !== 'apk' ||
      !fileName ||
      !isHttpsUrl(url) ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > APP_UPDATE_MAX_APK_BYTES ||
      !Number.isSafeInteger(artifactVersionCode) ||
      artifactVersionCode <= 0
    ) {
      continue;
    }
    const artifact: {
      platform: 'android';
      kind: 'apk';
      fileName: string;
      url: string;
      sha256: string;
      size: number;
      versionCode: number;
      version: string;
      aliasFileName?: string;
      aliasUrl?: string;
    } = {
      platform: 'android',
      kind: 'apk',
      fileName,
      url,
      sha256,
      size,
      versionCode: artifactVersionCode,
      version,
    };
    if (typeof a['aliasFileName'] === 'string' && a['aliasFileName'].trim()) {
      artifact.aliasFileName = a['aliasFileName'].trim();
    }
    if (typeof a['aliasUrl'] === 'string' && isHttpsUrl(a['aliasUrl'].trim())) {
      artifact.aliasUrl = a['aliasUrl'].trim();
    }
    artifacts.push(artifact);
  }
  if (artifacts.length === 0) return null;
  const manifest: {
    schemaVersion: number;
    version: string;
    versionCode: number;
    artifacts: readonly AppUpdateArtifact[];
    tag?: string;
    releasedAt?: string;
    notesUrl?: string;
    probe?: { url?: string; size?: number };
  } = { schemaVersion: 1, version, versionCode, artifacts };
  if (typeof record['tag'] === 'string' && record['tag'].trim()) manifest.tag = record['tag'].trim();
  if (typeof record['releasedAt'] === 'string' && record['releasedAt'].trim()) manifest.releasedAt = record['releasedAt'].trim();
  if (typeof record['notesUrl'] === 'string' && record['notesUrl'].trim()) manifest.notesUrl = record['notesUrl'].trim();
  const probeRaw = record['probe'];
  if (probeRaw && typeof probeRaw === 'object' && !Array.isArray(probeRaw)) {
    const probe = probeRaw as Record<string, unknown>;
    const parsed: { url?: string; size?: number } = {};
    if (typeof probe['url'] === 'string' && isHttpsUrl(probe['url'])) parsed.url = probe['url'];
    if (typeof probe['size'] === 'number' && Number.isFinite(probe['size']) && probe['size'] > 0) parsed.size = probe['size'];
    manifest.probe = parsed;
  }
  return manifest;
}

/** 选择 Android APK 产物（优先校验通过的条目）。 */
export function selectAndroidUpdateArtifact(manifest: AppUpdateManifest): AppUpdateArtifact | null {
  return manifest.artifacts.find((artifact) => artifact.platform === 'android' && artifact.kind === 'apk') ?? null;
}

/** 判断清单是否比当前安装版本更新；相同或更旧版本不提示升级（禁止降级）。 */
export function isUpdateNewer(
  artifact: Pick<AppUpdateArtifact, 'versionCode'>,
  current: Pick<AppUpdateAppInfo, 'versionCode'>,
): boolean {
  return artifact.versionCode > current.versionCode;
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/** 展开更新线路：始终包含 GitHub 直连，并去重。 */
export function buildAppUpdateRoutes(sources: readonly AppUpdateSource[]): Array<AppUpdateSource & { direct: boolean }> {
  const ordered = sources.length > 0 ? [...sources] : [...DEFAULT_APP_UPDATE_SOURCES];
  if (!ordered.some((source) => normalizePrefix(source.prefix) === '')) {
    ordered.unshift({ id: 'github', label: 'GitHub', prefix: '' });
  }
  const seen = new Set<string>();
  const routes: Array<AppUpdateSource & { direct: boolean }> = [];
  for (const source of ordered) {
    const prefix = normalizePrefix(source.prefix);
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    routes.push({ id: source.id, label: source.label, prefix, direct: prefix === '' });
  }
  return routes;
}

/** 将源站 URL 套用到线路前缀。 */
export function routeUrl(prefix: string, sourceUrl: string): string {
  const normalized = normalizePrefix(prefix);
  return normalized ? `${normalized}${sourceUrl}` : sourceUrl;
}

/** 对探测结果排序：可达优先，其次按吞吐/延迟；全部不可达时保留配置顺序。 */
export function rankAppUpdateRoutes<T extends { id: string; prefix: string; direct: boolean }>(
  routes: readonly T[],
  probes: ReadonlyMap<string, AppUpdateProbeResult | null>,
): T[] {
  const indexed = routes.map((route, order) => ({ route, order, probe: probes.get(route.id) ?? null }));
  const reachable = indexed.filter((item) => item.probe?.ok === true);
  const unreachable = indexed.filter((item) => item.probe?.ok !== true);
  reachable.sort((a, b) => {
    const pa = a.probe!;
    const pb = b.probe!;
    const rateA = pa.bytesPerSecond && pa.bytesPerSecond > 0 ? pa.bytesPerSecond : null;
    const rateB = pb.bytesPerSecond && pb.bytesPerSecond > 0 ? pb.bytesPerSecond : null;
    if (rateA !== null && rateB !== null && rateA !== rateB) return rateB - rateA;
    if (rateA !== null && rateB === null) return -1;
    if (rateA === null && rateB !== null) return 1;
    if (pa.latencyMs !== pb.latencyMs) return pa.latencyMs - pb.latencyMs;
    return a.order - b.order;
  });
  unreachable.sort((a, b) => a.order - b.order);
  return [...reachable, ...unreachable].map((item) => item.route);
}

/** 更新控制器依赖。 */
export interface AppUpdateControllerDeps {
  readonly port: AppUpdatePort;
  readonly prefs: AppUpdatePreferencesStore;
  readonly clientVersion: string;
  readonly sources?: readonly AppUpdateSource[];
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly checkIntervalMs?: number;
  readonly manifestUrl?: string;
}

const DEFAULT_PREFS: AppUpdatePreferences = { autoCheck: true, lastCheckAt: null, selectedSourceId: null };

function parsePrefs(raw: string | null): AppUpdatePreferences {
  if (!raw) return { ...DEFAULT_PREFS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      autoCheck: parsed['autoCheck'] !== false,
      lastCheckAt: typeof parsed['lastCheckAt'] === 'number' && Number.isFinite(parsed['lastCheckAt']) ? parsed['lastCheckAt'] : null,
      selectedSourceId: typeof parsed['selectedSourceId'] === 'string' ? parsed['selectedSourceId'] : null,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function errorCodeOf(cause: unknown): string {
  if (cause && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

function describeUpdateError(cause: unknown): AppUpdateError {
  const code = errorCodeOf(cause).toUpperCase();
  if (code === 'CHECKSUM_MISMATCH' || code === 'SIZE_MISMATCH') {
    return { code: 'checksum', message: '安装包校验失败，请重试下载' };
  }
  if (code === 'PERMISSION_REQUIRED' || code === 'INSTALL_PERMISSION_REQUIRED') {
    return { code: 'permission', message: '需要允许安装未知来源应用后重试' };
  }
  if (code === 'HOST_NOT_ALLOWED' || code === 'HTTPS_REQUIRED') {
    return { code: 'network', message: '更新地址不受信任，请稍后重试' };
  }
  const message = cause instanceof Error ? cause.message : '';
  if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'HTTP_ERROR' || /network|timeout|failed to fetch|unable to resolve host/i.test(message)) {
    return { code: 'network', message: '网络不可用或下载超时，请稍后重试' };
  }
  if (code === 'MANIFEST_INVALID' || code === 'MANIFEST_UNAVAILABLE') {
    return { code: 'manifest', message: '未获取到有效的版本清单，请稍后重试' };
  }
  return { code: 'unknown', message: '检查或安装更新失败，请稍后重试' };
}

/** 创建更新控制器；UI 通过 `getView`/`subscribe` 读取状态。 */
export function createAppUpdateController(deps: AppUpdateControllerDeps): AppUpdateService {
  const { port, prefs: store, clientVersion } = deps;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const intervalMs = deps.checkIntervalMs ?? APP_UPDATE_CHECK_INTERVAL_MS;
  const manifestUrl = deps.manifestUrl ?? APP_UPDATE_MANIFEST_URL;
  const routes = buildAppUpdateRoutes(deps.sources ?? DEFAULT_APP_UPDATE_SOURCES);

  let prefs: AppUpdatePreferences = { ...DEFAULT_PREFS };
  let appInfo: AppUpdateAppInfo | null = null;
  let manifest: AppUpdateManifest | null = null;
  let artifact: AppUpdateArtifact | null = null;
  let downloaded: AppUpdateDownloadResult | null = null;
  let selectedRouteId: string = routes[0]?.id ?? 'github';
  let inflight: Promise<void> | null = null;
  let disposed = false;
  let prefsLoaded = false;
  const listeners = new Set<() => void>();

  let view: AppUpdateView = {
    phase: 'idle',
    currentVersion: clientVersion,
    currentVersionCode: null,
    autoCheck: true,
    update: null,
    download: null,
    permissionRequired: false,
    error: null,
  };

  function emit(patch: Partial<AppUpdateView>): void {
    if (disposed) return;
    view = { ...view, ...patch };
    for (const listener of [...listeners]) listener();
  }

  async function savePrefs(next: AppUpdatePreferences): Promise<void> {
    prefs = next;
    emit({ autoCheck: next.autoCheck });
    try {
      await store.set(APP_UPDATE_STORAGE_KEY, JSON.stringify(next));
    } catch (cause) {
      log(`appUpdate.prefs.save.failed=${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function ensureInitialized(): Promise<AppUpdateAppInfo> {
    if (appInfo) return appInfo;
    appInfo = await port.getAppInfo();
    emit({ currentVersion: appInfo.versionName, currentVersionCode: appInfo.versionCode });
    return appInfo;
  }

  function pickRoute(sourceId: string | null): string {
    return routes.some((route) => route.id === sourceId) ? (sourceId as string) : selectedRouteId;
  }

  async function probeRoute(route: (typeof routes)[number], probeSourceUrl: string | null): Promise<AppUpdateProbeResult | null> {
    const target = routeUrl(route.prefix, probeSourceUrl || manifestUrl);
    try {
      return await port.probe(target, {
        timeoutMs: APP_UPDATE_PROBE_TIMEOUT_MS,
        rangeBytes: APP_UPDATE_PROBE_RANGE_BYTES,
      });
    } catch {
      return null;
    }
  }

  async function fetchManifestFrom(
    route: (typeof routes)[number],
  ): Promise<{ manifest: AppUpdateManifest; artifact: AppUpdateArtifact }> {
    const text = await port.fetchText(routeUrl(route.prefix, manifestUrl), {
      timeoutMs: APP_UPDATE_TIMEOUT_MS,
      maxBytes: APP_UPDATE_MANIFEST_MAX_BYTES,
      allowedHosts: [...APP_UPDATE_ALLOWED_HOSTS],
    });
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw Object.assign(new Error('版本清单不是有效 JSON'), { code: 'MANIFEST_INVALID' });
    }
    const parsed = parseAppUpdateManifest(raw);
    if (!parsed) throw Object.assign(new Error('版本清单字段无效'), { code: 'MANIFEST_INVALID' });
    const found = selectAndroidUpdateArtifact(parsed);
    if (!found) throw Object.assign(new Error('版本清单缺少 Android 安装包'), { code: 'MANIFEST_INVALID' });
    return { manifest: parsed, artifact: found };
  }

  async function performCheck(silent: boolean): Promise<void> {
    const info = await ensureInitialized();
    if (!silent) emit({ phase: 'checking', error: null, permissionRequired: false });
    let ranked = routes;
    // 先用固定探测文件对各线路测速；探测文件不可用时仍按顺序尝试拉取清单。
    const probes = new Map<string, AppUpdateProbeResult | null>();
    const probeUrl = manifest?.probe?.url ?? null;
    await Promise.all(
      routes.map(async (route) => {
        probes.set(route.id, await probeRoute(route, probeUrl));
      }),
    );
    ranked = rankAppUpdateRoutes(routes, probes);
    const preferred = ranked.find((route) => route.id === pickRoute(prefs.selectedSourceId)) ?? ranked[0];
    const ordered = preferred ? [preferred, ...ranked.filter((route) => route.id !== preferred.id)] : ranked;

    let fetched: { manifest: AppUpdateManifest; artifact: AppUpdateArtifact; routeId: string } | null = null;
    let lastError: unknown = null;
    for (const route of ordered) {
      try {
        const result = await fetchManifestFrom(route);
        fetched = { ...result, routeId: route.id };
        break;
      } catch (cause) {
        lastError = cause;
      }
    }
    if (!fetched) {
      throw lastError ?? Object.assign(new Error('无法获取版本清单'), { code: 'MANIFEST_UNAVAILABLE' });
    }
    const checkedAt = now();
    await savePrefs({ ...prefs, lastCheckAt: checkedAt, selectedSourceId: fetched.routeId });
    selectedRouteId = fetched.routeId;
    manifest = fetched.manifest;
    artifact = fetched.artifact;
    downloaded = null;
    const routeMeta = routes.find((route) => route.id === fetched!.routeId) ?? { id: fetched.routeId, label: fetched.routeId };
    const available = isUpdateNewer(fetched.artifact, info);
    if (!available) {
      emit({
        phase: 'up-to-date',
        update: null,
        download: null,
        permissionRequired: false,
        error: null,
      });
      return;
    }
    emit({
      phase: 'available',
      update: {
        version: fetched.manifest.version,
        versionCode: fetched.artifact.versionCode,
        size: fetched.artifact.size,
        releasedAt: fetched.manifest.releasedAt ?? null,
        notesUrl: fetched.manifest.notesUrl ?? null,
        sourceId: routeMeta.id,
        sourceLabel: routeMeta.label,
      },
      download: null,
      permissionRequired: false,
      error: null,
    });
  }

  async function runCheck(silent: boolean): Promise<void> {
    const previousPhase = view.phase;
    try {
      await performCheck(silent);
    } catch (cause) {
      log(`appUpdate.check.failed=${cause instanceof Error ? cause.message : String(cause)}`);
      if (silent) {
        emit({ phase: previousPhase === 'checking' ? 'idle' : previousPhase });
      } else {
        emit({ phase: 'error', error: describeUpdateError(cause) });
      }
    }
  }

  async function performDownload(): Promise<void> {
    const info = await ensureInitialized();
    if (!manifest || !artifact || !isUpdateNewer(artifact, info)) {
      emit({ phase: 'up-to-date', update: null });
      return;
    }
    const preferred = routes.find((route) => route.id === pickRoute(prefs.selectedSourceId)) ?? routes[0];
    const ordered = preferred ? [preferred, ...routes.filter((route) => route.id !== preferred.id)] : routes;
    let lastError: unknown = null;
    for (const route of ordered) {
      try {
        emit({
          phase: 'downloading',
          error: null,
          permissionRequired: false,
          download: { received: 0, total: artifact.size },
        });
        const result = await port.downloadApk({
          url: routeUrl(route.prefix, artifact.url),
          fileName: `tripatlas-update-${artifact.versionCode}.apk`,
          expectedSha256: artifact.sha256,
          expectedSize: artifact.size,
          maxBytes: APP_UPDATE_MAX_APK_BYTES,
          timeoutMs: APP_UPDATE_TIMEOUT_MS,
          allowedHosts: [...APP_UPDATE_ALLOWED_HOSTS],
          onProgress: (received, total) => {
            if (view.phase === 'downloading') {
              emit({ download: { received, total: total ?? artifact?.size ?? null } });
            }
          },
        });
        if (result.sha256.toLowerCase() !== artifact.sha256.toLowerCase()) {
          throw Object.assign(new Error('安装包校验失败'), { code: 'CHECKSUM_MISMATCH' });
        }
        downloaded = result;
        selectedRouteId = route.id;
        if (prefs.selectedSourceId !== route.id) {
          await savePrefs({ ...prefs, selectedSourceId: route.id });
        }
        emit({
          phase: 'downloaded',
          update: view.update
            ? { ...view.update, sourceId: route.id, sourceLabel: route.label }
            : view.update,
          download: { received: result.size, total: result.size },
          permissionRequired: false,
          error: null,
        });
        return;
      } catch (cause) {
        lastError = cause;
        log(`appUpdate.download.failed route=${route.id} code=${errorCodeOf(cause)}`);
        if (downloaded) {
          await port.removeDownload(downloaded.fileRef).catch(() => undefined);
          downloaded = null;
        }
      }
    }
    throw lastError ?? Object.assign(new Error('未知错误'), { code: 'UNKNOWN' });
  }

  async function performInstall(): Promise<void> {
    if (!downloaded) throw Object.assign(new Error('尚未下载安装包'), { code: 'NO_DOWNLOAD' });
    const allowed = await port.canRequestPackageInstalls();
    if (!allowed) {
      emit({ permissionRequired: true, error: null });
      await port.openInstallPermissionSettings();
      return;
    }
    emit({ phase: 'installing', permissionRequired: false, error: null });
    try {
      await port.installApk(downloaded.fileRef);
    } catch (cause) {
      if (errorCodeOf(cause).toUpperCase() === 'PERMISSION_REQUIRED') {
        emit({ phase: 'downloaded', permissionRequired: true, error: null });
        await port.openInstallPermissionSettings().catch(() => undefined);
        return;
      }
      throw cause;
    }
    emit({ phase: 'downloaded', permissionRequired: false, error: null });
  }

  async function initializeInternal(): Promise<void> {
    if (!prefsLoaded) {
      try {
        prefs = parsePrefs(await store.get(APP_UPDATE_STORAGE_KEY).catch(() => null));
      } catch {
        prefs = { ...DEFAULT_PREFS };
      }
      prefsLoaded = true;
      selectedRouteId = pickRoute(prefs.selectedSourceId);
      emit({ autoCheck: prefs.autoCheck });
    }
    try {
      await ensureInitialized();
    } catch (cause) {
      log(`appUpdate.info.failed=${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  const service: AppUpdateService = {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize: initializeInternal,
    async autoCheckIfDue() {
      if (disposed) return;
      if (!prefsLoaded) await initializeInternal();
      if (!prefs.autoCheck) return;
      const last = prefs.lastCheckAt;
      if (typeof last === 'number' && now() - last < intervalMs) return;
      if (inflight) return inflight;
      inflight = runCheck(true).finally(() => {
        inflight = null;
      });
      return inflight;
    },
    async checkNow(options) {
      if (disposed) return;
      if (inflight) await inflight;
      if (!prefsLoaded) await initializeInternal();
      inflight = runCheck(Boolean(options?.silent)).finally(() => {
        inflight = null;
      });
      return inflight;
    },
    async setAutoCheck(enabled) {
      await savePrefs({ ...prefs, autoCheck: enabled });
    },
    selectSource(sourceId) {
      if (!routes.some((route) => route.id === sourceId)) return;
      selectedRouteId = sourceId;
      if (view.update) {
        const route = routes.find((item) => item.id === sourceId)!;
        emit({ update: { ...view.update, sourceId: route.id, sourceLabel: route.label } });
      }
      void savePrefs({ ...prefs, selectedSourceId: sourceId });
    },
    async downloadAndInstall() {
      if (disposed || inflight) return;
      inflight = (async () => {
        try {
          if (!manifest || !artifact || !downloaded) await performDownload();
          await performInstall();
        } catch (cause) {
          log(`appUpdate.install.failed=${cause instanceof Error ? cause.message : String(cause)}`);
          emit({ phase: 'error', error: describeUpdateError(cause) });
        }
      })().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    async installDownloaded() {
      if (disposed || inflight || !downloaded) return;
      inflight = performInstall()
        .catch((cause) => {
          log(`appUpdate.install.failed=${cause instanceof Error ? cause.message : String(cause)}`);
          emit({ phase: 'error', error: describeUpdateError(cause) });
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    async openInstallPermissionSettings() {
      await port.openInstallPermissionSettings().catch(() => undefined);
    },
    async retry() {
      if (view.phase === 'downloaded' && downloaded) {
        await service.installDownloaded();
        return;
      }
      if (view.phase === 'error' && downloaded) {
        emit({ phase: 'downloaded', error: null });
        await service.installDownloaded();
        return;
      }
      await service.checkNow();
    },
    dispose() {
      disposed = true;
      listeners.clear();
      if (downloaded) void port.removeDownload(downloaded.fileRef).catch(() => undefined);
    },
  };
  return service;
}
