/**
 * 进程内缓存（分享域专用前缀）。
 *
 * 分享接口的物理隔离 的五重隔离措施之一：**缓存隔离** ——
 * 缓存键前缀 `share:pub:*`，与主接口的 `plan:*` / `expense:*` 完全分离；
 * 分享页缓存可独立失效（撤销链接即刻失效）。
 *
 * 缓存条目数有上限：写入达到容量或周期性清扫时移除过期条目，并淘汰最久未使用条目，
 * 避免按令牌/版本 tag 增长的键无限占用内存。分享一次性查看凭证使用独立的 `share:view:*`
 * 前缀（可注入独立缓存实例），撤销链接时按链接前缀清理。
 *
 * 单容器形态下服务端只有 1 个进程，进程内缓存即全局缓存；切 postgres profile
 * 需要多副本时换成共享缓存即可，接口不变。
 */

/** 缓存条目。 */
interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/** 公开分享数据缓存前缀。 */
export const SHARE_CACHE_PREFIX = 'share:pub:';

/** 一次性查看凭证缓存前缀。 */
export const SHARE_VIEW_CACHE_PREFIX = 'share:view:';

/** 默认最大条目数。 */
export const DEFAULT_CACHE_MAX_ENTRIES = 1000;

/** 两次周期性清扫之间允许的写入次数。 */
const SWEEP_WRITE_INTERVAL = 64;

/** 缓存构造选项。 */
export interface TtlCacheOptions {
  /** 最大条目数（默认 {@link DEFAULT_CACHE_MAX_ENTRIES}）。 */
  maxEntries?: number;
}

/** 简易有界 TTL 缓存（LRU 淘汰 + 过期清扫）。 */
export class TtlCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private writesSinceSweep = 0;

  constructor(
    private readonly defaultTtlMs: number,
    options: TtlCacheOptions = {},
  ) {
    const maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    if (!Number.isFinite(maxEntries) || maxEntries < 1) {
      throw new RangeError('TtlCache maxEntries 必须是正数');
    }
    this.maxEntries = Math.floor(maxEntries);
  }

  /** 当前条目数（含尚未清扫的过期条目）。 */
  get size(): number {
    return this.entries.size;
  }

  /** 最大条目数。 */
  get capacity(): number {
    return this.maxEntries;
  }

  /** 读取（过期即删；命中刷新 LRU 顺序但不延长 TTL）。 */
  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value as T;
  }

  /** 写入（超出容量前先清扫过期条目，再淘汰最久未使用条目）。 */
  set(key: string, value: unknown, ttlMs?: number): void {
    const expiresAt = Date.now() + (ttlMs ?? this.defaultTtlMs);
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { value, expiresAt });
    this.writesSinceSweep += 1;
    if (this.entries.size >= this.maxEntries || this.writesSinceSweep >= SWEEP_WRITE_INTERVAL) {
      this.sweep();
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** 删除单个键。 */
  delete(key: string): void {
    this.entries.delete(key);
  }

  /** 按前缀批量删除。 */
  deleteByPrefix(prefix: string): number {
    let count = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        count += 1;
      }
    }
    return count;
  }

  /** 清扫全部过期条目，返回移除数量。 */
  sweep(nowMs: number = Date.now()): number {
    this.writesSinceSweep = 0;
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** 清扫过期条目（`sweep` 的别名）。 */
  prune(nowMs: number = Date.now()): number {
    return this.sweep(nowMs);
  }

  /** 清空。 */
  clear(): void {
    this.entries.clear();
    this.writesSinceSweep = 0;
  }
}
