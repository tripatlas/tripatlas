-- ============================================================================
-- 001_init.pg.sql — PostgreSQL 完整初始化基线
--
-- 在 PostgreSQL 上覆盖 001_init.sql：包含相同的完整表结构，并追加
-- pg_trgm 扩展与模糊搜索索引（原 002_plan_search_trgm.pg.sql）。
-- ============================================================================

CREATE TABLE users (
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
, deletion_requested_at TEXT, deletion_scheduled_at TEXT);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, -- sha256(token)，明文不落库
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE plans (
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
  revision           BIGINT NOT NULL DEFAULT 0,
  deleted_at         TEXT, -- 软删除（回收站 30 天）
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  accommodation_standard TEXT,
  origin_coords_json TEXT
);

CREATE TABLE expenses (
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
  revision             BIGINT NOT NULL DEFAULT 0,
  field_versions_json  TEXT NOT NULL DEFAULT '{}',
  deleted_at           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE share_links (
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

CREATE TABLE share_access_log (
  id            TEXT PRIMARY KEY,
  share_link_id TEXT NOT NULL REFERENCES share_links(id),
  visited_at    TEXT NOT NULL,
  ip_prefix     TEXT, -- 截断 IP（保留 3 段）
  user_agent    TEXT
);

CREATE TABLE invitations (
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

CREATE TABLE audit_log (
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

CREATE TABLE plan_flags (
  id         TEXT PRIMARY KEY,
  plan_id    TEXT NOT NULL REFERENCES plans(id),
  flag       TEXT NOT NULL,
  reason     TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE password_resets (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- Web 登录态一次性移交给 Android 客户端的短时凭据：仅保存 code 的 sha256，不保存明文。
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

CREATE TABLE drafts (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  version_no         INTEGER NOT NULL,
  payload            TEXT NOT NULL, -- 行程 JSON（作者态单一真源；读取时编译为只读视图）
  issues             TEXT, -- JSON 数组：待处理提示
  source_channel     TEXT NOT NULL, -- ai_mcp | platform_ai | manual
  status             TEXT NOT NULL, -- pending | adopted | rejected；过期由 expires_at 推导
  reply              TEXT, -- 打回时给 AI 的回话
  ai_reply           TEXT, -- AI 提交草稿时附带的修改说明（评审页展示）
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL, -- created_at + 30 天
  adopted_version_id TEXT,
  base_version_id    TEXT
);

CREATE TABLE user_ai_configs (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 0,
  protocol           TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  model              TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  key_hint           TEXT NOT NULL,
  last_tested_at     TEXT,
  last_test_ok       INTEGER,
  last_test_code     TEXT,
  reasoning_effort   TEXT NOT NULL DEFAULT 'provider_default',
  max_tokens_mode    TEXT NOT NULL DEFAULT 'auto',
  max_tokens         INTEGER,
  timeout_mode       TEXT NOT NULL DEFAULT 'auto',
  timeout_seconds    INTEGER,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX ux_user_ai_configs_enabled ON user_ai_configs (user_id) WHERE enabled = 1;
CREATE INDEX ix_user_ai_configs_user ON user_ai_configs (user_id, created_at, id);

CREATE TABLE platform_ai_config (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 0,
  protocol           TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  model              TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  key_hint           TEXT NOT NULL,
  last_tested_at     TEXT,
  last_test_ok       INTEGER,
  last_test_code     TEXT,
  reasoning_effort   TEXT NOT NULL DEFAULT 'provider_default',
  max_tokens_mode    TEXT NOT NULL DEFAULT 'auto',
  max_tokens         INTEGER,
  timeout_mode       TEXT NOT NULL DEFAULT 'auto',
  timeout_seconds    INTEGER,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  updated_by         TEXT
);

CREATE UNIQUE INDEX ux_platform_ai_config_enabled ON platform_ai_config (enabled) WHERE enabled = 1;
CREATE INDEX ix_platform_ai_config_created ON platform_ai_config (created_at, id);

CREATE TABLE platform_ai_settings (
  id              TEXT PRIMARY KEY,
  daily_limit     INTEGER NOT NULL DEFAULT 10,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  updated_at      TEXT,
  updated_by      TEXT
);

CREATE TABLE ai_generation_jobs (
  id                  TEXT PRIMARY KEY,
  plan_id             TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id),
  source              TEXT NOT NULL,
  config_id           TEXT,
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
  usage_json          TEXT, -- token 用量（prompt / completion / reasoning / total）
  attempts_json       TEXT, -- 每次尝试的耗时、结果与用量
  UNIQUE (user_id, client_mutation_id)
);

CREATE TABLE platform_mcp_config (
  id                    TEXT PRIMARY KEY,
  enabled               INTEGER NOT NULL DEFAULT 0,
  public_base_url       TEXT,
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
  allow_direct_write    INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT,
  updated_by            TEXT
);

CREATE TABLE user_mcp_tokens (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash       TEXT NOT NULL UNIQUE,
  token_ciphertext TEXT NOT NULL,
  token_hint       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT,
  revoked_at       TEXT
);

CREATE TABLE server_instance_meta (
  id          INTEGER PRIMARY KEY,
  instance_id TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  checksum    TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE itinerary_versions (
  id                     TEXT PRIMARY KEY,
  plan_id                TEXT NOT NULL REFERENCES plans(id),
  kind                   TEXT NOT NULL DEFAULT 'version' CHECK (kind IN ('version', 'snapshot')),
  version_no             INTEGER, -- 编号版本必填；未封存快照为 NULL（不占版本号）
  display_order          INTEGER NOT NULL DEFAULT 0,
  data_json              TEXT NOT NULL, -- 行程 JSON（作者态单一真源；读取时编译为只读视图）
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
  created_at             TEXT NOT NULL,
  CHECK (
    (kind = 'version' AND version_no IS NOT NULL) OR
    (kind = 'snapshot' AND version_no IS NULL)
  )
);

CREATE UNIQUE INDEX ux_itin_plan_version_no ON itinerary_versions(plan_id, version_no)
  WHERE version_no IS NOT NULL;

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

CREATE TABLE plan_member_accounts (
  plan_id       TEXT NOT NULL,
  member_id     TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id),
  contact_type  TEXT NOT NULL DEFAULT 'none',
  contact_value TEXT,
  PRIMARY KEY (plan_id, member_id),
  FOREIGN KEY (plan_id, member_id) REFERENCES plan_members(plan_id, member_id) ON DELETE CASCADE
);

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

CREATE TABLE plan_libraries (
  id                  TEXT PRIMARY KEY,
  account_user_id     TEXT NOT NULL UNIQUE REFERENCES users(id),
  epoch               INTEGER NOT NULL DEFAULT 1,
  library_seq         INTEGER NOT NULL DEFAULT 0,
  purge_watermark     INTEGER NOT NULL DEFAULT 0,
  protocol_version    INTEGER NOT NULL DEFAULT 1,
  merge_rules_version INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE plan_library_bindings (
  plan_id             TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  library_id          TEXT NOT NULL REFERENCES plan_libraries(id),
  owner_user_id       TEXT NOT NULL REFERENCES users(id),
  binding_session_id  TEXT,
  bound_by_device_id  TEXT,
  baseline_seq        INTEGER NOT NULL DEFAULT 0,
  bound_at            TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE plan_sync_eligibility (
  plan_id        TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL,
  eligible       INTEGER NOT NULL,
  reasons_json   TEXT NOT NULL,
  evaluated_at   TEXT NOT NULL
);

CREATE TABLE device_credentials (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  label            TEXT NOT NULL,
  token_hash       TEXT NOT NULL UNIQUE,
  token_hint       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT,
  revoked_at       TEXT,
  revoked_reason   TEXT,
  rotated_from_id  TEXT
);

CREATE TABLE sync_ops (
  library_id       TEXT NOT NULL REFERENCES plan_libraries(id),
  library_seq      INTEGER NOT NULL,
  op_id            TEXT NOT NULL UNIQUE,
  plan_id          TEXT NOT NULL,
  replica_id       TEXT NOT NULL,
  replica_seq      INTEGER NOT NULL,
  lamport          INTEGER NOT NULL,
  actor_member_id  TEXT NOT NULL,
  actor_user_id    TEXT NOT NULL,
  device_id        TEXT,
  op_type          TEXT NOT NULL,
  payload_hash     TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (library_id, library_seq),
  UNIQUE (library_id, replica_id, replica_seq)
);

CREATE TABLE sync_op_receipts (
  library_id   TEXT NOT NULL REFERENCES plan_libraries(id),
  op_id        TEXT NOT NULL,
  plan_id      TEXT NOT NULL,
  status       TEXT NOT NULL,
  code         TEXT,
  library_seq  INTEGER,
  receipt_json TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (library_id, op_id)
);

CREATE TABLE sync_command_receipts (
  library_id       TEXT NOT NULL REFERENCES plan_libraries(id),
  idempotency_key  TEXT NOT NULL,
  plan_id          TEXT NOT NULL,
  op_type          TEXT NOT NULL,
  status           TEXT NOT NULL,
  code             TEXT,
  op_id            TEXT,
  library_seq      INTEGER,
  response_json    TEXT,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (library_id, idempotency_key)
);

CREATE TABLE sync_library_states (
  library_id   TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  epoch        INTEGER NOT NULL,
  library_seq  INTEGER NOT NULL,
  state_json   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE sync_snapshots (
  id              TEXT PRIMARY KEY,
  library_id      TEXT NOT NULL REFERENCES plan_libraries(id),
  epoch           INTEGER NOT NULL,
  library_seq     INTEGER NOT NULL,
  purge_watermark INTEGER NOT NULL DEFAULT 0,
  snapshot_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE sync_conflicts (
  library_id        TEXT NOT NULL REFERENCES plan_libraries(id),
  plan_id           TEXT NOT NULL,
  register          TEXT NOT NULL,
  conflict_id       TEXT NOT NULL,
  candidates_json   TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution_op_id  TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  resolved_at       TEXT,
  PRIMARY KEY (library_id, plan_id, register)
);

CREATE TABLE sync_quota_usage (
  library_id        TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  storage_bytes     INTEGER NOT NULL DEFAULT 0,
  op_count          INTEGER NOT NULL DEFAULT 0,
  snapshot_bytes    INTEGER NOT NULL DEFAULT 0,
  blob_count        INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL
);

CREATE TABLE sync_quota_limits (
  library_id         TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  max_storage_bytes  INTEGER NOT NULL,
  max_ops            INTEGER NOT NULL,
  max_snapshot_bytes INTEGER NOT NULL,
  max_blobs          INTEGER NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE plan_purge_tombstones (
  plan_id            TEXT PRIMARY KEY,
  library_id         TEXT NOT NULL REFERENCES plan_libraries(id),
  purged_at          TEXT NOT NULL,
  purged_by_user_id  TEXT NOT NULL,
  library_epoch      INTEGER NOT NULL,
  purge_seq          INTEGER NOT NULL,
  reason             TEXT,
  metadata_json      TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE sync_blobs (
  sha256              TEXT PRIMARY KEY,
  byte_size           INTEGER NOT NULL,
  mime_type           TEXT NOT NULL,
  storage_path        TEXT NOT NULL,
  created_by_user_id  TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE TABLE sync_blob_refs (
  ref_id         TEXT PRIMARY KEY,
  sha256         TEXT NOT NULL REFERENCES sync_blobs(sha256),
  library_id     TEXT NOT NULL REFERENCES plan_libraries(id),
  plan_id        TEXT NOT NULL,
  attachment_id  TEXT NOT NULL,
  expense_id     TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE sync_binding_sessions (
  id                  TEXT PRIMARY KEY,
  library_id          TEXT NOT NULL REFERENCES plan_libraries(id),
  user_id             TEXT NOT NULL REFERENCES users(id),
  device_id           TEXT NOT NULL,
  manifest_hash       TEXT NOT NULL,
  epoch               INTEGER NOT NULL,
  library_seq         INTEGER NOT NULL,
  preview_token_hash  TEXT NOT NULL,
  preview_hash        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('begun', 'previewed', 'confirmed', 'cancelled', 'expired')),
  merge_stats_json    TEXT,
  baseline_ops_json   TEXT,
  created_at          TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  confirmed_at        TEXT,
  cancelled_at        TEXT
);

CREATE TABLE sync_binding_staged_blobs (
  binding_session_id TEXT NOT NULL REFERENCES sync_binding_sessions(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (binding_session_id, sha256)
);

CREATE TABLE online_write_receipts (
  idempotency_key TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  plan_id         TEXT NOT NULL,
  operation       TEXT NOT NULL,
  result_id       TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE admin_break_glass_grants (
  id                 TEXT PRIMARY KEY,
  admin_user_id      TEXT NOT NULL REFERENCES users(id),
  plan_id            TEXT NOT NULL REFERENCES plans(id),
  reason             TEXT NOT NULL,
  granted_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  revoked_at         TEXT,
  revoked_by_user_id TEXT
);

CREATE TABLE geocode_cache (
  key          TEXT PRIMARY KEY,
  provider     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX ix_users_status_created ON users(status, created_at DESC);

CREATE INDEX ix_users_last_login     ON users(last_login_at DESC);

CREATE INDEX ix_users_deleted_created ON users(deleted_at, created_at DESC);

CREATE INDEX ix_users_platform_role  ON users(platform_role);

CREATE INDEX ix_users_role_created   ON users(platform_role, created_at DESC, id ASC);

CREATE INDEX ix_sessions_user    ON sessions(user_id);

CREATE INDEX ix_sessions_expires ON sessions(expires_at);

CREATE INDEX ix_plans_owner          ON plans(owner_user_id, created_at DESC);

CREATE INDEX ix_plans_active         ON plans(deleted_at);

CREATE INDEX ix_plans_owner_created  ON plans(owner_user_id, created_at DESC, id ASC);

CREATE INDEX ix_plans_status_created ON plans(status, created_at DESC, id ASC);

CREATE INDEX ix_plans_updated        ON plans(updated_at DESC, id ASC);

CREATE INDEX ix_plans_name           ON plans(name ASC, id ASC);

CREATE INDEX ix_plans_deleted_created ON plans(deleted_at, created_at DESC, id ASC);

CREATE INDEX ix_exp_plan_date  ON expenses(plan_id, occurred_on);

CREATE INDEX ix_exp_plan_payer ON expenses(plan_id, payer_id);

CREATE INDEX ix_exp_phase      ON expenses(plan_id, phase_id);

CREATE INDEX ix_exp_deleted    ON expenses(plan_id, deleted_at);

CREATE INDEX ix_share_plan ON share_links(plan_id, revoked);

CREATE INDEX ix_share_hash ON share_links(token_hash);

CREATE INDEX ix_sharelog_time ON share_access_log(visited_at);

CREATE INDEX ix_sharelog_link ON share_access_log(share_link_id);

CREATE INDEX ix_invitations_plan ON invitations(plan_id);

CREATE INDEX ix_audit_created        ON audit_log(created_at DESC, id DESC);

CREATE INDEX ix_audit_actor_created  ON audit_log(actor_user_id, created_at DESC, id DESC);

CREATE INDEX ix_audit_target_created ON audit_log(target_type, target_id, created_at DESC, id DESC);

CREATE INDEX ix_audit_action_created ON audit_log(action, created_at DESC, id DESC);

CREATE INDEX ix_audit_actor          ON audit_log(actor_user_id, created_at);

CREATE INDEX ix_audit_action         ON audit_log(action, created_at);

CREATE INDEX ix_plan_flags_plan ON plan_flags(plan_id, created_at DESC);

CREATE INDEX ix_password_resets_user ON password_resets(user_id);

CREATE INDEX idx_auth_handoff_codes_user ON auth_handoff_codes (user_id);

CREATE INDEX idx_auth_handoff_codes_expires ON auth_handoff_codes (expires_at);

CREATE INDEX ix_drafts_plan_status ON drafts(plan_id, status);

CREATE INDEX ix_drafts_expires     ON drafts(expires_at);

CREATE INDEX ix_ai_jobs_status_created ON ai_generation_jobs(status, created_at, id);

CREATE INDEX ix_ai_jobs_user_created   ON ai_generation_jobs(user_id, created_at);

CREATE INDEX ix_ai_jobs_plan_created   ON ai_generation_jobs(plan_id, created_at);
CREATE INDEX ix_ai_generation_jobs_config ON ai_generation_jobs(config_id, status);

CREATE INDEX ix_user_mcp_tokens_user ON user_mcp_tokens(user_id, revoked_at);

CREATE INDEX ix_user_mcp_tokens_last_used ON user_mcp_tokens(last_used_at DESC);

CREATE INDEX ix_itin_plan    ON itinerary_versions(plan_id, version_no DESC);

CREATE INDEX ix_itin_display ON itinerary_versions(plan_id, display_order);

CREATE INDEX ix_itin_derived ON itinerary_versions(plan_id, derived_from_version_id);

CREATE INDEX ix_itin_deleted ON itinerary_versions(plan_id, deleted_at);

CREATE INDEX ix_members_plan              ON plan_members(plan_id, seq);

CREATE INDEX ix_member_accounts_user      ON plan_member_accounts(user_id, plan_id);

CREATE INDEX ix_member_accounts_plan_user ON plan_member_accounts(plan_id, user_id);

CREATE INDEX ix_receipts_plan    ON receipts(plan_id);

CREATE INDEX ix_receipts_exp     ON receipts(expense_id);

CREATE INDEX ix_receipts_deleted ON receipts(plan_id, deleted_at);

CREATE INDEX ix_drafts_base_version ON drafts (base_version_id);

CREATE INDEX ix_plan_library_bindings_library ON plan_library_bindings(library_id);

CREATE INDEX ix_plan_library_bindings_owner ON plan_library_bindings(owner_user_id);

CREATE INDEX ix_device_credentials_user ON device_credentials(user_id, revoked_at);

CREATE INDEX ix_sync_ops_plan ON sync_ops(plan_id, library_seq);

CREATE INDEX ix_sync_snapshots_library ON sync_snapshots(library_id, epoch, library_seq);

CREATE INDEX ix_sync_conflicts_open ON sync_conflicts(library_id, status);

CREATE INDEX ix_sync_blob_refs_sha ON sync_blob_refs(sha256);

CREATE INDEX ix_sync_blob_refs_library ON sync_blob_refs(library_id, plan_id);

CREATE INDEX ix_sync_binding_sessions_library ON sync_binding_sessions(library_id, status);

CREATE INDEX ix_sync_binding_staged_blobs_sha ON sync_binding_staged_blobs (sha256);

CREATE INDEX ix_online_write_receipts_owner ON online_write_receipts(owner_id);

CREATE INDEX ix_online_write_receipts_plan ON online_write_receipts(plan_id);

CREATE INDEX ix_abg_admin_plan_expires ON admin_break_glass_grants(admin_user_id, plan_id, expires_at);

CREATE INDEX ix_abg_plan                 ON admin_break_glass_grants(plan_id);

CREATE INDEX ix_geocode_cache_expires_at ON geocode_cache(expires_at);

-- ============================================================================
-- 平台访问、私有草稿、存档元数据、账单冲突列与同步 Blob 上传登记
-- （原 003/004/005 增量迁移已合入本完整基线）
-- ============================================================================

ALTER TABLE platform_ai_settings ADD COLUMN geocode_during_generation INTEGER NOT NULL DEFAULT 0;

-- ============================================================================
-- 注册策略、邮箱验证、邀请注册链接与邮件服务配置（含平台设置单例与令牌哈希约束）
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
-- 私有草稿：账号归属、LWW 同步字段与撤回墓碑（重建 drafts 表并回填历史行）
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
-- 行程存档元数据（命名存档 / 自动存档）
--
-- 方言中立：与 001_init.sql 相同，在 SQLite 与 PostgreSQL 上原样执行。
-- - 存档复用 itinerary_versions 行：kind = 'snapshot'、version_no = NULL，
--   以 archive_kind 非空与当前内容/普通快照区分；不进版本列表与快照回收。
-- - archive_kind：named（命名存档，长期保留）| auto（自动存档，按条数与时间折叠）。
-- - archive_name：展示名（自动存档折叠名缺省取自触发原因）。
-- - archive_trigger：自动存档触发原因（draft_apply / archive_restore / …）；命名存档为空。
-- - 草稿原有 expires_at / reply 列由 001_init.sql 建立；updated_at、writer_id、sync_seq、revoked_reason 已在上方重建 drafts 表时写入。
-- ============================================================================

ALTER TABLE itinerary_versions ADD COLUMN archive_kind TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_name TEXT;
ALTER TABLE itinerary_versions ADD COLUMN archive_trigger TEXT;

CREATE INDEX ix_itin_archive ON itinerary_versions(plan_id, archive_kind, created_at);

ALTER TABLE expenses ADD COLUMN sync_conflict INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sync_blob_uploads (
  library_id TEXT NOT NULL REFERENCES plan_libraries(id),
  sha256 TEXT NOT NULL REFERENCES sync_blobs(sha256),
  byte_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  uploaded_by_user_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (library_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_sync_blob_uploads_sha256 ON sync_blob_uploads (sha256);

INSERT INTO sync_blob_uploads (library_id, sha256, byte_size, mime_type, uploaded_by_user_id, created_at)
SELECT r.library_id, b.sha256, b.byte_size, b.mime_type, b.created_by_user_id, MIN(r.created_at)
  FROM sync_blob_refs r
  JOIN sync_blobs b ON b.sha256 = r.sha256
 GROUP BY r.library_id, b.sha256, b.byte_size, b.mime_type, b.created_by_user_id;


-- PostgreSQL 专属：trigram 模糊搜索索引
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS ix_plans_search_trgm ON plans USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS ix_users_search_trgm ON users USING gin (search_text gin_trgm_ops);
