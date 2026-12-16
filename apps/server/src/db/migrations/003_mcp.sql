-- ============================================================================
-- 003_mcp.sql —— MCP 接入配置与用户令牌
--
-- 方言中立：主键为应用层生成的 UUID 文本，布尔用 INTEGER 0/1，
-- 时间用 ISO 8601 UTC 文本，令牌密文用 SECRET_KEY 派生密钥加密。
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_mcp_config (
  id                    TEXT PRIMARY KEY,
  enabled               INTEGER NOT NULL DEFAULT 0,
  public_base_url       TEXT,
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
  updated_at            TEXT,
  updated_by            TEXT
);

CREATE TABLE IF NOT EXISTS user_mcp_tokens (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash       TEXT NOT NULL UNIQUE,
  token_ciphertext TEXT NOT NULL,
  token_hint       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT,
  revoked_at       TEXT
);

CREATE INDEX IF NOT EXISTS ix_user_mcp_tokens_user ON user_mcp_tokens(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS ix_user_mcp_tokens_last_used ON user_mcp_tokens(last_used_at DESC);
