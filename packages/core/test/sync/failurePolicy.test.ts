import { describe, expect, it } from 'vitest';

import { classifySyncFailure } from '../../src/sync/failurePolicy';

describe('classifySyncFailure 错误矩阵', () => {
  it('401 → 暂停等待重登，保留本地数据', () => {
    const result = classifySyncFailure({ status: 401 });
    expect(result.action).toBe('pause_needs_relogin');
    expect(result.requiresRelogin).toBe(true);
    expect(result.preserveLocalData).toBe(true);
    expect(result.resetAttempts).toBe(true);
  });

  it('403 DEVICE_REVOKED → 暂停等待重登（标记设备撤销），不动数据', () => {
    const result = classifySyncFailure({ status: 403, code: 'DEVICE_REVOKED' });
    expect(result.action).toBe('pause_needs_relogin');
    expect(result.requiresRelogin).toBe(true);
    expect(result.preserveLocalData).toBe(true);
  });

  it('403 ACCOUNT_BANNED → 阻塞，不动数据', () => {
    const result = classifySyncFailure({ status: 403, code: 'ACCOUNT_BANNED' });
    expect(result.action).toBe('blocked');
    expect(result.requiresRelogin).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('普通 403 → 退避重试，保留尝试次数', () => {
    const result = classifySyncFailure({ status: 403 });
    expect(result.action).toBe('retry_backoff');
    expect(result.resetAttempts).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('410 PLAN_PURGED → 仅清该计划作用域（唯一允许 preserveLocalData=false 的错误路径之一）', () => {
    const result = classifySyncFailure({ status: 410, code: 'PLAN_PURGED' });
    expect(result.action).toBe('purge_plan_scope');
    expect(result.preserveLocalData).toBe(false);
  });

  it('410 LIBRARY_PURGED → 仅清本库同步元数据，业务数据保留', () => {
    const result = classifySyncFailure({ status: 410, code: 'LIBRARY_PURGED' });
    expect(result.action).toBe('purge_library_scope');
    expect(result.preserveLocalData).toBe(true);
  });

  it('409 CURSOR_AHEAD → 按快照引导修复，不要求重绑', () => {
    const result = classifySyncFailure({ status: 409, code: 'CURSOR_AHEAD' });
    expect(result.action).toBe('snapshot_repair');
    expect(result.requiresRebind).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('409 SNAPSHOT_REQUIRED → 按快照引导修复，不要求重绑', () => {
    const result = classifySyncFailure({ status: 409, code: 'SNAPSHOT_REQUIRED' });
    expect(result.action).toBe('snapshot_repair');
    expect(result.requiresRebind).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('409 LIBRARY_EPOCH_CHANGED → 按快照引导修复，不要求重绑', () => {
    const result = classifySyncFailure({ status: 409, code: 'LIBRARY_EPOCH_CHANGED' });
    expect(result.action).toBe('snapshot_repair');
    expect(result.requiresRebind).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('409 PREVIEW_STALE → 刷新预览且是唯一要求重绑的修复动作', () => {
    const result = classifySyncFailure({ status: 409, code: 'PREVIEW_STALE' });
    expect(result.action).toBe('refresh_preview');
    expect(result.requiresRebind).toBe(true);
    expect(result.preserveLocalData).toBe(true);
  });

  it('普通冲突走冲突修复动作，不要求重绑', () => {
    for (const input of [{ status: 409, code: 'CONFLICT' }, { status: 409 }]) {
      const result = classifySyncFailure(input);
      expect(result.action).toBe('conflict_repair');
      expect(result.requiresRebind).toBe(false);
      expect(result.preserveLocalData).toBe(true);
    }
  });

  it('只有 PREVIEW_STALE 设置 requiresRebind', () => {
    const repairCodes = [
      'CURSOR_AHEAD',
      'SNAPSHOT_REQUIRED',
      'LIBRARY_EPOCH_CHANGED',
      'CONFLICT',
      'BASELINE_REQUIRED',
    ];
    for (const code of repairCodes) {
      expect(classifySyncFailure({ status: 409, code }).requiresRebind).toBe(false);
    }
    expect(classifySyncFailure({ status: 409 }).requiresRebind).toBe(false);
    expect(classifySyncFailure({ status: 409, code: 'PREVIEW_STALE' }).requiresRebind).toBe(true);
  });

  it('409 配额（SYNC_QUOTA_EXCEEDED）→ 阻塞，不动数据', () => {
    const result = classifySyncFailure({ status: 409, code: 'SYNC_QUOTA_EXCEEDED' });
    expect(result.action).toBe('blocked');
    expect(result.preserveLocalData).toBe(true);
  });

  it('413 → 阻塞，不动数据', () => {
    const result = classifySyncFailure({ status: 413 });
    expect(result.action).toBe('blocked');
    expect(result.preserveLocalData).toBe(true);
  });

  it('429 → 退避重试且透传 Retry-After', () => {
    const result = classifySyncFailure({ status: 429, retryAfterMs: 5_000 });
    expect(result.action).toBe('retry_backoff');
    expect(result.retryAfterMs).toBe(5_000);
    expect(result.resetAttempts).toBe(false);
    expect(result.preserveLocalData).toBe(true);
  });

  it('5xx → 退避重试，不动数据', () => {
    for (const status of [500, 502, 503, 504]) {
      const result = classifySyncFailure({ status });
      expect(result.action).toBe('retry_backoff');
      expect(result.preserveLocalData).toBe(true);
    }
  });

  it('网络错误 → 退避重试，不动数据', () => {
    const result = classifySyncFailure({ network: true });
    expect(result.action).toBe('retry_backoff');
    expect(result.preserveLocalData).toBe(true);
    expect(result.resetAttempts).toBe(false);
  });

  it('本地 abort（维护抢占）→ cancelled，不算失败、不写表', () => {
    const result = classifySyncFailure({ aborted: true, status: 500 });
    expect(result.action).toBe('cancelled');
    expect(result.preserveLocalData).toBe(true);
    expect(result.resetAttempts).toBe(true);
  });

  it('401 会话失效（SESSION_EXPIRED）→ 暂停等待重登', () => {
    const result = classifySyncFailure({ status: 401, code: 'SESSION_EXPIRED' });
    expect(result.action).toBe('pause_needs_relogin');
    expect(result.code).toBe('SESSION_EXPIRED');
    expect(result.requiresRelogin).toBe(true);
  });

  it('传输层 RATE_LIMITED → 退避重试并透传 Retry-After', () => {
    const result = classifySyncFailure({ code: 'RATE_LIMITED', retryAfterMs: 4_000 });
    expect(result.action).toBe('retry_backoff');
    expect(result.retryAfterMs).toBe(4_000);
    expect(result.resetAttempts).toBe(false);
  });

  it('协议/合并规则不兼容 → 阻塞，不动数据', () => {
    for (const code of ['UNSUPPORTED_PROTOCOL_VERSION', 'UNSUPPORTED_MERGE_RULES_VERSION', 'CLIENT_VERSION_TOO_OLD']) {
      const result = classifySyncFailure({ status: 400, code });
      expect(result.action).toBe('blocked');
      expect(result.preserveLocalData).toBe(true);
    }
  });

  it('地址校验失败与重定向拒绝 → 阻塞，不动数据', () => {
    for (const code of ['INVALID_SERVER_URL', 'REDIRECT_BLOCKED']) {
      const result = classifySyncFailure({ code });
      expect(result.action).toBe('blocked');
      expect(result.resetAttempts).toBe(true);
      expect(result.preserveLocalData).toBe(true);
    }
  });

  it('preserveLocalData 仅在明确作用域清理时才为 false', () => {
    const inputs = [
      { status: 401 },
      { status: 403, code: 'DEVICE_REVOKED' },
      { status: 403, code: 'ACCOUNT_BANNED' },
      { status: 403 },
      { status: 410, code: 'LIBRARY_PURGED' },
      { status: 409, code: 'CURSOR_AHEAD' },
      { status: 413 },
      { status: 429 },
      { status: 500 },
      { network: true },
      { aborted: true },
    ];
    for (const input of inputs) {
      expect(classifySyncFailure(input).preserveLocalData).toBe(true);
    }
    // 唯一允许为 false 的错误路径：410 PLAN_PURGED（其它三种是显式用户动作，不经过本函数）。
    expect(classifySyncFailure({ status: 410, code: 'PLAN_PURGED' }).preserveLocalData).toBe(false);
  });
});
