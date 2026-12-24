-- ============================================================================
-- 005_private_drafts.sql — 私有草稿：账号归属、LWW 同步字段与撤回墓碑
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- - 草稿从「计划共享数据」改为「计划 × 作者账号」的私有数据：仅创建者本人及其
--   同账号设备可见，不再随计划物理删除而级联丢失；计划清除/成员离开改为撤回墓碑
--   （status = 'revoked'，清空载荷），由各设备拉取后收敛。
-- - 新增 LWW 与增量拉取字段：updated_at / writer_id / sync_seq / revoked_reason。
-- - private_draft_counters 按账号分配单调 sync_seq，作为设备端拉取游标。
-- - 时间一律 ISO 8601 UTC 文本；布尔一律 INTEGER 0/1。
-- ============================================================================

CREATE TABLE private_draft_counters (
  user_id TEXT PRIMARY KEY,
  seq     INTEGER NOT NULL
);

CREATE TABLE drafts_new (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL,
  version_no         INTEGER NOT NULL,
  payload            TEXT NOT NULL,
  issues             TEXT,
  source_channel     TEXT NOT NULL,
  status             TEXT NOT NULL, -- pending | adopted | rejected | discarded | revoked
  reply              TEXT,
  ai_reply           TEXT,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  adopted_version_id TEXT,
  base_version_id    TEXT,
  updated_at         TEXT NOT NULL,
  writer_id          TEXT NOT NULL,
  sync_seq           INTEGER NOT NULL DEFAULT 0,
  revoked_reason     TEXT              -- plan_purged | member_removed | member_left | plan_cleared | account_deleted
);

-- 旧行回填：updated_at = created_at，writer_id = 'server'，并按作者与创建顺序分配
-- 初始 sync_seq（每位作者从 1 开始），使迁移后的草稿仍能被设备端全量拉取。
INSERT INTO drafts_new (
  id, plan_id, version_no, payload, issues, source_channel, status, reply, ai_reply,
  created_by, created_at, expires_at, adopted_version_id, base_version_id,
  updated_at, writer_id, sync_seq, revoked_reason
)
SELECT
  id, plan_id, version_no, payload, issues, source_channel, status, reply, ai_reply,
  created_by, created_at, expires_at, adopted_version_id, base_version_id,
  created_at, 'server',
  CASE
    WHEN created_by IS NULL THEN 0
    ELSE ROW_NUMBER() OVER (PARTITION BY created_by ORDER BY created_at ASC, id ASC)
  END,
  NULL
FROM drafts;

DROP TABLE drafts;

ALTER TABLE drafts_new RENAME TO drafts;

CREATE INDEX ix_drafts_plan_status   ON drafts (plan_id, status);
CREATE INDEX ix_drafts_expires       ON drafts (expires_at);
CREATE INDEX ix_drafts_base_version  ON drafts (base_version_id);
CREATE INDEX ix_drafts_author_sync   ON drafts (created_by, sync_seq);

INSERT INTO private_draft_counters (user_id, seq)
SELECT created_by, MAX(sync_seq)
  FROM drafts
 WHERE created_by IS NOT NULL
 GROUP BY created_by;
