/**
 * 密码哈希、令牌派生与脱敏。
 *
 * 服务端技术选型 的鉴权选型：**邮箱 + 密码（scrypt 哈希）+ Bearer Token（服务端 session 表）**。
 * - 密码哈希用 `node:crypto` 的 scrypt（慢哈希），绝不存明文、绝不进任何响应与审计；
 * - 分享链接口令同样用 scrypt（分享链接规格：4–6 位数字，慢哈希存储）；
 * - session / 分享 token 只落库 `sha256(token)`，明文仅在创建时返回一次。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';

import { AppError } from './errors.js';

/** scrypt 参数（N=16384, r=8, p=1）。 */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_LEN = 16;
const SCRYPT_PREFIX = 'scrypt';

/** 生成一个高熵随机 token（base64url）。 */
export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** 生成 128 位随机分享 token（分享链接规格：`crypto.randomBytes(16)`）。 */
export function newShareToken(): string {
  return randomBytes(16).toString('base64url');
}

/** 计算内容的 sha256 十六进制摘要（用于 token_hash 落库）。 */
export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 可恢复凭证的对称加密算法（分享令牌需要「创建者随时可复制」）。 */
const SECRET_CIPHER = 'aes-256-gcm';
const SECRET_IV_BYTES = 12;

/**
 * 用应用密钥加密一段明文，返回可落库的 `v1.iv.tag.ciphertext`。
 *
 * 【为什么不用明文】数据库备份 / 误导出时不应直接泄露仍可访问的分享令牌；
 * 加密后即便拿到库，没有 `SECRET_KEY` 也解不开。
 */
export function encryptSecret(plain: string, secret: string): string {
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const iv = randomBytes(SECRET_IV_BYTES);
  const cipher = createCipheriv(SECRET_CIPHER, key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

/** 解密 `encryptSecret` 的产物；密钥不对 / 格式损坏返回 `null`（不抛给调用方）。 */
export function decryptSecret(payload: string, secret: string): string | null {
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const key = createHash('sha256').update(secret, 'utf8').digest();
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const tag = Buffer.from(parts[2] ?? '', 'base64url');
    const data = Buffer.from(parts[3] ?? '', 'base64url');
    const decipher = createDecipheriv(SECRET_CIPHER, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** 用途绑定的密钥派生：同一 SECRET_KEY 在不同用途 / 作用域下不可互相解密。 */
function scopedKey(secret: string, purpose: string): Buffer {
  return createHash('sha256').update(`${purpose}\0${secret}`, 'utf8').digest();
}

/**
 * 加密带作用域的凭证（AI Key 等）：AAD 绑定所有者，密文被搬到另一行也无法解密。
 *
 * @param plain 明文。
 * @param secret 应用密钥（SECRET_KEY）。
 * @param scope 作用域（如 `user_ai:<userId>` / `platform_ai`）。
 */
export function encryptScopedSecret(plain: string, secret: string, scope: string): string {
  const iv = randomBytes(SECRET_IV_BYTES);
  const cipher = createCipheriv(SECRET_CIPHER, scopedKey(secret, 'scoped-secret'), iv);
  cipher.setAAD(Buffer.from(scope, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v2', iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

/** 解密 `encryptScopedSecret` 的产物；密钥 / 作用域不匹配或格式损坏返回 `null`。 */
export function decryptScopedSecret(payload: string, secret: string, scope: string): string | null {
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== 'v2') return null;
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const tag = Buffer.from(parts[2] ?? '', 'base64url');
    const data = Buffer.from(parts[3] ?? '', 'base64url');
    const decipher = createDecipheriv(SECRET_CIPHER, scopedKey(secret, 'scoped-secret'), iv);
    decipher.setAAD(Buffer.from(scope, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** scrypt 并发上限：避免登录/注册高峰耗尽 libuv 线程池与内存。 */
export const SCRYPT_MAX_CONCURRENCY = 2;

/** scrypt 等待队列上限：排队已满时快速失败，避免请求无限堆积。 */
export const SCRYPT_MAX_QUEUE = 16;

let activeScrypt = 0;
const scryptWaiters: Array<() => void> = [];

function scryptOverloadedError(): AppError {
  return new AppError(
    429,
    'RATE_LIMITED',
    { reason: 'scrypt_overloaded', retry_after_ms: 1000, retry_after_seconds: 1 },
    '服务器繁忙，请稍后重试',
  );
}

async function acquireScryptSlot(): Promise<void> {
  if (activeScrypt < SCRYPT_MAX_CONCURRENCY) {
    activeScrypt += 1;
    return;
  }
  if (scryptWaiters.length >= SCRYPT_MAX_QUEUE) {
    throw scryptOverloadedError();
  }
  await new Promise<void>((resolve) => {
    scryptWaiters.push(resolve);
  });
}

function releaseScryptSlot(): void {
  const next = scryptWaiters.shift();
  if (next) {
    // 名额直接移交给队首等待者，不经过「先减后加」的竞态窗口。
    next();
    return;
  }
  activeScrypt = Math.max(0, activeScrypt - 1);
}

/** 异步 scrypt 派生，经进程内并发闸门限流。 */
async function scryptDerive(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  await acquireScryptSlot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(password, salt, keylen, options, (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      });
    });
  } finally {
    releaseScryptSlot();
  }
}

/**
 * 计算口令哈希（异步，避免阻塞事件循环）。
 *
 * 格式：`scrypt$N$r$p$<saltBase64>$<hashBase64>` —— 参数随哈希一起存储，便于未来调参而不破坏旧哈希。
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_LEN);
  const derived = await scryptDerive(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    SCRYPT_PREFIX,
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('base64'),
    derived.toString('base64'),
  ].join('$');
}

/** 校验口令是否与已存哈希匹配（异步 scrypt + 恒定时间比较）。 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== SCRYPT_PREFIX) return false;
  const n = Number.parseInt(parts[1] ?? '', 10);
  const r = Number.parseInt(parts[2] ?? '', 10);
  const p = Number.parseInt(parts[3] ?? '', 10);
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const expected = Buffer.from(parts[5] ?? '', 'base64');
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || expected.length === 0) {
    return false;
  }
  const actual = await scryptDerive(password, salt, expected.length, { N: n, r, p });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 邮箱脱敏：`d***@example.com`（平台用户列表接口的通用要求）。 */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const head = local.slice(0, 1);
  return `${head}***${domain}`;
}

/** 手机号脱敏：`138****1234`（平台用户列表接口的通用要求）。 */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  if (phone.length <= 4) return '****';
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

/** 截断 IP 到前 3 段（分享链接规格：访问日志保留 IP 段）。 */
export function ipPrefix(ip: string | null | undefined): string {
  if (!ip) return 'unknown';
  if (ip.includes(':')) {
    // IPv6：保留前 3 组
    const parts = ip.split(':');
    return `${parts.slice(0, 3).join(':')}:*`;
  }
  const parts = ip.split('.');
  if (parts.length !== 4) return ip;
  return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
}

/** 客户端 IP 的兜底提取（尊重 TRUST_PROXY 的层数设置由 Express 负责）。 */
export function clientIp(req: { ip?: string; socket?: { remoteAddress?: string } }): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}
