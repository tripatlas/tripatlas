/**
 * 同步退避计算（纯函数，`random` 注入保证可确定性测试）。
 *
 * 参数：base = 2 秒、factor = 2、封顶 300 秒、抖动 ±20%；
 * 服务端 `Retry-After` 优先，并被夹在 1 秒 ~ 1 小时之间。
 * 不依赖 Node / DOM / React / MUI。
 */

/** 退避基础参数（毫秒）。 */
export const SYNC_BACKOFF_BASE_MS = 2_000;
/** 退避倍率。 */
export const SYNC_BACKOFF_FACTOR = 2;
/** 退避封顶（毫秒）。 */
export const SYNC_BACKOFF_CAP_MS = 300_000;
/** 抖动比例（±20%）。 */
export const SYNC_BACKOFF_JITTER_RATIO = 0.2;
/** Retry-After 下限（毫秒）。 */
export const SYNC_RETRY_AFTER_MIN_MS = 1_000;
/** Retry-After 上限（毫秒）。 */
export const SYNC_RETRY_AFTER_MAX_MS = 3_600_000;

export interface SyncBackoffInput {
  /** 尝试次数（从 1 开始；≤1 视为首次）。 */
  readonly attempt: number;
  /** 服务端 Retry-After（毫秒）；提供时优先并夹取。 */
  readonly retryAfterMs?: number | null;
  /** 抖动随机源，返回 [0,1)；默认 Math.random。 */
  readonly random?: () => number;
}

export interface SyncBackoffResult {
  /** 归一化后的尝试次数（≥1）。 */
  readonly attempt: number;
  /** 计算出的等待毫秒数。 */
  readonly delayMs: number;
  /** 是否被 300s 封顶。 */
  readonly capped: boolean;
  /** 结果来源：服务端 Retry-After 还是本地指数退避。 */
  readonly source: 'retry_after' | 'backoff';
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * 计算下一次同步的退避等待。
 *
 * - `attempt=1` → 约 2s（带 ±20% 抖动）；
 * - 随尝试次数指数增长并封顶 300s（抖动不会突破封顶）；
 * - `retryAfterMs` 优先，并被夹在 1s ~ 1h。
 */
export function computeSyncBackoff(input: SyncBackoffInput): SyncBackoffResult {
  const attempt = Number.isFinite(input.attempt) && input.attempt >= 1 ? Math.floor(input.attempt) : 1;

  if (input.retryAfterMs !== undefined && input.retryAfterMs !== null && Number.isFinite(input.retryAfterMs)) {
    const delayMs = Math.round(clamp(input.retryAfterMs, SYNC_RETRY_AFTER_MIN_MS, SYNC_RETRY_AFTER_MAX_MS));
    return { attempt, delayMs, capped: false, source: 'retry_after' };
  }

  const rawDelay = SYNC_BACKOFF_BASE_MS * SYNC_BACKOFF_FACTOR ** (attempt - 1);
  const cappedRaw = Math.min(rawDelay, SYNC_BACKOFF_CAP_MS);

  const random = input.random ?? Math.random;
  const sample = clamp(random(), 0, 1);
  const jitterFactor = 1 + (sample * 2 - 1) * SYNC_BACKOFF_JITTER_RATIO;
  const jittered = cappedRaw * jitterFactor;
  const delayMs = Math.round(clamp(jittered, SYNC_BACKOFF_BASE_MS * (1 - SYNC_BACKOFF_JITTER_RATIO), SYNC_BACKOFF_CAP_MS));

  return { attempt, delayMs, capped: rawDelay > SYNC_BACKOFF_CAP_MS, source: 'backoff' };
}
