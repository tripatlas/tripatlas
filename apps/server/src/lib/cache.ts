/**
 * 进程内缓存（分享域专用前缀）。
 *
 * 分享接口的物理隔离 的五重隔离措施之一：**缓存隔离** ——
 * 缓存键前缀 `share:pub:*`，与主接口的 `plan:*` / `expense:*` 完全分离；
 * 分享页缓存可独立失效（撤销链接即刻失效）。
 *
 * 单容器形态下服务端只有 1 个进程，进程内缓存即全局缓存；切 postgres profile
 * 需要多副本时换成共享缓存即可，接口不变。
 */

/** 缓存条目。 */
interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/** 共享域缓存前缀。 */
export const SHARE_CACHE_PREFIX = 'share:pub:';

/** 简易 TTL 缓存。 */
export class TtlCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly defaultTtlMs: number) {}

  /** 读取（过期即删）。 */
  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  /** 写入。 */
  set(key: string, value: unknown, ttlMs?: number): void {
    this.entries.set(key, { value, expiresAt: Date.now() + (ttlMs ?? this.defaultTtlMs) });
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

  /** 清空。 */
  clear(): void {
    this.entries.clear();
  }
}
