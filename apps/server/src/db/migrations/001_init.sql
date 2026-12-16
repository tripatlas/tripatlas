-- ============================================================================
-- 001_init.sql —— 完整初始化 schema
--
-- 方言中立：本文件在 SQLite 与 Postgres 上原样执行。
-- - 不使用 AUTOINCREMENT / SERIAL / BIGSERIAL / ILIKE / RETURNING /
--   DO $$ / ENUM / 数组类型 / JSONB
-- - 主键一律为应用层生成的 UUID 文本
-- - 布尔一律用 INTEGER 0/1；时间一律用 ISO 8601 UTC 文本；金额一律用整数（分）
--
-- Postgres 专属的 trigram 搜索索引位于 002_plan_search_trgm.pg.sql。
-- ============================================================================

-- ── 平台级主体 ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY, -- 应用层生成的 UUID
  email         TEXT NOT NULL UNIQUE, -- 展示一律脱敏
  phone         TEXT, -- 展示一律脱敏
  password_hash TEXT NOT NULL, -- scrypt；绝不进任何响应与审计
  display_name  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active', -- active | banned
  platform_role TEXT NOT NULL DEFAULT 'user', -- user | super_admin，与计划内角色正交
  banned_until  TEXT, -- 空 = 永久封禁
  ban_reason    TEXT,
  search_text   TEXT, -- 小写拼接：昵称+邮箱+手机号
  created_at    TEXT NOT NULL,
  last_login_at TEXT,
  updated_at    TEXT NOT NULL,
  deleted_at    TEXT -- 软删除
);
CREATE INDEX IF NOT EXISTS ix_users_status_created ON users(status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_users_last_login     ON users(last_login_at DESC);
CREATE INDEX IF NOT EXISTS ix_users_deleted_created ON users(deleted_at, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_users_platform_role  ON users(platform_role);
CREATE INDEX IF NOT EXISTS ix_users_role_created   ON users(platform_role, created_at DESC, id ASC);

-- ── 登录态 ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, -- sha256(token)，明文不落库
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sessions_user    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions(expires_at);

-- ── 旅行计划 ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS plans (
  id                 TEXT PRIMARY KEY,
  owner_user_id      TEXT NOT NULL REFERENCES users(id),
  name               TEXT NOT NULL,
  subtitle           TEXT,
  origin             TEXT,
  destinations_json  TEXT NOT NULL DEFAULT '[]',
  headcount          INTEGER,
  headcount_pending  INTEGER NOT NULL DEFAULT 0,
  start_date         TEXT, -- YYYY-MM-DD
  end_date           TEXT,
  days               INTEGER,
  budget_low_cents   INTEGER,
  budget_high_cents  INTEGER,
  currency           TEXT NOT NULL DEFAULT 'CNY',
  roles_json         TEXT NOT NULL DEFAULT '[]',
  preferences_json   TEXT NOT NULL DEFAULT '{}',
  must_visit_json    TEXT NOT NULL DEFAULT '[]',
  avoid_json         TEXT NOT NULL DEFAULT '[]',
  special_needs      TEXT,
  notes              TEXT,
  active_version_id  TEXT,
  status             TEXT NOT NULL DEFAULT 'active', -- active | archived
  search_text        TEXT, -- 小写拼接：计划名+目的地+备注
  -- 可公开花名册：成员模块维护，分享模块只读这一列，避免查询 plan_members 表。
  public_roster_json TEXT NOT NULL DEFAULT '[]',
  revision           INTEGER NOT NULL DEFAULT 0,
  deleted_at         TEXT, -- 软删除（回收站 30 天）
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_plans_owner          ON plans(owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_plans_active         ON plans(deleted_at);
CREATE INDEX IF NOT EXISTS ix_plans_owner_created  ON plans(owner_user_id, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ix_plans_status_created ON plans(status, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ix_plans_updated        ON plans(updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ix_plans_name           ON plans(name ASC, id ASC);
CREATE INDEX IF NOT EXISTS ix_plans_deleted_created ON plans(deleted_at, created_at DESC, id ASC);

-- ── 计划成员（计划级角色，与平台级角色分表正交）────────────────────────────
CREATE TABLE IF NOT EXISTS plan_members (
  plan_id       TEXT NOT NULL REFERENCES plans(id),
  member_id     TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id), -- 匿名成员可为空
  role          TEXT NOT NULL, -- owner | admin | participant
  display_name  TEXT NOT NULL,
  avatar_url    TEXT,
  contact_type  TEXT NOT NULL DEFAULT 'none', -- phone | email | none
  contact_value TEXT,
  joined_at     TEXT NOT NULL, -- 「加入后不追溯」依据
  seq           INTEGER NOT NULL, -- 成员固定顺序（余数分配唯一来源）
  status        TEXT NOT NULL DEFAULT 'active', -- active | left
  PRIMARY KEY (plan_id, member_id)
);
CREATE INDEX IF NOT EXISTS ix_members_user    ON plan_members(user_id, status);
CREATE INDEX IF NOT EXISTS ix_members_plan    ON plan_members(plan_id, seq);
CREATE INDEX IF NOT EXISTS ix_members_planusr ON plan_members(plan_id, user_id);

-- ── 行程版本 ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS itinerary_versions (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL REFERENCES plans(id),
  version_no         INTEGER NOT NULL,
  data_json          TEXT NOT NULL, -- TripData
  phases_json        TEXT NOT NULL DEFAULT '[]', -- Phase[]
  fingerprint        TEXT NOT NULL,
  contract_version   TEXT NOT NULL,
  renderer_version   TEXT NOT NULL,
  source             TEXT NOT NULL, -- import | manual | ai | restore
  import_level       TEXT, -- L0 | L1 | L2
  import_report_json TEXT,
  is_active          INTEGER NOT NULL DEFAULT 0,
  created_by         TEXT,
  note               TEXT, -- 版本备注
  created_at         TEXT NOT NULL,
  UNIQUE (plan_id, version_no)
);
CREATE INDEX IF NOT EXISTS ix_itin_plan    ON itinerary_versions(plan_id, version_no DESC);
CREATE INDEX IF NOT EXISTS ix_itin_active ON itinerary_versions(plan_id, is_active);

-- ── 账单（记账域；金额一律整数「分」）─────────────────────────────────────
CREATE TABLE IF NOT EXISTS expenses (
  id                   TEXT PRIMARY KEY,
  plan_id              TEXT NOT NULL REFERENCES plans(id),
  occurred_on          TEXT NOT NULL, -- YYYY-MM-DD
  phase_id             TEXT, -- NULL = 行程外
  phase_auto           INTEGER NOT NULL DEFAULT 1,
  category             TEXT NOT NULL,
  payment_method       TEXT NOT NULL,
  payer_id             TEXT NOT NULL,
  amount               INTEGER NOT NULL, -- 可负（退款）
  amount_cny           INTEGER NOT NULL,
  currency             TEXT NOT NULL DEFAULT 'CNY',
  fx_rate              REAL,
  unit_basis           TEXT NOT NULL,
  unit_price           INTEGER,
  quantity             REAL,
  split_mode           TEXT NOT NULL,
  participants_json    TEXT NOT NULL DEFAULT '[]',
  shares_json          TEXT NOT NULL DEFAULT '{}',
  note                 TEXT,
  receipts_json        TEXT,
  related_expense_id   TEXT,
  budget_item_id       TEXT, -- 关联行程预算项（BudgetItem.id）
  node_key             TEXT, -- 关联行程节点 key
  revision             INTEGER NOT NULL DEFAULT 0,
  field_versions_json  TEXT NOT NULL DEFAULT '{}',
  deleted_at           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_exp_plan_date  ON expenses(plan_id, occurred_on);
CREATE INDEX IF NOT EXISTS ix_exp_plan_payer ON expenses(plan_id, payer_id);
CREATE INDEX IF NOT EXISTS ix_exp_phase      ON expenses(plan_id, phase_id);
CREATE INDEX IF NOT EXISTS ix_exp_deleted    ON expenses(plan_id, deleted_at);

-- ── 票据 ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS receipts (
  id           TEXT PRIMARY KEY,
  plan_id      TEXT NOT NULL REFERENCES plans(id),
  expense_id   TEXT,
  storage_path TEXT NOT NULL, -- data/uploads/...
  mime         TEXT,
  size_bytes   INTEGER,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_receipts_plan ON receipts(plan_id);
CREATE INDEX IF NOT EXISTS ix_receipts_exp  ON receipts(expense_id);

-- ── 分享链接（明文 token 不落库；密文仅用于创建者再次复制）────────────────
CREATE TABLE IF NOT EXISTS share_links (
  id                TEXT PRIMARY KEY,
  plan_id           TEXT NOT NULL REFERENCES plans(id),
  token_hash        TEXT NOT NULL UNIQUE, -- sha256(token)
  token_ciphertext  TEXT, -- 应用密钥加密的 token，可空
  created_by        TEXT NOT NULL,
  include_budget    INTEGER NOT NULL DEFAULT 1,
  show_members      INTEGER NOT NULL DEFAULT 0,
  include_notes     INTEGER NOT NULL DEFAULT 1,
  mode              TEXT NOT NULL DEFAULT 'latest', -- latest | frozen
  frozen_version_id TEXT,
  show_map          INTEGER NOT NULL DEFAULT 1,
  expires_at        TEXT, -- NULL = 永久
  password_hash     TEXT, -- scrypt
  max_views         INTEGER,
  view_count        INTEGER NOT NULL DEFAULT 0,
  failed_attempts   INTEGER NOT NULL DEFAULT 0,
  locked_until      TEXT,
  last_viewed_at    TEXT,
  revoked           INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  revoked_at        TEXT
);
CREATE INDEX IF NOT EXISTS ix_share_plan ON share_links(plan_id, revoked);
CREATE INDEX IF NOT EXISTS ix_share_hash ON share_links(token_hash);

-- ── 分享访问日志 ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS share_access_log (
  id            TEXT PRIMARY KEY,
  share_link_id TEXT NOT NULL REFERENCES share_links(id),
  visited_at    TEXT NOT NULL,
  ip_prefix     TEXT, -- 截断 IP（保留 3 段）
  user_agent    TEXT
);
CREATE INDEX IF NOT EXISTS ix_sharelog_time ON share_access_log(visited_at);
CREATE INDEX IF NOT EXISTS ix_sharelog_link ON share_access_log(share_link_id);

-- ── 邀请 ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS invitations (
  id         TEXT PRIMARY KEY,
  plan_id    TEXT NOT NULL REFERENCES plans(id),
  role       TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL, -- 24h
  max_uses   INTEGER NOT NULL DEFAULT 10,
  use_count  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_invitations_plan ON invitations(plan_id);

-- ── 同步幂等表 ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sync_mutations (
  client_mutation_id TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  plan_id            TEXT,
  result_id          TEXT, -- 首次应用产生的业务对象 id，重复推送时原样返回
  applied_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sync_user ON sync_mutations(user_id);

-- ── 审计日志（只增不改、不可删除）─────────────────────────────────────────
-- 本表没有 UPDATE / DELETE 的合法写入口，唯一写入口是 src/lib/audit.ts。
CREATE TABLE IF NOT EXISTS audit_log (
  id              TEXT PRIMARY KEY,
  actor_user_id   TEXT NOT NULL,
  actor_role      TEXT NOT NULL, -- 操作发生时的角色快照
  action          TEXT NOT NULL,
  target_type     TEXT NOT NULL,
  target_id       TEXT,
  target_user_id  TEXT,
  target_plan_id  TEXT,
  result          TEXT NOT NULL, -- success | denied | failed
  before_snapshot TEXT,
  after_snapshot  TEXT,
  payload_summary TEXT,
  reason          TEXT,
  ip              TEXT NOT NULL,
  ip_prefix       TEXT,
  user_agent      TEXT,
  request_id      TEXT,
  is_read         INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_created        ON audit_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_audit_actor_created  ON audit_log(actor_user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_audit_target_created ON audit_log(target_type, target_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_audit_action_created ON audit_log(action, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_audit_actor          ON audit_log(actor_user_id, created_at);
CREATE INDEX IF NOT EXISTS ix_audit_action         ON audit_log(action, created_at);

-- ── 平台治理标记 ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS plan_flags (
  id         TEXT PRIMARY KEY,
  plan_id    TEXT NOT NULL REFERENCES plans(id),
  flag       TEXT NOT NULL,
  reason     TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_plan_flags_plan ON plan_flags(plan_id, created_at DESC);

-- ── 管理员生成的密码重置链接（30 分钟有效，单次使用）──────────────────────
CREATE TABLE IF NOT EXISTS password_resets (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_password_resets_user ON password_resets(user_id);

-- ── 行程草稿（AI / 收件箱 / 外部通道的待确认内容）─────────────────────────
-- 草稿不写入 itinerary_versions，只有采纳后才生成正式行程版本。
CREATE TABLE IF NOT EXISTS drafts (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  base_version_no    INTEGER NOT NULL,
  payload            TEXT NOT NULL, -- TripData JSON
  issues             TEXT, -- JSON 数组：待处理提示
  source_channel     TEXT NOT NULL, -- inbox_html | inbox_json | inbox_text | ai_mcp | manual | platform_ai
  status             TEXT NOT NULL, -- pending | adopted | rejected；过期由 expires_at 推导
  reply              TEXT,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL, -- created_at + 30 天
  adopted_version_id TEXT
);
CREATE INDEX IF NOT EXISTS ix_drafts_plan_status ON drafts(plan_id, status);
CREATE INDEX IF NOT EXISTS ix_drafts_expires     ON drafts(expires_at);

-- ── AI 配置与生成任务 ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_ai_configs (
  user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  protocol           TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  model              TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  key_hint           TEXT NOT NULL,
  last_tested_at     TEXT,
  last_test_ok       INTEGER,
  last_test_code     TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_ai_config (
  id                 TEXT PRIMARY KEY,
  enabled            INTEGER NOT NULL DEFAULT 0,
  protocol           TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  model              TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  key_hint           TEXT NOT NULL,
  daily_limit        INTEGER NOT NULL DEFAULT 10,
  max_concurrency    INTEGER NOT NULL DEFAULT 1,
  last_tested_at     TEXT,
  last_test_ok       INTEGER,
  last_test_code     TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  updated_by         TEXT
);

CREATE TABLE IF NOT EXISTS ai_generation_jobs (
  id                  TEXT PRIMARY KEY,
  plan_id             TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id),
  source              TEXT NOT NULL,
  protocol            TEXT NOT NULL,
  base_url            TEXT NOT NULL,
  model               TEXT NOT NULL,
  request_json        TEXT NOT NULL,
  status              TEXT NOT NULL,
  draft_id            TEXT,
  error_code          TEXT,
  error_message       TEXT,
  client_mutation_id  TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  started_at          TEXT,
  finished_at         TEXT,
  UNIQUE (user_id, client_mutation_id)
);
CREATE INDEX IF NOT EXISTS ix_ai_jobs_status_created ON ai_generation_jobs(status, created_at, id);
CREATE INDEX IF NOT EXISTS ix_ai_jobs_user_created   ON ai_generation_jobs(user_id, created_at);
CREATE INDEX IF NOT EXISTS ix_ai_jobs_plan_created   ON ai_generation_jobs(plan_id, created_at);
