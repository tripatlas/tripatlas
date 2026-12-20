-- ============================================================================
-- 003_handoff_codes.sql — Web 登录态一次性移交给 Android 客户端的短时凭据
--
-- 仅保存 code 的 sha256，不保存明文；一次性消费，短时过期。
-- 方言中立：TEXT 时间与主键，无 RETURNING / SERIAL。
-- ============================================================================

CREATE TABLE auth_handoff_codes (
  code_hash                  TEXT PRIMARY KEY,
  user_id                    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id                TEXT,
  created_at                 TEXT NOT NULL,
  expires_at                 TEXT NOT NULL,
  consumed_at                TEXT,
  consumed_by_credential_id  TEXT,
  created_ip                 TEXT,
  user_agent                 TEXT
);

CREATE INDEX idx_auth_handoff_codes_user ON auth_handoff_codes (user_id);
CREATE INDEX idx_auth_handoff_codes_expires ON auth_handoff_codes (expires_at);
