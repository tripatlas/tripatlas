/**
 * AI 模型目录运行时服务。
 *
 * 【数据流】随包内置目录（离线兜底）→ 数据目录缓存（上次在线更新）→ 远端 models.dev。
 * 在线更新成功后原子替换内存目录并落盘缓存；失败保留当前目录，只记录错误状态。
 * 自动更新开关与间隔由超管在 AI 配置界面维护，持久化在 `DATA_DIR/ai-catalog-settings.json`。
 * 推理默认值独立于能力目录，仅在组装对外视图时检查数据目录中的覆盖文件。
 */
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';

import {
  AI_CATALOG_REFRESH_MAX_HOURS,
  AI_CATALOG_REFRESH_MIN_HOURS,
  buildAiCatalogPayload,
  buildAiCatalogSnapshot,
  createAiCatalog,
  getBundledAiCatalog,
  getBundledReasoningDefaults,
  parseReasoningDefaults,
  type AiCatalog,
  type AiCatalogAutoRefreshSettings,
  type AiCatalogOrigin,
  type AiCatalogView,
  type AiReasoningDefaults,
} from '@tripatlas/core/ai';

import type { Config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../logger.js';

const CATALOG_CACHE_FILE = 'ai-catalog.json';
const REASONING_DEFAULTS_FILE = 'ai-reasoning-defaults.json';
const REASONING_DEFAULTS_MAX_BYTES = 256 * 1024;
const SETTINGS_FILE = 'ai-catalog-settings.json';
const DEFAULT_INTERVAL_HOURS = 24;

/** 在线模型目录响应体上限（字节），避免异常源或超大响应耗尽内存。 */
export const AI_CATALOG_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** 校验目录源地址协议（只允许 http / https，拒绝 data:/file: 等非网络协议）。 */
function normalizeCatalogSourceUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(
      502,
      'AI_CATALOG_REFRESH_FAILED',
      { reason: 'invalid_source' },
      '模型目录源地址无效，当前继续使用已有目录。',
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError(
      502,
      'AI_CATALOG_REFRESH_FAILED',
      { reason: 'invalid_source' },
      '模型目录源地址只支持 http(s) 协议，当前继续使用已有目录。',
    );
  }
  if (url.username || url.password) {
    throw new AppError(
      502,
      'AI_CATALOG_REFRESH_FAILED',
      { reason: 'invalid_source' },
      '模型目录源地址不能包含账号或密码，当前继续使用已有目录。',
    );
  }
  return url.toString();
}

function catalogTooLargeError(maxBytes: number): AppError {
  return new AppError(
    502,
    'AI_CATALOG_REFRESH_FAILED',
    { reason: 'too_large', max_bytes: maxBytes },
    `模型目录响应超过 ${maxBytes} 字节上限，当前继续使用已有目录。`,
  );
}

/** 按上限读取响应正文；超过上限立即取消读取并拒绝。 */
async function readCatalogBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw catalogTooLargeError(maxBytes);
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw catalogTooLargeError(maxBytes);
    return buffer.toString('utf8');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw catalogTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 超限取消后锁可能已释放。
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/** 服务端目录服务依赖。 */
export interface AiCatalogServiceOptions {
  config: Pick<Config, 'dataDir' | 'aiCatalogSourceUrl' | 'aiCatalogRefreshIntervalMs' | 'aiCatalogTimeoutMs'>;
  logger: Logger;
  /** 可注入拉取实现（测试替身）；默认使用全局 fetch。 */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** AI 模型目录服务。 */
export interface AiCatalogService {
  /** 当前生效目录（校验与预算解析共用）。 */
  readonly current: AiCatalog;
  /** 对外状态视图：目录内容、来源、更新时间、最近错误与自动更新配置。 */
  getView(): AiCatalogView;
  /** 立即从远端更新；并发调用共享同一轮请求。 */
  refresh(): Promise<AiCatalogView>;
  /** 更新自动更新配置并持久化，返回最新视图。 */
  updateAutoRefresh(input: AiCatalogAutoRefreshSettings): Promise<AiCatalogView>;
  /** 启动后台自动更新定时器（入口进程调用；测试默认不启动）。 */
  startAutoRefresh(): void;
  /** 停止后台自动更新定时器。 */
  stopAutoRefresh(): void;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(value), 'utf8');
  renameSync(tempPath, filePath);
}

function reasoningDefaultsFileState(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function createReasoningDefaultsReader(filePath: string, logger: Logger): () => AiReasoningDefaults {
  let lastState: string | undefined;
  let lastValid: AiReasoningDefaults | undefined;

  function warnInvalid(state: string, reason: 'read_failed' | 'not_file' | 'too_large' | 'invalid'): void {
    if (state !== lastState) logger.warn('ai_catalog.reasoning_defaults_invalid', { reason });
    lastState = state;
  }

  function loadIfChanged(): void {
    let state = 'stat_error';
    try {
      const stat = statSync(filePath, { bigint: true });
      state = reasoningDefaultsFileState(stat);
      if (state === lastState) return;
      if (!stat.isFile()) return warnInvalid(state, 'not_file');
      if (stat.size > REASONING_DEFAULTS_MAX_BYTES) return warnInvalid(state, 'too_large');

      // 多读一个字节探测增长；即使检查后文件被替换或继续写入，也不会无界读取。
      const size = Number(stat.size);
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (reasoningDefaultsFileState(fstatSync(fd, { bigint: true })) !== state) return;
        while (length < buffer.length) {
          const count = readSync(fd, buffer, length, buffer.length - length, null);
          if (count === 0) break;
          length += count;
        }
        // 不解析读取期间变动的版本；下次请求重新检查。
        if (reasoningDefaultsFileState(fstatSync(fd, { bigint: true })) !== state) return;
      } finally {
        closeSync(fd);
      }
      if (length !== size) return warnInvalid(state, length > REASONING_DEFAULTS_MAX_BYTES ? 'too_large' : 'read_failed');
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
        lastValid = parseReasoningDefaults(JSON.parse(text));
      } catch {
        return warnInvalid(state, 'invalid');
      }
      lastState = state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return warnInvalid(state, 'read_failed');
      lastState = undefined;
      lastValid = undefined;
    }
  }

  return () => {
    loadIfChanged();
    return lastValid ?? getBundledReasoningDefaults();
  };
}

function parseIsoMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function isValidIntervalHours(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= AI_CATALOG_REFRESH_MIN_HOURS &&
    value <= AI_CATALOG_REFRESH_MAX_HOURS
  );
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 创建模型目录服务。
 *
 * @param options 配置、日志器与可选拉取实现。
 */
export function createAiCatalogService(options: AiCatalogServiceOptions): AiCatalogService {
  const { config, logger } = options;
  const fetchImpl = options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const cachePath = path.join(config.dataDir, CATALOG_CACHE_FILE);
  const settingsPath = path.join(config.dataDir, SETTINGS_FILE);
  const readReasoningDefaults = createReasoningDefaultsReader(path.join(config.dataDir, REASONING_DEFAULTS_FILE), logger);

  let active: AiCatalog = getBundledAiCatalog();
  let origin: AiCatalogOrigin = 'bundled';
  let lastAttemptAt: string | null = null;
  let lastError: string | null = null;
  let refreshing = false;
  let inFlight: Promise<AiCatalogView> | null = null;

  // 优先读取上次在线更新落盘的缓存；缓存缺失或损坏时回退随包内置目录。
  try {
    const cached: unknown = JSON.parse(readFileSync(cachePath, 'utf8'));
    const catalog = createAiCatalog(cached);
    // 能力缓存不是推理默认值的数据源，即使缓存出现同名字段也忽略。
    delete catalog.payload.reasoningDefaults;
    active = catalog;
    origin = 'cache';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('ai_catalog.cache_invalid', { detail: errorDetail(error) });
    }
  }

  const defaultIntervalHours = isValidIntervalHours(Math.round(config.aiCatalogRefreshIntervalMs / 3_600_000))
    ? Math.round(config.aiCatalogRefreshIntervalMs / 3_600_000)
    : DEFAULT_INTERVAL_HOURS;
  const defaultAutoRefresh: AiCatalogAutoRefreshSettings = {
    enabled: config.aiCatalogRefreshIntervalMs > 0,
    intervalHours: defaultIntervalHours,
  };
  let autoRefresh: AiCatalogAutoRefreshSettings = { ...defaultAutoRefresh };
  try {
    const raw: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (record && typeof record['enabled'] === 'boolean' && isValidIntervalHours(record['intervalHours'])) {
      autoRefresh = { enabled: record['enabled'], intervalHours: record['intervalHours'] };
    } else {
      logger.warn('ai_catalog.settings_invalid', { detail: 'ignore_invalid_settings_file' });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('ai_catalog.settings_invalid', { detail: errorDetail(error) });
    }
  }

  let autoRefreshStarted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 自动更新计时锚点：成功/失败或修改配置后重算，避免失败后立即重试形成忙循环。 */
  let scheduleAnchorMs: number | null = null;

  function currentDueMs(): number {
    const anchor = scheduleAnchorMs ?? parseIsoMs(active.payload.fetchedAt);
    return anchor + autoRefresh.intervalHours * 3_600_000;
  }

  function nextRefreshAt(): string | null {
    if (!autoRefresh.enabled) return null;
    return new Date(Math.max(Date.now(), currentDueMs())).toISOString();
  }

  function scheduleNext(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!autoRefreshStarted || !autoRefresh.enabled) return;
    const delay = Math.max(0, currentDueMs() - Date.now());
    timer = setTimeout(() => {
      timer = null;
      void refresh().catch(() => undefined);
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  }

  function getView(): AiCatalogView {
    return {
      catalog: { ...active.payload, reasoningDefaults: readReasoningDefaults() },
      meta: {
        origin,
        source: active.payload.source,
        fetchedAt: active.payload.fetchedAt,
        providers: active.providerCount,
        models: active.modelCount,
        lastAttemptAt,
        lastError,
        refreshing,
        autoRefresh: { ...autoRefresh },
        nextRefreshAt: nextRefreshAt(),
      },
    };
  }

  async function doRefresh(): Promise<AiCatalogView> {
    const attemptedAt = new Date().toISOString();
    lastAttemptAt = attemptedAt;
    lastError = null;
    refreshing = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.aiCatalogTimeoutMs);
    (timeout as { unref?: () => void }).unref?.();
    try {
      const sourceUrl = normalizeCatalogSourceUrl(config.aiCatalogSourceUrl);
      let response: Response;
      try {
        response = await fetchImpl(sourceUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new AppError(
            502,
            'AI_CATALOG_REFRESH_FAILED',
            { reason: 'timeout' },
            '更新模型目录超时，当前继续使用已有目录。',
          );
        }
        logger.warn('ai_catalog.refresh_failed', { detail: errorDetail(error) });
        throw new AppError(
          502,
          'AI_CATALOG_REFRESH_FAILED',
          { reason: 'network' },
          '无法连接模型目录源，当前继续使用已有目录。',
        );
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new AppError(
          502,
          'AI_CATALOG_REFRESH_FAILED',
          { reason: 'redirect', status: response.status },
          `模型目录源返回重定向（HTTP ${response.status}），已拒绝跟随，当前继续使用已有目录。`,
        );
      }
      if (!response.ok) {
        throw new AppError(
          502,
          'AI_CATALOG_REFRESH_FAILED',
          { reason: 'http_status', status: response.status },
          `模型目录源返回 HTTP ${response.status}，当前继续使用已有目录。`,
        );
      }
      let bodyText: string;
      try {
        bodyText = await readCatalogBodyLimited(response, AI_CATALOG_MAX_RESPONSE_BYTES);
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (controller.signal.aborted) {
          throw new AppError(
            502,
            'AI_CATALOG_REFRESH_FAILED',
            { reason: 'timeout' },
            '更新模型目录超时，当前继续使用已有目录。',
          );
        }
        throw new AppError(
          502,
          'AI_CATALOG_REFRESH_FAILED',
          { reason: 'network' },
          '读取模型目录响应失败，当前继续使用已有目录。',
        );
      }
      let nextCatalog: AiCatalog;
      try {
        const raw: unknown = JSON.parse(bodyText) as unknown;
        const fetchedAt = new Date().toISOString();
        const snapshot = buildAiCatalogSnapshot(raw, { source: sourceUrl, fetchedAt });
        const payload = buildAiCatalogPayload(snapshot);
        nextCatalog = createAiCatalog(payload);
        if (nextCatalog.providerCount === 0 || nextCatalog.modelCount === 0) {
          throw new Error('模型目录为空');
        }
        try {
          writeJsonAtomic(cachePath, payload);
        } catch (error) {
          logger.warn('ai_catalog.cache_write_failed', { detail: errorDetail(error) });
        }
      } catch (error) {
        throw new AppError(
          502,
          'AI_CATALOG_REFRESH_FAILED',
          { reason: 'invalid_payload' },
          `模型目录数据无效，当前继续使用已有目录（${errorDetail(error)}）。`,
        );
      }
      active = nextCatalog;
      origin = 'remote';
      scheduleAnchorMs = Date.parse(active.payload.fetchedAt);
      return getView();
    } catch (error) {
      const mapped =
        error instanceof AppError
          ? error
          : new AppError(
              502,
              'AI_CATALOG_REFRESH_FAILED',
              { reason: 'unknown' },
              '更新模型目录失败，当前继续使用已有目录。',
            );
      lastError = mapped.message;
      logger.warn('ai_catalog.refresh_failed', { reason: mapped.details['reason'] ?? 'unknown' });
      throw mapped;
    } finally {
      clearTimeout(timeout);
      refreshing = false;
      // 失败后从当前时间重新计时，避免沿用过期 fetchedAt 立即再次触发。
      if (lastError !== null) scheduleAnchorMs = Date.now();
      if (autoRefreshStarted) scheduleNext();
    }
  }

  function refresh(): Promise<AiCatalogView> {
    if (inFlight) return inFlight;
    const task = doRefresh().finally(() => {
      inFlight = null;
    });
    inFlight = task;
    return task;
  }

  async function updateAutoRefresh(input: AiCatalogAutoRefreshSettings): Promise<AiCatalogView> {
    if (typeof input?.enabled !== 'boolean' || !isValidIntervalHours(input.intervalHours)) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        { fields: { intervalHours: `自动更新间隔需为 ${AI_CATALOG_REFRESH_MIN_HOURS}–${AI_CATALOG_REFRESH_MAX_HOURS} 之间的整数小时` } },
        `自动更新间隔需为 ${AI_CATALOG_REFRESH_MIN_HOURS}–${AI_CATALOG_REFRESH_MAX_HOURS} 之间的整数小时。`,
      );
    }
    const next: AiCatalogAutoRefreshSettings = {
      enabled: input.enabled,
      intervalHours: input.intervalHours,
    };
    writeJsonAtomic(settingsPath, next);
    autoRefresh = next;
    scheduleAnchorMs = null;
    if (autoRefreshStarted) {
      if (autoRefresh.enabled) {
        scheduleNext();
      } else {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      }
    }
    return getView();
  }

  function startAutoRefresh(): void {
    if (autoRefreshStarted) return;
    autoRefreshStarted = true;
    scheduleAnchorMs = null;
    logger.info('ai_catalog.auto_refresh_started', {
      enabled: autoRefresh.enabled,
      intervalHours: autoRefresh.intervalHours,
    });
    scheduleNext();
  }

  function stopAutoRefresh(): void {
    autoRefreshStarted = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    get current() {
      return active;
    },
    getView,
    refresh,
    updateAutoRefresh,
    startAutoRefresh,
    stopAutoRefresh,
  };
}
