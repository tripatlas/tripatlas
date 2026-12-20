import { describe, expect, it } from 'vitest';

import {
  checkSyncProtocolCompatibility,
  compareClientVersions,
  currentSyncProtocolDescriptor,
  SYNC_MERGE_RULES_VERSION,
  SYNC_MIN_CLIENT_VERSION,
  SYNC_PROTOCOL_VERSION,
} from '../src/index';

describe('同步协议版本协商', () => {
  it('协议与合并规则版本常量为首版基线值', () => {
    expect(SYNC_PROTOCOL_VERSION).toBe(1);
    expect(SYNC_MERGE_RULES_VERSION).toBe(1);
    expect(SYNC_MIN_CLIENT_VERSION).toBe('0.1.0');
    expect(currentSyncProtocolDescriptor()).toEqual({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      minClientVersion: '0.1.0',
    });
  });

  it('版本比较忽略预发布与构建后缀，非法版本返回 null', () => {
    expect(compareClientVersions('0.2.0', '0.2.0')).toBe(0);
    expect(compareClientVersions('0.2.0-beta.1', '0.2.0')).toBe(0);
    expect(compareClientVersions('0.3.0', '0.2.9')).toBeGreaterThan(0);
    expect(compareClientVersions('0.1.9', '0.2.0')).toBeLessThan(0);
    expect(compareClientVersions('v0.2.0', '0.2.0')).toBeNull();
    expect(compareClientVersions('0.2', '0.2.0')).toBeNull();
  });

  it('协议、合并规则与最低客户端版本都匹配时兼容', () => {
    expect(
      checkSyncProtocolCompatibility({
        protocolVersion: 1,
        mergeRulesVersion: 1,
        clientVersion: '0.1.0',
      }),
    ).toEqual({
      compatible: true,
      server: { protocolVersion: 1, mergeRulesVersion: 1, minClientVersion: '0.1.0' },
    });
    expect(
      checkSyncProtocolCompatibility({
        protocolVersion: 1,
        mergeRulesVersion: 1,
        clientVersion: '1.4.2+build.7',
      }).compatible,
    ).toBe(true);
  });

  it('不支持的协议版本、合并规则版本显式拒绝且顺序固定', () => {
    const protocol = checkSyncProtocolCompatibility({
      protocolVersion: 2,
      mergeRulesVersion: 9,
      clientVersion: '0.0.1',
    });
    expect(protocol.compatible).toBe(false);
    if (!protocol.compatible) {
      expect(protocol.code).toBe('UNSUPPORTED_PROTOCOL_VERSION');
      expect(protocol.message).toContain('2');
      expect(protocol.server.protocolVersion).toBe(1);
    }

    const rules = checkSyncProtocolCompatibility({
      protocolVersion: 1,
      mergeRulesVersion: 2,
      clientVersion: '0.0.1',
    });
    expect(rules.compatible).toBe(false);
    if (!rules.compatible) {
      expect(rules.code).toBe('UNSUPPORTED_MERGE_RULES_VERSION');
    }
  });

  it('低于最低客户端版本或版本格式非法的客户端被拒绝', () => {
    for (const clientVersion of ['0.0.9', '', 'not-a-version', 'v0.1.0']) {
      const result = checkSyncProtocolCompatibility({
        protocolVersion: 1,
        mergeRulesVersion: 1,
        clientVersion,
      });
      expect(result.compatible).toBe(false);
      if (!result.compatible) {
        expect(result.code).toBe('CLIENT_VERSION_TOO_OLD');
        expect(result.server.minClientVersion).toBe(SYNC_MIN_CLIENT_VERSION);
      }
    }
  });
});
