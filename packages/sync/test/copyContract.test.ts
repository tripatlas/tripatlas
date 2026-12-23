import { describe, expect, it } from 'vitest';

import { SYNC_ERROR_CODES } from '../src/errors';
import { resolveSyncFailureCopy, SYNC_ERROR_COPY } from '../../core/src/sync/errorCopy';

describe('共享错误文案与同步内核错误码保持一致', () => {
  it('SYNC_ERROR_CODES 的每个细粒度错误码都有对应的用户文案', () => {
    for (const code of Object.values(SYNC_ERROR_CODES)) {
      const copy = SYNC_ERROR_COPY[code];
      expect(copy, `缺少错误文案：${code}`).toBeDefined();
      expect(copy.code).toBe(code);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.message.length).toBeGreaterThan(0);
      expect(copy.action.length).toBeGreaterThan(0);
      expect(copy.preserveLocalData).toBe(true);
    }
  });

  it('共享文案模块不包含未登记在同步内核里的细粒度错误码', () => {
    const transportOnly = new Set([
      'SESSION_EXPIRED',
      'NETWORK_UNAVAILABLE',
      'TLS_ERROR',
      'SYNC_RESPONSE_TOO_LARGE',
      'INVALID_SERVER_URL',
      'REDIRECT_BLOCKED',
      'FORBIDDEN',
      'GONE',
      'RATE_LIMITED',
      'SERVER_ERROR',
      'UNKNOWN',
    ]);
    const kernelCodes = new Set<string>(Object.values(SYNC_ERROR_CODES));
    for (const key of Object.keys(SYNC_ERROR_COPY)) {
      expect(kernelCodes.has(key) || transportOnly.has(key), `未知文案键：${key}`).toBe(true);
    }
  });

  it('错误码优先于 HTTP 状态码映射处理策略', () => {
    expect(resolveSyncFailureCopy({ status: 403, code: 'DEVICE_REVOKED' }).code).toBe('DEVICE_REVOKED');
    expect(resolveSyncFailureCopy({ status: 403 }).code).toBe('FORBIDDEN');
    expect(resolveSyncFailureCopy({ status: 403 }).retry).toBe('backoff');
    expect(resolveSyncFailureCopy({ status: 410, code: 'PLAN_PURGED' }).code).toBe('PLAN_PURGED');
    expect(resolveSyncFailureCopy({ status: 409 }).code).toBe('CONFLICT');
    expect(resolveSyncFailureCopy({ network: true }).code).toBe('NETWORK_UNAVAILABLE');
    expect(resolveSyncFailureCopy({ status: 503 }).code).toBe('SERVER_ERROR');
    expect(resolveSyncFailureCopy({ status: 401 }).code).toBe('SESSION_EXPIRED');
  });
});
