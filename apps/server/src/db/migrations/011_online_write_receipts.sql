-- 在线写路由统一幂等回执：草稿、账单、行程版本、分享链接共用。
-- 旧 sync_mutations 表直接清理；新回执以幂等键全局唯一，同时记录归属、计划、操作与结果 id。
CREATE TABLE IF NOT EXISTS online_write_receipts (
  idempotency_key TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  plan_id         TEXT NOT NULL,
  operation       TEXT NOT NULL,
  result_id       TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_online_write_receipts_owner ON online_write_receipts(owner_id);
CREATE INDEX IF NOT EXISTS ix_online_write_receipts_plan ON online_write_receipts(plan_id);

DROP TABLE IF EXISTS sync_mutations;
