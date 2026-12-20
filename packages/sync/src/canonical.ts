/**
 * 规范 JSON、纯 TS UTF-8 / SHA-256 与域分隔哈希。
 *
 * 规则：
 * - 对象键按 UTF-8 字节序升序；字符串（含对象键）统一 NFC；
 * - 只允许 null / boolean / 安全整数 / 有限非整数浮点 / 有限字符串 / 数组 / 普通对象；
 * - 拒绝 undefined、非有限数、-0、非安全整数、稀疏数组、非普通对象、
 *   symbol / function / bigint 与孤立代理项；
 * - 显式 null 是值，缺失键是不存在，二者不互换。
 *
 * 本文件不使用 TextEncoder、crypto.subtle 或任何平台 API，浏览器、Node 与移动端
 * WebView 内结果逐字节一致。
 */

/** 规范值：可无损往返 JSON 且满足上述规则的纯值。 */
export type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | CanonicalValue[]
  | CanonicalObject;

/** 规范普通对象。 */
export type CanonicalObject = { [key: string]: CanonicalValue };

/** 规范化失败异常（与协议错误码解耦，由各调用方映射为对应错误码）。 */
export class CanonicalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalError';
  }
}

export const VALUE_HASH_DOMAIN = 'tripatlas.sync.value.v1\n';
export const PAYLOAD_HASH_DOMAIN = 'tripatlas.sync.payload.v1\n';
export const CONFLICT_ID_DOMAIN = 'tripatlas.sync.conflict.v1\n';
export const BASELINE_OP_ID_DOMAIN = 'tripatlas.sync.baseline-op.v1\n';
export const PREVIEW_HASH_DOMAIN = 'tripatlas.sync.preview.v1\n';

/** 判断字符串是否包含孤立 UTF-16 代理项。 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** 规范化并校验字符串：NFC、拒绝孤立代理项。 */
function canonicalString(value: string): string {
  if (hasLoneSurrogate(value)) {
    throw new CanonicalError('字符串包含孤立 UTF-16 代理项');
  }
  return value.normalize('NFC');
}

/** 纯 TypeScript UTF-8 编码；孤立代理项按标准替换为 U+FFFD。 */
export function utf8Encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** 按 UTF-8 字节序比较两个字符串；返回负数、0 或正数。 */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const left = utf8Encode(a);
  const right = utf8Encode(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l - r;
  }
  return left.length - right.length;
}

/** SHA-256 轮常量。 */
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** 纯 TS SHA-256，返回 64 位小写十六进制（不带前缀）。 */
export function sha256HexBytes(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;

  const high = Math.floor(bitLength / 0x100000000) >>> 0;
  const low = bitLength >>> 0;
  const lengthOffset = paddedLength - 8;
  buffer[lengthOffset] = (high >>> 24) & 0xff;
  buffer[lengthOffset + 1] = (high >>> 16) & 0xff;
  buffer[lengthOffset + 2] = (high >>> 8) & 0xff;
  buffer[lengthOffset + 3] = high & 0xff;
  buffer[lengthOffset + 4] = (low >>> 24) & 0xff;
  buffer[lengthOffset + 5] = (low >>> 16) & 0xff;
  buffer[lengthOffset + 6] = (low >>> 8) & 0xff;
  buffer[lengthOffset + 7] = low & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Array<number>(64).fill(0);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const p = offset + i * 4;
      w[i] =
        (((buffer[p] ?? 0) << 24) |
          ((buffer[p + 1] ?? 0) << 16) |
          ((buffer[p + 2] ?? 0) << 8) |
          (buffer[p + 3] ?? 0)) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15] ?? 0;
      const y = w[i - 2] ?? 0;
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((part) => part.toString(16).padStart(8, '0'))
    .join('');
}

/** SHA-256 文本的裸十六进制。 */
export function sha256HexText(text: string): string {
  return sha256HexBytes(utf8Encode(text));
}

/** 计算字节 SHA-256，返回 `sha256:<64 位小写十六进制>`。 */
export function sha256Bytes(bytes: Uint8Array): string {
  return `sha256:${sha256HexBytes(bytes)}`;
}

/** 计算文本 SHA-256，返回 `sha256:<64 位小写十六进制>`。 */
export function sha256Text(text: string): string {
  return `sha256:${sha256HexText(text)}`;
}

/** 递归校验并规范化值，返回全新的 JSON 安全值（对象键已按字节序排列）。 */
export function canonicalizeValue(value: unknown): CanonicalValue {
  if (value === null) return null;

  const kind = typeof value;
  if (kind === 'boolean') return value as boolean;
  if (kind === 'string') return canonicalString(value as string);
  if (kind === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) throw new CanonicalError('不允许非有限数字');
    if (Object.is(num, -0)) throw new CanonicalError('不允许 -0');
    if (Number.isInteger(num) && !Number.isSafeInteger(num)) {
      throw new CanonicalError('只允许安全整数，超出安全范围');
    }
    return num;
  }
  if (kind === 'undefined') throw new CanonicalError('不允许 undefined');
  if (kind === 'bigint' || kind === 'symbol' || kind === 'function') {
    throw new CanonicalError(`不允许 ${kind} 值`);
  }

  if (Array.isArray(value)) {
    const result: CanonicalValue[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw new CanonicalError('不允许稀疏数组空位');
      result.push(canonicalizeValue(value[i]));
    }
    return result;
  }

  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new CanonicalError('只允许普通对象');
  }
  const source = value as Record<string, unknown>;
  if (Object.getOwnPropertySymbols(source).length > 0) {
    throw new CanonicalError('不允许 symbol 属性');
  }
  const ownNames = Object.getOwnPropertyNames(source);
  const enumerableKeys = Object.keys(source);
  if (ownNames.length !== enumerableKeys.length) {
    throw new CanonicalError('不允许不可枚举属性');
  }

  const entries = new Map<string, CanonicalValue>();
  for (const rawKey of enumerableKeys) {
    const key = canonicalString(rawKey);
    if (entries.has(key)) throw new CanonicalError('NFC 规范化后对象键冲突');
    const item = source[rawKey];
    if (item === undefined) throw new CanonicalError('对象属性值不允许 undefined');
    entries.set(key, canonicalizeValue(item));
  }

  const sortedKeys = Array.from(entries.keys()).sort(compareUtf8);
  const result: CanonicalObject = {};
  for (const key of sortedKeys) {
    Object.defineProperty(result, key, {
      value: entries.get(key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

/** 规范化 JSON 序列化。 */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(canonicalizeValue(value));
}

function serializeCanonical(value: CanonicalValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonical(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort(compareUtf8);
  const parts = keys.map((key) => `${JSON.stringify(key)}:${serializeCanonical(value[key] ?? null)}`);
  return `{${parts.join(',')}}`;
}

/** 深拷贝规范值，确保返回值与输入不共享可变对象引用。 */
export function cloneCanonicalValue(value: CanonicalValue): CanonicalValue {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneCanonicalValue(item));
  const clone: CanonicalObject = {};
  for (const key of Object.keys(value).sort(compareUtf8)) {
    Object.defineProperty(clone, key, {
      value: cloneCanonicalValue(value[key] ?? null),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return clone;
}

/**
 * 计算规范值的值哈希：域分隔 `tripatlas.sync.value.v1\n`，
 * 返回 `sha256:<64 位小写十六进制>`，与 payload / preview 等哈希域隔离。
 */
export function hashCanonicalValue(value: unknown): string {
  return `sha256:${domainHashHex(VALUE_HASH_DOMAIN, value)}`;
}

/** 域分隔哈希的裸十六进制。 */
function domainHashHex(domain: string, value: unknown): string {
  return sha256HexText(domain + canonicalJson(value));
}

/** 计算操作载荷哈希（信封去掉 payloadHash 后按域分隔规范化哈希）。 */
export function computePayloadHash(envelopeWithoutPayloadHash: unknown): string {
  return `sha256:${domainHashHex(PAYLOAD_HASH_DOMAIN, envelopeWithoutPayloadHash)}`;
}

/** 计算冲突 ID：`cf_<hex>`，输入 opIds 内部按字节序排序。 */
export function computeConflictId(input: {
  planId: string;
  register: string;
  opIds: readonly string[];
}): string {
  const opIds = [...input.opIds].sort(compareUtf8);
  const hex = domainHashHex(CONFLICT_ID_DOMAIN, {
    planId: input.planId,
    register: input.register,
    opIds,
  });
  return `cf_${hex}`;
}

/** 计算 fork 基线操作 ID：`bo_<hex>`，由绑定会话与实体位置唯一确定。 */
export function computeBaselineOpId(input: {
  protocolVersion: number;
  mergeRulesVersion: number;
  libraryId: string;
  bindingSessionId: string;
  planId: string;
  register: string;
}): string {
  const hex = domainHashHex(BASELINE_OP_ID_DOMAIN, {
    protocolVersion: input.protocolVersion,
    mergeRulesVersion: input.mergeRulesVersion,
    libraryId: input.libraryId,
    bindingSessionId: input.bindingSessionId,
    planId: input.planId,
    register: input.register,
  });
  return `bo_${hex}`;
}

/** 计算绑定预览哈希（域分隔规范化哈希）。 */
export function computePreviewHash(content: unknown): string {
  return `sha256:${domainHashHex(PREVIEW_HASH_DOMAIN, content)}`;
}
