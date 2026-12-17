-- 统一数据模型（服务端）：
-- 1. 行程版本：解除 (plan_id, version_no) 唯一约束，增加展示顺序 / 墓碑 / 派生来源，
--    is_active 改为由 plans.active_version_id 单一指针派生。
--    import_level 映射规则：NULL/空白 → L0（历史版本视为完整结构化）；L0~L3 原值保留；
--    其它异常非空值映射为 NULL 触发 NOT NULL/CHECK 失败，整份迁移回滚（明确拒绝脏数据）。
-- 2. 成员：拆分为同步档案（plan_members）与账号链接（plan_member_accounts）。
-- 3. 票据：统一为附件模型（文件名、哈希、大小、墓碑）；expenses.receipts_json 保留为派生投影。
--
-- 说明：本脚本使用标准 SQL 的表重建流程，SQLite 由迁移器关闭外键并在提交前执行
-- foreign_key_check，PostgreSQL 在事务内完成重建；两驱动共用同一迁移文件。

-- ── 1. 行程版本 ────────────────────────────────────────────────────────────
UPDATE plans
   SET active_version_id = (
         SELECT v.id
           FROM itinerary_versions v
          WHERE v.plan_id = plans.id AND v.is_active = 1
          ORDER BY v.version_no DESC, v.id ASC
          LIMIT 1
       )
 WHERE active_version_id IS NULL
   AND EXISTS (
         SELECT 1 FROM itinerary_versions v
          WHERE v.plan_id = plans.id AND v.is_active = 1
       );

ALTER TABLE itinerary_versions RENAME TO itinerary_versions_old;

CREATE TABLE itinerary_versions (
  id                     TEXT PRIMARY KEY,
  plan_id                TEXT NOT NULL REFERENCES plans(id),
  version_no             INTEGER NOT NULL,
  display_order          INTEGER NOT NULL DEFAULT 0,
  data_json              TEXT NOT NULL,
  phases_json            TEXT NOT NULL DEFAULT '[]',
  fingerprint            TEXT NOT NULL,
  contract_version       TEXT NOT NULL,
  renderer_version       TEXT NOT NULL,
  source                 TEXT NOT NULL,
  import_level           TEXT NOT NULL CHECK (import_level IN ('L0', 'L1', 'L2', 'L3')),
  import_report_json     TEXT,
  derived_from_version_id TEXT,
  created_by             TEXT,
  note                   TEXT,
  deleted_at             TEXT,
  created_at             TEXT NOT NULL
);

INSERT INTO itinerary_versions (
  id, plan_id, version_no, display_order, data_json, phases_json, fingerprint,
  contract_version, renderer_version, source, import_level, import_report_json,
  derived_from_version_id, created_by, note, deleted_at, created_at
)
SELECT
  id, plan_id, version_no, version_no, data_json, phases_json, fingerprint,
  contract_version, renderer_version, source,
  CASE
    WHEN import_level IS NULL OR TRIM(import_level) = '' THEN 'L0'
    WHEN TRIM(import_level) IN ('L0', 'L1', 'L2', 'L3') THEN TRIM(import_level)
    ELSE NULL
  END, import_report_json,
  NULL, created_by, note, NULL, created_at
FROM itinerary_versions_old;

DROP TABLE itinerary_versions_old;

CREATE INDEX IF NOT EXISTS ix_itin_plan    ON itinerary_versions(plan_id, version_no DESC);
CREATE INDEX IF NOT EXISTS ix_itin_display ON itinerary_versions(plan_id, display_order);
CREATE INDEX IF NOT EXISTS ix_itin_derived ON itinerary_versions(plan_id, derived_from_version_id);
CREATE INDEX IF NOT EXISTS ix_itin_deleted ON itinerary_versions(plan_id, deleted_at);

-- ── 2. 成员：同步档案 + 账号链接 ──────────────────────────────────────────
ALTER TABLE plan_members RENAME TO plan_members_old;

CREATE TABLE plan_members (
  plan_id      TEXT NOT NULL REFERENCES plans(id),
  member_id    TEXT NOT NULL,
  role         TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url   TEXT,
  joined_at    TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',
  PRIMARY KEY (plan_id, member_id)
);

INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
SELECT plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status
FROM plan_members_old;

CREATE TABLE plan_member_accounts (
  plan_id       TEXT NOT NULL,
  member_id     TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id),
  contact_type  TEXT NOT NULL DEFAULT 'none',
  contact_value TEXT,
  PRIMARY KEY (plan_id, member_id),
  FOREIGN KEY (plan_id, member_id) REFERENCES plan_members(plan_id, member_id) ON DELETE CASCADE
);

INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
SELECT plan_id, member_id, user_id, contact_type, contact_value
FROM plan_members_old;

DROP TABLE plan_members_old;

CREATE INDEX IF NOT EXISTS ix_members_plan              ON plan_members(plan_id, seq);
CREATE INDEX IF NOT EXISTS ix_member_accounts_user      ON plan_member_accounts(user_id, plan_id);
CREATE INDEX IF NOT EXISTS ix_member_accounts_plan_user ON plan_member_accounts(plan_id, user_id);

-- ── 3. 票据：统一附件模型 ─────────────────────────────────────────────────
ALTER TABLE receipts RENAME TO receipts_old;

CREATE TABLE receipts (
  id           TEXT PRIMARY KEY,
  plan_id      TEXT NOT NULL REFERENCES plans(id),
  expense_id   TEXT,
  storage_path TEXT NOT NULL,
  file_name    TEXT NOT NULL,
  mime         TEXT,
  size_bytes   INTEGER,
  sha256       TEXT,
  created_at   TEXT NOT NULL,
  deleted_at   TEXT
);

INSERT INTO receipts (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at, deleted_at)
SELECT id, plan_id, expense_id, storage_path, id, mime, size_bytes, NULL, created_at, NULL
FROM receipts_old;

DROP TABLE receipts_old;

CREATE INDEX IF NOT EXISTS ix_receipts_plan    ON receipts(plan_id);
CREATE INDEX IF NOT EXISTS ix_receipts_exp     ON receipts(expense_id);
CREATE INDEX IF NOT EXISTS ix_receipts_deleted ON receipts(plan_id, deleted_at);
