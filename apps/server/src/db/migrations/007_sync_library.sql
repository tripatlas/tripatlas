-- ── 账号计划库、设备凭证与同步基础设施 ─────────────────────────────────────
-- 方言中立：SQLite 与 PostgreSQL 共用；不存明文令牌，不存计划内容墓碑。

-- 账号计划库：每个账号一个库，库级 epoch、library_seq 计数器与 purge 水位。
CREATE TABLE IF NOT EXISTS plan_libraries (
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

-- 已绑定计划：服务端判定「已绑定」的唯一依据，同时记录回填与绑定会话元数据。
CREATE TABLE IF NOT EXISTS plan_library_bindings (
  plan_id             TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  library_id          TEXT NOT NULL REFERENCES plan_libraries(id),
  owner_user_id       TEXT NOT NULL REFERENCES users(id),
  binding_session_id  TEXT,
  bound_by_device_id  TEXT,
  baseline_seq        INTEGER NOT NULL DEFAULT 0,
  backfill_status     TEXT NOT NULL DEFAULT 'none' CHECK (backfill_status IN ('none', 'pending', 'complete')),
  backfilled_at       TEXT,
  bound_at            TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_plan_library_bindings_library ON plan_library_bindings(library_id);
CREATE INDEX IF NOT EXISTS ix_plan_library_bindings_owner ON plan_library_bindings(owner_user_id);

-- 计划资格判定快照（预览、回填与切换前校验使用）。
CREATE TABLE IF NOT EXISTS plan_sync_eligibility (
  plan_id        TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL,
  eligible       INTEGER NOT NULL,
  reasons_json   TEXT NOT NULL,
  evaluated_at   TEXT NOT NULL
);

-- 设备凭证：独立于 Web 会话；只存哈希与不可逆提示，令牌仅签发时返回一次。
CREATE TABLE IF NOT EXISTS device_credentials (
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
CREATE INDEX IF NOT EXISTS ix_device_credentials_user ON device_credentials(user_id, revoked_at);

-- 操作日志：每库一条 library_seq 序列；op_id 全局唯一；载荷完整保留供重建投影。
CREATE TABLE IF NOT EXISTS sync_ops (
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
CREATE INDEX IF NOT EXISTS ix_sync_ops_plan ON sync_ops(plan_id, library_seq);

-- 同步推送逐操作回执（含拒绝回执）。
CREATE TABLE IF NOT EXISTS sync_op_receipts (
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

-- 命令层幂等回执（按库 + 幂等键唯一）。
CREATE TABLE IF NOT EXISTS sync_command_receipts (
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

-- 合并引擎状态缓存（可由操作日志重建，重建后覆盖写回）。
CREATE TABLE IF NOT EXISTS sync_library_states (
  library_id   TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  epoch        INTEGER NOT NULL,
  library_seq  INTEGER NOT NULL,
  state_json   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 包装层快照：内核 MergeSnapshot 切片 + library_seq / epoch / purge 水位。
CREATE TABLE IF NOT EXISTS sync_snapshots (
  id              TEXT PRIMARY KEY,
  library_id      TEXT NOT NULL REFERENCES plan_libraries(id),
  epoch           INTEGER NOT NULL,
  library_seq     INTEGER NOT NULL,
  purge_watermark INTEGER NOT NULL DEFAULT 0,
  snapshot_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sync_snapshots_library ON sync_snapshots(library_id, epoch, library_seq);

-- 冲突物化投影：每个寄存器一条，保留全部候选完整值与解决结果。
CREATE TABLE IF NOT EXISTS sync_conflicts (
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
CREATE INDEX IF NOT EXISTS ix_sync_conflicts_open ON sync_conflicts(library_id, status);

-- 配额用量与覆盖上限。
CREATE TABLE IF NOT EXISTS sync_quota_usage (
  library_id        TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  storage_bytes     INTEGER NOT NULL DEFAULT 0,
  op_count          INTEGER NOT NULL DEFAULT 0,
  snapshot_bytes    INTEGER NOT NULL DEFAULT 0,
  blob_count        INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_quota_limits (
  library_id         TEXT PRIMARY KEY REFERENCES plan_libraries(id),
  max_storage_bytes  INTEGER NOT NULL,
  max_ops            INTEGER NOT NULL,
  max_snapshot_bytes INTEGER NOT NULL,
  max_blobs          INTEGER NOT NULL,
  updated_at         TEXT NOT NULL
);

-- 彻底删除的无内容墓碑：只保留清除事实与元数据，不保存计划内容。
CREATE TABLE IF NOT EXISTS plan_purge_tombstones (
  plan_id            TEXT PRIMARY KEY,
  library_id         TEXT NOT NULL REFERENCES plan_libraries(id),
  purged_at          TEXT NOT NULL,
  purged_by_user_id  TEXT NOT NULL,
  library_epoch      INTEGER NOT NULL,
  purge_seq          INTEGER NOT NULL,
  reason             TEXT,
  metadata_json      TEXT NOT NULL DEFAULT '{}'
);

-- Blob 元数据与库内引用（内容寻址；下载前按引用与当前权限校验）。
CREATE TABLE IF NOT EXISTS sync_blobs (
  sha256              TEXT PRIMARY KEY,
  byte_size           INTEGER NOT NULL,
  mime_type           TEXT NOT NULL,
  storage_path        TEXT NOT NULL,
  created_by_user_id  TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_blob_refs (
  ref_id         TEXT PRIMARY KEY,
  sha256         TEXT NOT NULL REFERENCES sync_blobs(sha256),
  library_id     TEXT NOT NULL REFERENCES plan_libraries(id),
  plan_id        TEXT NOT NULL,
  attachment_id  TEXT NOT NULL,
  expense_id     TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sync_blob_refs_sha ON sync_blob_refs(sha256);
CREATE INDEX IF NOT EXISTS ix_sync_blob_refs_library ON sync_blob_refs(library_id, plan_id);

-- 绑定会话（begin / preview / confirm / cancel 的持久化）。
CREATE TABLE IF NOT EXISTS sync_binding_sessions (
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
CREATE INDEX IF NOT EXISTS ix_sync_binding_sessions_library ON sync_binding_sessions(library_id, status);

-- 旧 plans 表补齐同步投影所需的住宿标准列（派生自 plan/accommodationStandard）
ALTER TABLE plans ADD COLUMN accommodation_standard TEXT;
