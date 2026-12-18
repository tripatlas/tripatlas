import { describe, expect, it } from 'vitest';

import {
  computeSyncBackoff,
  SYNC_BACKOFF_CAP_MS,
  SYNC_RETRY_AFTER_MAX_MS,
  SYNC_RETRY_AFTER_MIN_MS,
} from '../../src/sync/backoff';

const midRandom = (): number => 0.5;

describe('computeSyncBackoff', () => {
  it('attempt=1 → 约 2s（无抖动时为 2000ms）', () => {
    const result = computeSyncBackoff({ attempt: 1, random: midRandom });
    expect(result.delayMs).toBe(2_000);
    expect(result.source).toBe('backoff');
  });

  it('attempt=1 带抖动仍落在 ±20% 区间内', () => {
    const low = computeSyncBackoff({ attempt: 1, random: () => 0 });
    const high = computeSyncBackoff({ attempt: 1, random: () => 1 });
    expect(low.delayMs).toBe(1_600);
    expect(high.delayMs).toBe(2_400);
  });

  it('指数增长：attempt=2 → 4s，attempt=3 → 8s（无抖动）', () => {
    expect(computeSyncBackoff({ attempt: 2, random: midRandom }).delayMs).toBe(4_000);
    expect(computeSyncBackoff({ attempt: 3, random: midRandom }).delayMs).toBe(8_000);
  });

  it('attempt=10 封顶 300s，且抖动不突破封顶', () => {
    const mid = computeSyncBackoff({ attempt: 10, random: midRandom });
    expect(mid.delayMs).toBe(SYNC_BACKOFF_CAP_MS);
    expect(mid.capped).toBe(true);
    const high = computeSyncBackoff({ attempt: 10, random: () => 1 });
    expect(high.delayMs).toBe(SYNC_BACKOFF_CAP_MS);
  });

  it('retryAfterMs 优先（忽略指数退避）', () => {
    const result = computeSyncBackoff({ attempt: 5, retryAfterMs: 12_345, random: midRandom });
    expect(result.source).toBe('retry_after');
    expect(result.delayMs).toBe(12_345);
  });

  it('retryAfterMs 被夹在 1s ~ 1h 之间', () => {
    expect(computeSyncBackoff({ attempt: 1, retryAfterMs: 500 }).delayMs).toBe(SYNC_RETRY_AFTER_MIN_MS);
    expect(computeSyncBackoff({ attempt: 1, retryAfterMs: 7_200_000 }).delayMs).toBe(SYNC_RETRY_AFTER_MAX_MS);
  });

  it('注入固定 random 时结果确定（可复现）', () => {
    const a = computeSyncBackoff({ attempt: 4, random: () => 0.25 });
    const b = computeSyncBackoff({ attempt: 4, random: () => 0.25 });
    expect(a.delayMs).toBe(b.delayMs);
  });

  it('非法 attempt 归一为 1', () => {
    expect(computeSyncBackoff({ attempt: 0, random: midRandom }).attempt).toBe(1);
    expect(computeSyncBackoff({ attempt: -3, random: midRandom }).attempt).toBe(1);
  });
});
