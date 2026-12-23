-- ============================================================================
-- 004_registration_access.sql — 注册策略、邮箱验证、邀请注册链接与邮件服务配置
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- - 平台设置单例行 id = 'singleton'
-- - 时间一律 ISO 8601 UTC 文本；布尔一律 INTEGER 0/1
-- - 令牌 / 验证码只存哈希或加密密文，绝不落明文
-- ============================================================================

-- 平台注册策略（单例；无记录时等价于 mode = 'open' 且邮箱验证关闭）
CREATE TABLE IF NOT EXISTS platform_registration_policy (
  id                         TEXT PRIMARY KEY,
  mode                       TEXT NOT NULL DEFAULT 'open', -- open | invite_only | closed
  email_verification_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at                 TEXT,
  updated_by                 TEXT
);

-- 平台发信 SMTP 配置（单例；password_ciphertext 为应用密钥作用域加密）
CREATE TABLE IF NOT EXISTS platform_mail_config (
  id                   TEXT PRIMARY KEY,
  host                 TEXT NOT NULL,
  port                 INTEGER NOT NULL,
  secure               TEXT NOT NULL DEFAULT 'starttls', -- none | starttls | tls
  username             TEXT NOT NULL,
  password_ciphertext  TEXT NOT NULL,
  from_name            TEXT NOT NULL,
  from_address         TEXT NOT NULL,
  verified_at          TEXT,
  verified_fingerprint TEXT,
  updated_at           TEXT NOT NULL,
  updated_by           TEXT
);

-- 邮箱验证码（注册 / 重置密码）：只存 HMAC 哈希，不存明文验证码
CREATE TABLE IF NOT EXISTS email_verification_codes (
  id             TEXT PRIMARY KEY,
  purpose        TEXT NOT NULL, -- register | password_reset
  email          TEXT NOT NULL,
  code_hash      TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  consumed_at    TEXT,
  invalidated_at TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  created_ip     TEXT,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_email_verification_codes_email ON email_verification_codes (email, created_at);
CREATE INDEX IF NOT EXISTS ix_email_verification_codes_lookup ON email_verification_codes (purpose, email, created_at);

-- 平台注册邀请链接：只存 token 的 sha256 与末位提示
CREATE TABLE IF NOT EXISTS platform_invite_links (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  token_hint  TEXT NOT NULL,
  note        TEXT,
  max_uses    INTEGER NOT NULL,
  used_count  INTEGER NOT NULL DEFAULT 0,
  expires_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT
);

CREATE INDEX IF NOT EXISTS ix_platform_invite_links_created ON platform_invite_links (created_at, id);

-- 通过邀请链接成功注册的账号记录（账号注销不退还名额，也不删除记录）
CREATE TABLE IF NOT EXISTS platform_invite_registrations (
  id             TEXT PRIMARY KEY,
  invite_link_id TEXT NOT NULL REFERENCES platform_invite_links(id),
  user_id        TEXT NOT NULL UNIQUE REFERENCES users(id),
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_platform_invite_registrations_link ON platform_invite_registrations (invite_link_id, created_at);
