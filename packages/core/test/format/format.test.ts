/**
 * 时间格式：`formatRemaining` 计算「还剩多久」（未来时间），与 `formatRelative` 方向相反。
 */
import { describe, expect, it } from 'vitest';

import { formatRemaining } from '../../src/format/index.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

describe('formatRemaining — 距未来时间还剩多久', () => {
  it('未来不到 1 分钟', () => {
    expect(formatRemaining(new Date(NOW + 30_000).toISOString(), NOW)).toBe('不到 1 分钟');
  });

  it('几十分钟 / 几小时 / 几天向下取整', () => {
    expect(formatRemaining(new Date(NOW + 5 * MINUTE + 40_000).toISOString(), NOW)).toBe('5 分钟');
    expect(formatRemaining(new Date(NOW + 59 * MINUTE).toISOString(), NOW)).toBe('59 分钟');
    expect(formatRemaining(new Date(NOW + HOUR + 59 * MINUTE).toISOString(), NOW)).toBe('1 小时');
    expect(formatRemaining(new Date(NOW + 23 * HOUR + 59 * MINUTE).toISOString(), NOW)).toBe('23 小时');
    expect(formatRemaining(new Date(NOW + 7 * DAY + 6 * HOUR).toISOString(), NOW)).toBe('7 天');
  });

  it('过期时间（等于或早于参照时间）返回「已过期」而不是「刚刚」', () => {
    expect(formatRemaining(new Date(NOW).toISOString(), NOW)).toBe('已过期');
    expect(formatRemaining(new Date(NOW - DAY).toISOString(), NOW)).toBe('已过期');
  });

  it('无法解析的输入原样返回', () => {
    expect(formatRemaining('not-a-date', NOW)).toBe('not-a-date');
  });
});
