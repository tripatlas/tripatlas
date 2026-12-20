import type { Migration } from './migrations.js';

/** 本地单用户工作空间 SQLite 初始结构。后续结构变更只追加新迁移版本，已发布版本不再修改。 */
export const LOCAL_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'local_workspace',
    statements: [
      `CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT '',
        destinations_json TEXT NOT NULL DEFAULT '[]',
        date_from TEXT,
        date_to TEXT,
        travelers INTEGER NOT NULL DEFAULT 1,
        budget_min INTEGER,
        budget_max INTEGER,
        preferences_json TEXT NOT NULL DEFAULT '{}',
        accommodation_standard TEXT,
        member_roles_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT,
        owner_user_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_plans_updated ON plans (updated_at)`,
      `CREATE TABLE IF NOT EXISTS plan_members (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        user_id TEXT,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        avatar_url TEXT,
        contact_type TEXT NOT NULL DEFAULT 'none',
        contact_value TEXT,
        joined_at TEXT NOT NULL,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY (plan_id, member_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_members_plan ON plan_members (plan_id, seq)`,
      `CREATE TABLE IF NOT EXISTS itinerary_versions (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        phases_json TEXT NOT NULL DEFAULT '[]',
        fingerprint TEXT NOT NULL,
        contract_version TEXT NOT NULL,
        renderer_version TEXT NOT NULL,
        source TEXT NOT NULL,
        import_level TEXT,
        import_report_json TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        note TEXT,
        title TEXT NOT NULL DEFAULT '',
        day_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (plan_id, version_no)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_versions_plan ON itinerary_versions (plan_id, version_no DESC)`,
      `CREATE TABLE IF NOT EXISTS expenses (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        occurred_on TEXT NOT NULL,
        phase_id TEXT,
        phase_auto INTEGER NOT NULL DEFAULT 1,
        category TEXT NOT NULL,
        payment_method TEXT NOT NULL,
        payer_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        amount_cny INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'CNY',
        fx_rate TEXT,
        unit_basis TEXT NOT NULL,
        unit_price INTEGER,
        quantity TEXT,
        split_mode TEXT NOT NULL,
        participants_json TEXT NOT NULL DEFAULT '[]',
        shares_json TEXT NOT NULL DEFAULT '{}',
        note TEXT,
        receipts_json TEXT NOT NULL DEFAULT '[]',
        related_expense_id TEXT,
        budget_item_id TEXT,
        node_key TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_expenses_plan ON expenses (plan_id, occurred_on DESC)`,
      `CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        base_version_no INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        issues_json TEXT,
        source_channel TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        adopted_version_id TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_drafts_plan ON drafts (plan_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ai_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ai_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT NOT NULL,
        draft_id TEXT,
        error_code TEXT,
        error_message TEXT,
        request_json TEXT NOT NULL,
        client_mutation_id TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE (plan_id, client_mutation_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_ai_jobs_plan ON ai_jobs (plan_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        expense_id TEXT,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_local_attachments_plan ON attachments (plan_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_local_attachments_expense ON attachments (plan_id, expense_id, created_at ASC)`,
    ],
  },
  {
    version: 2,
    name: 'unified_sync_model',
    statements: [
      // 单一生效版本指针：plans.active_version_id；旧 itinerary_versions.is_active 仅用于迁移回填。
      `ALTER TABLE plans ADD COLUMN active_version_id TEXT`,
      `UPDATE plans SET active_version_id = (
         SELECT v.id FROM itinerary_versions v
          WHERE v.plan_id = plans.id AND v.is_active = 1
          ORDER BY v.version_no DESC, v.id ASC LIMIT 1
       ) WHERE active_version_id IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_local_plans_active_version ON plans (active_version_id)`,

      // 成员同步档案（显示名、角色、状态、顺序）与账号链接（账号 ID、联系方式）拆分。
      `ALTER TABLE plan_members RENAME TO plan_members_v1`,
      `CREATE TABLE plan_members (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        role TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_url TEXT,
        joined_at TEXT NOT NULL,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY (plan_id, member_id)
      )`,
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
       SELECT plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status
         FROM plan_members_v1`,
      `CREATE TABLE plan_member_accounts (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        user_id TEXT,
        contact_type TEXT NOT NULL DEFAULT 'none',
        contact_value TEXT,
        PRIMARY KEY (plan_id, member_id),
        FOREIGN KEY (plan_id, member_id) REFERENCES plan_members (plan_id, member_id) ON DELETE CASCADE
      )`,
      `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
       SELECT plan_id, member_id, user_id, contact_type, contact_value FROM plan_members_v1`,
      `DROP TABLE plan_members_v1`,
      `CREATE INDEX IF NOT EXISTS idx_local_members_plan ON plan_members (plan_id, seq)`,
      `CREATE INDEX IF NOT EXISTS idx_local_member_accounts_user ON plan_member_accounts (user_id, plan_id)`,

      // 行程版本：解除 (plan_id, version_no) 唯一约束，移除 is_active，补充展示顺序、派生来源与墓碑；
      // import_level 映射：NULL/空白 → L0（历史版本视为完整结构化）；L0~L3 原值保留；
      // 其它异常非空值映射为 NULL，触发 NOT NULL/CHECK 失败并回滚整份迁移。
      `ALTER TABLE itinerary_versions RENAME TO itinerary_versions_v1`,
      `CREATE TABLE itinerary_versions (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        phases_json TEXT NOT NULL DEFAULT '[]',
        fingerprint TEXT NOT NULL,
        contract_version TEXT NOT NULL,
        renderer_version TEXT NOT NULL,
        source TEXT NOT NULL,
        import_level TEXT NOT NULL CHECK (import_level IN ('L0', 'L1', 'L2', 'L3')),
        import_report_json TEXT,
        derived_from_version_id TEXT,
        created_by TEXT,
        note TEXT,
        title TEXT NOT NULL DEFAULT '',
        day_count INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO itinerary_versions (
         id, plan_id, version_no, display_order, data_json, phases_json, fingerprint,
         contract_version, renderer_version, source, import_level, import_report_json,
         derived_from_version_id, created_by, note, title, day_count, deleted_at, created_at
       )
       SELECT id, plan_id, version_no, version_no, data_json, phases_json, fingerprint,
              contract_version, renderer_version, source,
              CASE
                WHEN import_level IS NULL OR TRIM(import_level) = '' THEN 'L0'
                WHEN TRIM(import_level) IN ('L0', 'L1', 'L2', 'L3') THEN TRIM(import_level)
                ELSE NULL
              END,
              import_report_json, NULL, created_by, note, title, day_count, NULL, created_at
         FROM itinerary_versions_v1`,
      `DROP TABLE itinerary_versions_v1`,
      `CREATE INDEX IF NOT EXISTS idx_local_versions_plan ON itinerary_versions (plan_id, version_no DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_local_versions_display ON itinerary_versions (plan_id, display_order)`,
      `CREATE INDEX IF NOT EXISTS idx_local_versions_derived ON itinerary_versions (plan_id, derived_from_version_id)`,
      `CREATE INDEX IF NOT EXISTS idx_local_versions_deleted ON itinerary_versions (plan_id, deleted_at)`,

      // 附件统一模型：文件名、哈希、大小与墓碑。
      `ALTER TABLE attachments RENAME TO attachments_v1`,
      `CREATE TABLE attachments (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        expense_id TEXT,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        sha256 TEXT,
        created_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
       SELECT id, plan_id, expense_id, file_name, mime_type, byte_size, NULL, created_at, NULL
         FROM attachments_v1`,
      `DROP TABLE attachments_v1`,
      `CREATE INDEX IF NOT EXISTS idx_local_attachments_plan ON attachments (plan_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_local_attachments_expense ON attachments (plan_id, expense_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_local_attachments_deleted ON attachments (plan_id, deleted_at)`,
    ],
  },
  {
    version: 3,
    name: 'sync_state',
    statements: [
      // 同步元数据与业务表同库；不进入 meta，不进入备份导出（SYNC_TABLES）。
      `CREATE TABLE IF NOT EXISTS sync_binding (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL DEFAULT 'unbound' CHECK (state IN ('unbound', 'bound')),
        library_id TEXT,
        account_id TEXT,
        instance_id TEXT,
        epoch INTEGER,
        binding_generation INTEGER NOT NULL DEFAULT 0,
        replica_id TEXT,
        bound_at TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sync_replica (
        replica_id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS sync_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        library_id TEXT,
        epoch INTEGER,
        library_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sync_outbox (
        op_id TEXT PRIMARY KEY NOT NULL,
        library_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        replica_id TEXT NOT NULL,
        replica_seq INTEGER NOT NULL,
        lamport INTEGER NOT NULL DEFAULT 0,
        envelope_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'quarantined')),
        depends_on_json TEXT,
        quarantine_code TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (replica_id, replica_seq)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_outbox_state ON sync_outbox (state, created_at, op_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sync_outbox_plan ON sync_outbox (plan_id, replica_seq)`,
      `CREATE TABLE IF NOT EXISTS sync_applied_ops (
        op_id TEXT PRIMARY KEY NOT NULL,
        library_id TEXT,
        plan_id TEXT,
        library_seq INTEGER NOT NULL,
        payload_hash TEXT,
        applied_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_applied_plan ON sync_applied_ops (plan_id, library_seq)`,
      `CREATE TABLE IF NOT EXISTS sync_ack_receipts (
        op_id TEXT PRIMARY KEY NOT NULL,
        library_id TEXT,
        plan_id TEXT,
        library_seq INTEGER,
        status TEXT NOT NULL,
        result_json TEXT,
        received_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sync_conflicts (
        conflict_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        register TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
        resolution_op_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_conflicts_plan ON sync_conflicts (plan_id, state, conflict_id)`,
      `CREATE TABLE IF NOT EXISTS sync_blob_cache (
        sha256 TEXT PRIMARY KEY NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'missing' CHECK (state IN ('missing', 'downloading', 'ready', 'corrupt')),
        local_key TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_blob_cache_state ON sync_blob_cache (state, updated_at)`,
      `CREATE TABLE IF NOT EXISTS sync_snapshot_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        snapshot_id TEXT,
        library_id TEXT,
        epoch INTEGER,
        library_seq INTEGER NOT NULL DEFAULT 0,
        generated_at TEXT,
        applied_at TEXT,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 4,
    name: 'operator_binding_links',
    statements: [
      // 只读状态属于同步元数据；绑定空间的计划到账号成员映射独立存放，永不进入备份。
      `ALTER TABLE sync_binding ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0`,
      `CREATE TABLE IF NOT EXISTS sync_member_links (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        PRIMARY KEY (plan_id, member_id),
        UNIQUE (plan_id, account_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_member_links_account ON sync_member_links (account_id, plan_id)`,
    ],
  },
  {
    version: 5,
    name: 'maintenance_gate',
    statements: [
      // 维护闸门状态（备份、恢复、清空、绑定、解绑、迁移期间独占）；属于同步元数据，不进入备份。
      `CREATE TABLE IF NOT EXISTS sync_maintenance (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        owner TEXT,
        token TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 6,
    name: 'bound_command_state',
    statements: [
      // 绑定空间命令物化基线（已收到服务端 ack 的操作聚合状态）；待发操作只在覆盖层叠加，不写入本表。
      `CREATE TABLE IF NOT EXISTS sync_merge_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        library_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 7,
    name: 'sync_client_coordinator',
    statements: [
      // 回执必须能区分 epoch：旧 epoch 回执不算重复。
      `ALTER TABLE sync_ack_receipts ADD COLUMN epoch INTEGER`,
      // 来源点用于「已知包含」去重与「本地领先快照」判定。
      `ALTER TABLE sync_ack_receipts ADD COLUMN replica_id TEXT`,
      `ALTER TABLE sync_ack_receipts ADD COLUMN replica_seq INTEGER`,
      `ALTER TABLE sync_applied_ops ADD COLUMN replica_id TEXT`,
      `ALTER TABLE sync_applied_ops ADD COLUMN replica_seq INTEGER`,
      `CREATE INDEX IF NOT EXISTS idx_sync_receipts_library_epoch
         ON sync_ack_receipts (library_id, epoch, status)`,

      // 快照包装层字段：包装层必须持久化协议与合并规则版本与 purge 水位。
      `ALTER TABLE sync_snapshot_meta ADD COLUMN purge_watermark INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_snapshot_meta ADD COLUMN protocol_version INTEGER`,
      `ALTER TABLE sync_snapshot_meta ADD COLUMN merge_rules_version INTEGER`,
      // 校验持久化 merge_state 与快照一致（sha256 of canonical state_json）。
      `ALTER TABLE sync_snapshot_meta ADD COLUMN state_hash TEXT`,

      // 运行时状态：暂停原因/退避时间必须跨重启保留（无后台定时器，只记录不自动重试）。
      `CREATE TABLE IF NOT EXISTS sync_runtime_state (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         state TEXT NOT NULL DEFAULT 'idle'
           CHECK (state IN ('idle','syncing','backoff','needs_relogin','blocked','repairing','unbound')),
         reason_code TEXT,
         library_id TEXT,
         account_id TEXT,
         attempt_count INTEGER NOT NULL DEFAULT 0,
         retry_after_at TEXT,
         last_attempt_at TEXT,
         last_success_at TEXT,
         last_error_code TEXT,
         last_error_at TEXT,
         updated_at TEXT NOT NULL
       )`,
    ],
  },
  {
    version: 8,
    name: 'shared_plan_copies',
    statements: [
      // 账号可同步共享计划：每个计划一份本地完整副本（基线合并状态、副本元数据与增量游标）。
      `CREATE TABLE IF NOT EXISTS sync_shared_copies (
        plan_id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT,
        library_id TEXT NOT NULL,
        owner_user_id TEXT,
        epoch INTEGER NOT NULL,
        library_seq INTEGER NOT NULL DEFAULT 0,
        member_id TEXT NOT NULL,
        role TEXT NOT NULL,
        replica_id TEXT NOT NULL,
        replica_seq INTEGER NOT NULL DEFAULT 0,
        protocol_version INTEGER NOT NULL,
        merge_rules_version INTEGER NOT NULL,
        purge_watermark INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sync_shared_outbox (
        op_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        replica_id TEXT NOT NULL,
        replica_seq INTEGER NOT NULL,
        lamport INTEGER NOT NULL DEFAULT 0,
        envelope_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'quarantined')),
        quarantine_code TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (replica_id, replica_seq)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_shared_outbox_plan ON sync_shared_outbox (plan_id, replica_seq)`,
      `CREATE TABLE IF NOT EXISTS sync_shared_applied_ops (
        op_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        library_seq INTEGER NOT NULL,
        payload_hash TEXT,
        applied_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_shared_applied_plan ON sync_shared_applied_ops (plan_id, library_seq)`,
      `CREATE TABLE IF NOT EXISTS sync_shared_conflicts (
        conflict_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        register TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
        resolution_op_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_shared_conflicts_plan ON sync_shared_conflicts (plan_id, state, conflict_id)`,
    ],
  },
];

/** 备份/恢复涉及的业务表白名单（不含同步元数据与 SQLite 系统表）。 */
export const LOCAL_TABLES: readonly string[] = [
  'meta',
  'plans',
  'plan_members',
  'plan_member_accounts',
  'itinerary_versions',
  'expenses',
  'drafts',
  'templates',
  'ai_config',
  'ai_jobs',
  'attachments',
];

/** 备份导出白名单（当前与业务表一致；同步元数据永不进入备份）。 */
export const BACKUP_TABLES: readonly string[] = LOCAL_TABLES;

/**
 * 同步元数据表（绑定、副本身份、游标、发件箱、已应用操作、ack 回执、冲突、blob 缓存状态、快照元数据）。
 * 与业务表同库；永不进入备份导出；清空/恢复统一清理。
 */
export const SYNC_TABLES: readonly string[] = [
  'sync_binding',
  'sync_member_links',
  'sync_maintenance',
  'sync_replica',
  'sync_cursor',
  'sync_outbox',
  'sync_applied_ops',
  'sync_ack_receipts',
  'sync_conflicts',
  'sync_blob_cache',
  'sync_snapshot_meta',
  'sync_merge_state',
  'sync_runtime_state',
  'sync_shared_copies',
  'sync_shared_outbox',
  'sync_shared_applied_ops',
  'sync_shared_conflicts',
];

/** 清空 / 恢复时需清理的全部表（业务表 + 同步表），逆序删除以满足外键依赖。 */
export const RESET_TABLES: readonly string[] = [...SYNC_TABLES, ...LOCAL_TABLES];

export const LOCAL_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ['key', 'value'],
  plans: [
    'id', 'title', 'origin', 'destinations_json', 'date_from', 'date_to', 'travelers',
    'budget_min', 'budget_max', 'preferences_json', 'accommodation_standard',
    'member_roles_json', 'notes', 'owner_user_id', 'revision', 'deleted_at',
    'active_version_id', 'created_at', 'updated_at',
  ],
  plan_members: [
    'plan_id', 'member_id', 'role', 'display_name', 'avatar_url', 'joined_at', 'seq', 'status',
  ],
  plan_member_accounts: [
    'plan_id', 'member_id', 'user_id', 'contact_type', 'contact_value',
  ],
  itinerary_versions: [
    'id', 'plan_id', 'version_no', 'display_order', 'data_json', 'phases_json', 'fingerprint',
    'contract_version', 'renderer_version', 'source', 'import_level', 'import_report_json',
    'derived_from_version_id', 'created_by', 'note', 'title', 'day_count', 'deleted_at',
    'created_at',
  ],
  expenses: [
    'id', 'plan_id', 'occurred_on', 'phase_id', 'phase_auto', 'category',
    'payment_method', 'payer_id', 'amount', 'amount_cny', 'currency', 'fx_rate',
    'unit_basis', 'unit_price', 'quantity', 'split_mode', 'participants_json',
    'shares_json', 'note', 'receipts_json', 'related_expense_id', 'budget_item_id',
    'node_key', 'revision', 'deleted_at', 'created_at', 'updated_at',
  ],
  drafts: [
    'id', 'plan_id', 'base_version_no', 'payload_json', 'issues_json',
    'source_channel', 'status', 'created_at', 'adopted_version_id',
  ],
  templates: ['id', 'name', 'data_json', 'created_at', 'updated_at'],
  ai_config: ['id', 'protocol', 'base_url', 'model', 'updated_at'],
  ai_jobs: [
    'id', 'plan_id', 'mode', 'status', 'model', 'draft_id', 'error_code',
    'error_message', 'request_json', 'client_mutation_id', 'created_at', 'finished_at',
  ],
  attachments: [
    'id', 'plan_id', 'expense_id', 'file_name', 'mime_type', 'byte_size', 'sha256',
    'created_at', 'deleted_at',
  ],
};
