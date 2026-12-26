import { describe, expect, it } from 'vitest';

import {
  bumpPrivateDraftTimestamp,
  comparePrivateDraftFreshness,
  isPrivateDraftTerminal,
  PRIVATE_DRAFT_TIMESTAMP_PATTERN,
  reconcilePrivateDraft,
} from '../src/index';

const stamp = (status: 'pending' | 'adopted' | 'rejected' | 'discarded' | 'revoked', updatedAt: string, writerId = 'device-a') => ({
  status,
  updatedAt,
  writerId,
});

describe('私有草稿 LWW 收敛规则', () => {
  it('终态集合包含采纳、放弃与撤回，待确认与打回不是终态', () => {
    expect(isPrivateDraftTerminal('adopted')).toBe(true);
    expect(isPrivateDraftTerminal('discarded')).toBe(true);
    expect(isPrivateDraftTerminal('revoked')).toBe(true);
    expect(isPrivateDraftTerminal('pending')).toBe(false);
    expect(isPrivateDraftTerminal('rejected')).toBe(false);
  });

  it('终态压过非终态，与时间戳无关', () => {
    const terminal = stamp('adopted', '2026-01-01T00:00:00.000Z');
    const pending = stamp('pending', '2026-06-01T00:00:00.000Z');
    expect(comparePrivateDraftFreshness(terminal, pending)).toBeGreaterThan(0);
    expect(comparePrivateDraftFreshness(pending, terminal)).toBeLessThan(0);
    expect(reconcilePrivateDraft(pending, terminal)).toBe('stale');
    expect(reconcilePrivateDraft(terminal, pending)).toBe('apply');
  });

  it('采纳压过放弃、撤回压过采纳，与时间戳无关', () => {
    const adopted = stamp('adopted', '2026-01-01T00:00:00.000Z');
    const discarded = stamp('discarded', '2026-06-01T00:00:00.000Z');
    expect(comparePrivateDraftFreshness(adopted, discarded)).toBeGreaterThan(0);
    expect(reconcilePrivateDraft(discarded, adopted)).toBe('stale');
    const revoked = stamp('revoked', '2025-01-01T00:00:00.000Z');
    expect(comparePrivateDraftFreshness(revoked, adopted)).toBeGreaterThan(0);
    expect(reconcilePrivateDraft(adopted, revoked)).toBe('stale');
  });

  it('非终态之间按更新时间新者胜，打回可被更新的待确认覆盖', () => {
    const older = stamp('pending', '2026-01-01T00:00:00.000Z');
    const newer = stamp('rejected', '2026-01-02T00:00:00.000Z');
    expect(reconcilePrivateDraft(newer, older)).toBe('apply');
    expect(reconcilePrivateDraft(older, newer)).toBe('stale');
  });

  it('同优先级按服务端序号判断，客户端更新时间与 writerId 不参与比较', () => {
    const higherSeq = { ...stamp('pending', '2026-01-01T00:00:00.000Z', 'device-a'), syncSeq: 5 };
    const lowerSeq = { ...stamp('pending', '2026-06-01T00:00:00.000Z', 'device-z'), syncSeq: 4 };
    expect(comparePrivateDraftFreshness(higherSeq, lowerSeq)).toBeGreaterThan(0);
    expect(reconcilePrivateDraft(higherSeq, lowerSeq)).toBe('apply');
    expect(reconcilePrivateDraft(lowerSeq, higherSeq)).toBe('stale');

    const sameSeqDifferentClientFields = {
      ...stamp('pending', '2026-12-01T00:00:00.000Z', 'device-z'),
      syncSeq: 5,
    };
    expect(comparePrivateDraftFreshness(higherSeq, sameSeqDifferentClientFields)).toBe(0);
    expect(reconcilePrivateDraft(higherSeq, sameSeqDifferentClientFields)).toBe('identical');
    expect(reconcilePrivateDraft(sameSeqDifferentClientFields, higherSeq)).toBe('identical');
  });

  it('服务端序号不改变状态优先级顺序', () => {
    const adoptedLow = { ...stamp('adopted', '2026-01-01T00:00:00.000Z', 'device-a'), syncSeq: 1 };
    const pendingHigh = { ...stamp('pending', '2026-06-01T00:00:00.000Z', 'device-z'), syncSeq: 99 };
    expect(comparePrivateDraftFreshness(adoptedLow, pendingHigh)).toBeGreaterThan(0);
    expect(reconcilePrivateDraft(pendingHigh, adoptedLow)).toBe('stale');
    expect(reconcilePrivateDraft(adoptedLow, pendingHigh)).toBe('apply');
  });

  it('时间戳相同按 writerId 字典序大者胜', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const a = stamp('pending', at, 'device-a');
    const b = stamp('pending', at, 'device-b');
    expect(reconcilePrivateDraft(b, a)).toBe('apply');
    expect(reconcilePrivateDraft(a, b)).toBe('stale');
    expect(reconcilePrivateDraft(a, stamp('pending', at, 'device-a'))).toBe('identical');
  });

  it('没有现有版本时直接写入', () => {
    expect(reconcilePrivateDraft(stamp('pending', '2026-01-01T00:00:00.000Z'), null)).toBe('apply');
  });

  it('推进时间戳保证严格晚于上一版', () => {
    const previous = '2026-01-01T00:00:00.000Z';
    expect(bumpPrivateDraftTimestamp('2026-01-01T00:00:00.500Z', previous)).toBe('2026-01-01T00:00:00.500Z');
    expect(bumpPrivateDraftTimestamp(previous, previous)).toBe('2026-01-01T00:00:00.001Z');
    expect(bumpPrivateDraftTimestamp('2025-12-31T23:59:59.000Z', previous)).toBe('2026-01-01T00:00:00.001Z');
    expect(bumpPrivateDraftTimestamp(previous, null)).toBe(previous);
  });

  it('时间戳格式为固定 ISO 8601 UTC 毫秒', () => {
    expect(PRIVATE_DRAFT_TIMESTAMP_PATTERN.test(new Date().toISOString())).toBe(true);
    expect(PRIVATE_DRAFT_TIMESTAMP_PATTERN.test('2026-01-01T00:00:00Z')).toBe(false);
  });
});
