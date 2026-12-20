/**
 * 同步协议版本协商。
 *
 * 协议版本与合并规则版本随操作信封一起发送；协商失败时显式拒绝，不降级猜测。
 * 这些常量是共享内核、客户端、服务端与文档的唯一来源。
 */

/** 同步协议版本。修改信封结构或不兼容的传输语义时递增。 */
export const SYNC_PROTOCOL_VERSION = 1;

/** 合并与冲突规则版本。修改寄存器语义、冲突判定或投影规则时递增。 */
export const SYNC_MERGE_RULES_VERSION = 1;

/** 首版同步客户端的最低版本（语义化版本）。低于该版本的客户端不得绑定或同步。 */
export const SYNC_MIN_CLIENT_VERSION = '0.1.0';

export type SyncNegotiationErrorCode =
  | 'UNSUPPORTED_PROTOCOL_VERSION'
  | 'UNSUPPORTED_MERGE_RULES_VERSION'
  | 'CLIENT_VERSION_TOO_OLD';

export interface SyncProtocolCompatibilityInput {
  protocolVersion: number;
  mergeRulesVersion: number;
  /** 客户端声明的应用版本（`主.次.修订`，可带 `-预发布` / `+构建` 后缀）。 */
  clientVersion: string;
}

export interface SyncProtocolDescriptor {
  protocolVersion: number;
  mergeRulesVersion: number;
  minClientVersion: string;
}

export type SyncProtocolCompatibility =
  | { compatible: true; server: SyncProtocolDescriptor }
  | {
      compatible: false;
      code: SyncNegotiationErrorCode;
      message: string;
      server: SyncProtocolDescriptor;
    };

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(version: string): [number, number, number] | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 比较两个语义化版本。
 *
 * @returns 负数表示 a 低于 b，0 表示相同（忽略预发布/构建后缀），正数表示 a 高于 b；
 *   任一版本格式不合法时返回 null。
 */
export function compareClientVersions(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 当前服务端协议描述（用于实例协商响应与错误详情）。 */
export function currentSyncProtocolDescriptor(): SyncProtocolDescriptor {
  return {
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    minClientVersion: SYNC_MIN_CLIENT_VERSION,
  };
}

/**
 * 校验客户端协议版本、合并规则版本与最低客户端版本。
 *
 * 校验顺序固定：协议版本 → 合并规则版本 → 客户端版本；返回第一个不兼容原因。
 */
export function checkSyncProtocolCompatibility(input: SyncProtocolCompatibilityInput): SyncProtocolCompatibility {
  const server = currentSyncProtocolDescriptor();
  if (input.protocolVersion !== SYNC_PROTOCOL_VERSION) {
    return {
      compatible: false,
      code: 'UNSUPPORTED_PROTOCOL_VERSION',
      message: `不支持的同步协议版本：${String(input.protocolVersion)}（服务端为 ${SYNC_PROTOCOL_VERSION}）`,
      server,
    };
  }
  if (input.mergeRulesVersion !== SYNC_MERGE_RULES_VERSION) {
    return {
      compatible: false,
      code: 'UNSUPPORTED_MERGE_RULES_VERSION',
      message: `不支持的合并规则版本：${String(input.mergeRulesVersion)}（服务端为 ${SYNC_MERGE_RULES_VERSION}）`,
      server,
    };
  }
  const comparison = compareClientVersions(input.clientVersion, SYNC_MIN_CLIENT_VERSION);
  if (comparison === null || comparison < 0) {
    return {
      compatible: false,
      code: 'CLIENT_VERSION_TOO_OLD',
      message: `客户端版本 ${input.clientVersion || '未知'} 低于最低要求 ${SYNC_MIN_CLIENT_VERSION}，请升级后再同步`,
      server,
    };
  }
  return { compatible: true, server };
}
