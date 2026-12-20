/**
 * 分享令牌哈希与盐管理。
 *
 * 分享令牌使用 `HMAC-SHA256(shareTokenSalt, token)` 存储为 `token_hash`（前缀 `v1$`）；
 * 盐是必需输入，缺失时直接报错，不对未加盐哈希做查询回退。
 * 受控恢复会轮换 `DATA_DIR/secrets/share_token_salt` 并撤销全部分享链接。
 */
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 分享令牌盐文件名（位于 DATA_DIR/secrets）。 */
export const SHARE_TOKEN_SALT_FILENAME = 'share_token_salt';

/** 计算加盐令牌哈希；盐为空时拒绝计算，避免静默落入未加盐哈希。 */
export function hashShareToken(token: string, salt: string): string {
  if (!salt) throw new Error('分享令牌哈希盐不能为空');
  return `v1$${createHmac('sha256', salt).update(token, 'utf8').digest('hex')}`;
}

/** 分享令牌盐文件绝对路径。 */
export function shareTokenSaltPath(dataDir: string): string {
  return join(dataDir, 'secrets', SHARE_TOKEN_SALT_FILENAME);
}

/** 写入分享令牌盐（0600）。 */
export function writeShareTokenSalt(dataDir: string, salt: string): string {
  const path = shareTokenSaltPath(dataDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${salt}\n`, { encoding: 'utf8', mode: 0o600 });
  return path;
}

/**
 * 读取分享令牌盐；不存在时生成并持久化。
 *
 * @throws Error 文件存在但内容过短（小于 32 字符，视为损坏，不静默重建）。
 */
export function loadOrCreateShareTokenSalt(dataDir: string): string {
  const path = shareTokenSaltPath(dataDir);
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length === 0) {
      // 空文件与不存在等价：允许首次生成。
    } else if (existing.length < 32) {
      throw new Error(`分享令牌盐文件 ${path} 内容异常（长度 ${existing.length}，需 ≥ 32）`);
    } else {
      return existing;
    }
  }
  const generated = randomBytes(32).toString('hex');
  writeShareTokenSalt(dataDir, generated);
  return generated;
}

/** 轮换分享令牌盐（受控恢复专用），返回新盐。 */
export function rotateShareTokenSalt(dataDir: string): string {
  const salt = randomBytes(32).toString('hex');
  writeShareTokenSalt(dataDir, salt);
  return salt;
}
