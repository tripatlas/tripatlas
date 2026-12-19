-- 平台超管计划正文查看的限时授权（break-glass）。
-- 授权必须由超管二次确认并填写原因；到期或被撤销后不可继续读取正文。
CREATE TABLE IF NOT EXISTS admin_break_glass_grants (
  id                 TEXT PRIMARY KEY,
  admin_user_id      TEXT NOT NULL REFERENCES users(id),
  plan_id            TEXT NOT NULL REFERENCES plans(id),
  reason             TEXT NOT NULL,
  granted_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  revoked_at         TEXT,
  revoked_by_user_id TEXT
);
CREATE INDEX IF NOT EXISTS ix_abg_admin_plan_expires ON admin_break_glass_grants(admin_user_id, plan_id, expires_at);
CREATE INDEX IF NOT EXISTS ix_abg_plan                 ON admin_break_glass_grants(plan_id);
