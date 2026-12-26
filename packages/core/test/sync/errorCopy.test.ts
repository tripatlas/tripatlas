import { describe, expect, it } from 'vitest';

import {
  describeSyncError,
  describeSyncErrorFromUnknown,
  resolveSyncFailureCopy,
  SYNC_ERROR_COPY,
  type SharedSyncErrorCode,
} from '../../src/sync/errorCopy';

const KERNEL_CODES: readonly SharedSyncErrorCode[] = [
  'PREVIEW_STALE',
  'BASELINE_REQUIRED',
  'CONFLICT',
  'CURSOR_AHEAD',
  'SNAPSHOT_REQUIRED',
  'DEVICE_REVOKED',
  'ACCOUNT_BANNED',
  'PLAN_PURGED',
  'LIBRARY_PURGED',
  'LIBRARY_EPOCH_CHANGED',
  'ORPHANED_BY_PURGE',
  'PLAN_BOUND_COMMAND_ONLY',
  'UNSUPPORTED_PROTOCOL_VERSION',
  'UNSUPPORTED_MERGE_RULES_VERSION',
  'CLIENT_VERSION_TOO_OLD',
  'INVALID_OP',
  'INVALID_REGISTER_PATH',
  'INVALID_REGISTER_VALUE',
  'DUPLICATE_WRITE',
  'UNSORTED_WRITES',
  'PAYLOAD_HASH_MISMATCH',
  'NON_SEQUENTIAL_REPLICA_SEQ',
  'LAMPORT_NOT_MONOTONIC',
  'ORIGIN_EQUIVOCATION',
  'OP_ID_REUSE',
  'INVALID_RESOLUTION',
  'UNKNOWN_RESOLVED_CANDIDATE',
  'RESOLUTION_NOT_COVERED',
  'CHOSEN_VALUE_MISMATCH',
  'OWNER_MEMBER_ID_COLLISION',
  'MISSING_LOCAL_OWNER',
  'MULTIPLE_LOCAL_OWNERS',
  'MISSING_REMOTE_OWNER',
  'INVALID_CAUSAL_CONTEXT',
];

describe('同步错误码文案与状态映射', () => {
  it('每个错误码都有非空标题、说明与处理动作', () => {
    for (const code of KERNEL_CODES) {
      const copy = SYNC_ERROR_COPY[code];
      expect(copy.code).toBe(code);
      expect(copy.title.trim().length).toBeGreaterThan(0);
      expect(copy.message.trim().length).toBeGreaterThan(0);
      expect(copy.action.trim().length).toBeGreaterThan(0);
      expect(copy.preserveLocalData).toBe(true);
    }
  });

  it('关键错误码的处理策略符合错误处理矩阵', () => {
    expect(SYNC_ERROR_COPY.PREVIEW_STALE.action).toContain('重新');
    expect(SYNC_ERROR_COPY.DEVICE_REVOKED.retry).toBe('reauth');
    expect(SYNC_ERROR_COPY.DEVICE_REVOKED.message).toContain('本地副本');
    expect(SYNC_ERROR_COPY.ACCOUNT_BANNED.retry).toBe('none');
    expect(SYNC_ERROR_COPY.PLAN_PURGED.message).toContain('其他计划不受影响');
    expect(SYNC_ERROR_COPY.LIBRARY_PURGED.message).toContain('不会自动删除');
    expect(SYNC_ERROR_COPY.CURSOR_AHEAD.retry).toBe('snapshot_repair');
    expect(SYNC_ERROR_COPY.SNAPSHOT_REQUIRED.retry).toBe('snapshot_repair');
    expect(SYNC_ERROR_COPY.LIBRARY_EPOCH_CHANGED.retry).toBe('snapshot_repair');
    expect(SYNC_ERROR_COPY.PREVIEW_STALE.retry).toBe('refresh_preview');
    expect(SYNC_ERROR_COPY.CONFLICT.retry).toBe('conflict_repair');
    expect(SYNC_ERROR_COPY.BASELINE_REQUIRED.message).toContain('基线令牌');
    expect(SYNC_ERROR_COPY.CONFLICT.message).toContain('冲突');
    expect(SYNC_ERROR_COPY.ORPHANED_BY_PURGE.message).toContain('隔离');
  });

  it('未知错误码回退到 UNKNOWN 文案', () => {
    expect(describeSyncError('NO_SUCH_CODE')).toEqual(SYNC_ERROR_COPY.UNKNOWN);
    expect(describeSyncError(null)).toEqual(SYNC_ERROR_COPY.UNKNOWN);
    expect(describeSyncError('DEVICE_REVOKED')).toEqual(SYNC_ERROR_COPY.DEVICE_REVOKED);
  });

  it('任意抛出物映射为稳定用户提示，已知错误码带标题且保留未知错误原文', () => {
    expect(describeSyncErrorFromUnknown({ code: 'PREVIEW_STALE' })).toBe(
      `${SYNC_ERROR_COPY.PREVIEW_STALE.title}：${SYNC_ERROR_COPY.PREVIEW_STALE.message}`,
    );
    expect(describeSyncErrorFromUnknown(Object.assign(new Error('服务端附加说明'), { code: 'CONFLICT' }))).toBe(
      `${SYNC_ERROR_COPY.CONFLICT.title}：${SYNC_ERROR_COPY.CONFLICT.message}`,
    );
    expect(describeSyncErrorFromUnknown(Object.assign(new Error('自定义说明'), { code: 'UNKNOWN_CODE' }))).toBe('自定义说明');
    expect(describeSyncErrorFromUnknown(new Error('本地错误'))).toBe('本地错误');
    expect(describeSyncErrorFromUnknown('文本错误')).toBe('文本错误');
    expect(describeSyncErrorFromUnknown({ message: '对象错误' })).toBe('对象错误');
    expect(describeSyncErrorFromUnknown(null)).toBe(SYNC_ERROR_COPY.UNKNOWN.message);
  });

  it('错误码优先于状态码，状态码与网络失败按矩阵映射', () => {
    expect(resolveSyncFailureCopy({ status: 403, code: 'DEVICE_REVOKED' }).code).toBe('DEVICE_REVOKED');
    expect(resolveSyncFailureCopy({ status: 410, code: 'PLAN_PURGED' }).code).toBe('PLAN_PURGED');
    expect(resolveSyncFailureCopy({ status: 401, code: null })).toEqual(SYNC_ERROR_COPY.SESSION_EXPIRED);
    expect(resolveSyncFailureCopy({ status: 403, code: 'UNKNOWN_SERVER_CODE' }).code).toBe('FORBIDDEN');
    expect(resolveSyncFailureCopy({ status: 409 })).toEqual(SYNC_ERROR_COPY.CONFLICT);
    expect(resolveSyncFailureCopy({ status: 410 })).toEqual(SYNC_ERROR_COPY.GONE);
    expect(resolveSyncFailureCopy({ status: 429 })).toEqual(SYNC_ERROR_COPY.RATE_LIMITED);
    expect(resolveSyncFailureCopy({ status: 500 })).toEqual(SYNC_ERROR_COPY.SERVER_ERROR);
    expect(resolveSyncFailureCopy({ status: 502 })).toEqual(SYNC_ERROR_COPY.SERVER_ERROR);
    expect(resolveSyncFailureCopy({ status: 400 })).toEqual(SYNC_ERROR_COPY.UNKNOWN);
    expect(resolveSyncFailureCopy({ network: true })).toEqual(SYNC_ERROR_COPY.NETWORK_UNAVAILABLE);
    expect(resolveSyncFailureCopy({ network: true, status: 503 }).code).toBe('NETWORK_UNAVAILABLE');
  });

  it('传输层 TLS 与响应上限错误有明确文案且保留本地数据', () => {
    expect(SYNC_ERROR_COPY.TLS_ERROR.title).toContain('校验');
    expect(SYNC_ERROR_COPY.TLS_ERROR.message).toContain('证书');
    expect(SYNC_ERROR_COPY.TLS_ERROR.preserveLocalData).toBe(true);
    expect(SYNC_ERROR_COPY.SYNC_RESPONSE_TOO_LARGE.message).toContain('上限');
    expect(SYNC_ERROR_COPY.SYNC_RESPONSE_TOO_LARGE.preserveLocalData).toBe(true);
  });

  it('地址校验失败与重定向拒绝有独立文案，不冒充权限错误', () => {
    expect(SYNC_ERROR_COPY.INVALID_SERVER_URL.title).toContain('地址');
    expect(SYNC_ERROR_COPY.INVALID_SERVER_URL.message).toContain('HTTPS');
    expect(SYNC_ERROR_COPY.INVALID_SERVER_URL.retry).toBe('none');
    expect(SYNC_ERROR_COPY.INVALID_SERVER_URL.preserveLocalData).toBe(true);
    expect(SYNC_ERROR_COPY.REDIRECT_BLOCKED.title).toContain('重定向');
    expect(SYNC_ERROR_COPY.REDIRECT_BLOCKED.message).toContain('拒绝跟随');
    expect(SYNC_ERROR_COPY.REDIRECT_BLOCKED.retry).toBe('none');
    expect(SYNC_ERROR_COPY.REDIRECT_BLOCKED.preserveLocalData).toBe(true);
    expect(resolveSyncFailureCopy({ code: 'INVALID_SERVER_URL' })).toEqual(SYNC_ERROR_COPY.INVALID_SERVER_URL);
    expect(resolveSyncFailureCopy({ code: 'REDIRECT_BLOCKED' })).toEqual(SYNC_ERROR_COPY.REDIRECT_BLOCKED);
    expect(resolveSyncFailureCopy({ status: 403 })).toEqual(SYNC_ERROR_COPY.FORBIDDEN);
    expect(SYNC_ERROR_COPY.FORBIDDEN.title).toContain('没有权限');
  });

  it('普通 403/410/5xx/429 可退避重试且不清数据', () => {
    for (const input of [{ status: 403 }, { status: 410 }, { status: 500 }, { status: 429 }]) {
      expect(resolveSyncFailureCopy(input).retry).toBe('backoff');
      expect(resolveSyncFailureCopy(input).preserveLocalData).toBe(true);
    }
  });
});
