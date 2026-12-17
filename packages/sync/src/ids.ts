/**
 * 同步实体 ID 生成器（UUIDv7）。
 *
 * - 使用 `crypto.getRandomValues`，不依赖安全上下文才可用的 `crypto.randomUUID`；
 * - 随机源与时间戳均可注入，便于测试与确定性验证；
 * - 时间只用于生成 ID 与展示，不参与合并、校验或哈希计算。
 */

const MAX_UUID_V7_TIMESTAMP = 0xffffffffffff;

export interface UuidV7Options {
  /** 毫秒时间戳；默认取当前时间。仅用于生成 ID。 */
  nowMs?: number;
  /** 注入随机源；返回至少 16 字节的 Uint8Array。 */
  randomBytes?: (length: number) => Uint8Array;
}

interface CryptoLike {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

function defaultRandomBytes(length: number): Uint8Array {
  const cryptoObject = (globalThis as { crypto?: CryptoLike }).crypto;
  if (!cryptoObject || typeof cryptoObject.getRandomValues !== 'function') {
    throw new Error('当前运行环境缺少 crypto.getRandomValues，无法生成同步 ID');
  }
  const bytes = new Uint8Array(length);
  cryptoObject.getRandomValues(bytes);
  return bytes;
}

/**
 * 生成 UUIDv7（小写连字符格式）。
 * 48 位毫秒时间戳 + 版本 7 + 变体 10 + 其余随机位。
 */
export function generateUuidV7(options: UuidV7Options = {}): string {
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_UUID_V7_TIMESTAMP) {
    throw new RangeError('UUIDv7 时间戳必须是 48 位范围内的非负整数毫秒值');
  }
  const randomSource = options.randomBytes ?? defaultRandomBytes;
  const random = randomSource(16);
  if (!(random instanceof Uint8Array) || random.length < 16) {
    throw new RangeError('UUIDv7 随机源必须返回至少 16 字节的 Uint8Array');
  }

  const bytes = new Uint8Array(16);
  const high = Math.floor(nowMs / 0x100000000);
  const low = nowMs >>> 0;
  bytes[0] = (high >>> 8) & 0xff;
  bytes[1] = high & 0xff;
  bytes[2] = (low >>> 24) & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;
  for (let i = 6; i < 16; i += 1) {
    bytes[i] = random[i] ?? 0;
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 校验字符串是否为合法 UUIDv7（小写、版本 7、变体 10xx）。 */
export function isValidUuidV7(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  );
}

/** 同步实体 ID 前缀，便于识别实体类型。 */
export const SYNC_ID_PREFIXES = {
  plan: 'pl',
  member: 'mem',
  itineraryVersion: 'iv',
  expense: 'exp',
  attachment: 'att',
  op: 'op',
  draft: 'dr',
  template: 'tpl',
} as const;

export type SyncIdKind = keyof typeof SYNC_ID_PREFIXES;

/** 单数别名，便于按常量名引用前缀表。 */
export const SYNC_ID_PREFIX = SYNC_ID_PREFIXES;

/** 生成带实体前缀的同步 ID，例如 `pl_<uuidv7>`。 */
export function newSyncId(kind: SyncIdKind, options: UuidV7Options = {}): string {
  return `${SYNC_ID_PREFIXES[kind]}_${generateUuidV7(options)}`;
}
