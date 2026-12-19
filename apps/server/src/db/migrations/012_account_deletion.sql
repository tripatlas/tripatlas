-- 账号自助注销：申请时间与冷静期到期时间（默认 7 天，可由配置调整）。
ALTER TABLE users ADD COLUMN deletion_requested_at TEXT;
ALTER TABLE users ADD COLUMN deletion_scheduled_at TEXT;
