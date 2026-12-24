-- ============================================================================
-- 003_schema_extensions.sql — 平台访问、私有草稿与存档元数据结构扩展
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- 包含平台地理编码开关、注册策略/邮箱验证/邀请链接/邮件配置、
-- 私有草稿 LWW 同步字段与计数器、行程存档元数据。
-- ============================================================================

-- 平台生成：是否先提取地点清单并调用服务端地理编码，再把核实后的坐标交给模型生成完整行程。
ALTER TABLE platform_ai_settings ADD COLUMN geocode_during_generation INTEGER NOT NULL DEFAULT 0;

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

-- ============================================================================
-- 006_archive_metadata.sql — 行程存档元数据（命名存档 / 自动存档）
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- - 存档复用 itinerary_versions 行：kind = 'snapshot'、version_no = NULL，
--   以 archive_kind 非空与当前内容/普通快照区分；不进版本列表与快照回收。
-- - archive_kind：named（命名存档，长期保留）| auto（自动存档，按条数与时间折叠）。
-- - archive_name：展示名（自动存档折叠名缺省取自触发原因）。
-- - archive_trigger：自动存档触发原因（draft_apply / archive_restore / …）；命名存档为空。
-- - 草稿的 updated_at / expires_at / reply 列已由 001 与 005 建立，无需重复添加。
-- ============================================================================

ALTER TABLE itinerary_versions ADD COLUMN archive_kind TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_name TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_trigger TEXT;

CREATE INDEX ix_itin_archive ON itinerary_versions(plan_id, archive_kind, created_at);
