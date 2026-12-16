/**
 * 限流中间件（服务端应用装配）。
 *
 * 架构只要求限流挂在**分享公开路由**上（60 秒 30 次 / IP），
 * 因此这里实现一个**进程内滑动窗口**计数器 —— 单容器形态下进程数恒为 1，
 * 语义与架构要求完全一致；切 postgres profile 需要多副本时再换成共享存储即可
 * （接口不变）。
 */
import type { RequestHandler } from 'express';

import { AppError } from '../lib/errors.js';

/** 限流器选项。 */
export interface RateLimitOptions {
  /** 窗口长度（毫秒）。 */
  windowMs: number;
  /** 窗口内允许的最大请求数。 */
  max: number;
  /** 限流键（默认取客户端 IP）。 */
  keyFn?: (req: { ip?: string; headers: Record<string, string | string[] | undefined> }) => string;
  /** 命中限流时的错误文案。 */
  message?: string;
}

/** 单个键的命中时间戳队列。 */
interface Bucket {
  hits: number[];
}

/**
 * 创建限流中间件。
 *
 * @param options 限流选项。
 * @returns Express 中间件。
 */
export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, Bucket>();
  const keyFn = options.keyFn ?? ((req) => req.ip ?? 'unknown');

  // 定期清理过期桶，避免长时间运行后内存无限增长。
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets) {
      bucket.hits = bucket.hits.filter((hit) => hit > cutoff);
      if (bucket.hits.length === 0) buckets.delete(key);
    }
  }, Math.max(options.windowMs, 30_000));
  sweeper.unref?.();

  return (req, _res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const bucket = buckets.get(key) ?? { hits: [] };
    bucket.hits = bucket.hits.filter((hit) => hit > cutoff);
    if (bucket.hits.length >= options.max) {
      next(
        new AppError(
          429,
          'RATE_LIMITED',
          { retry_after_seconds: Math.ceil(options.windowMs / 1000) },
          options.message ?? '请求过于频繁，请稍后再试',
        ),
      );
      return;
    }
    bucket.hits.push(now);
    buckets.set(key, bucket);
    next();
  };
}
