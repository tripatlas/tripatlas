/**
 * 本地数据库迁移（SQLite）。
 *
 * 已发布的迁移版本不修改；后续结构变更追加新的迁移版本，并同步更新表清单与测试。
 * 业务表与同步元数据表同库，备份仅导出业务表。
 */
import { WORKSPACE_BACKUP_TABLE_NAMES } from '@tripatlas/core';
import type { Migration } from './migrations.js';

export const LOCAL_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'baseline',
    statements: [
      `CREATE TABLE meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE plans (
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
        updated_at TEXT NOT NULL,
        active_version_id TEXT,
        origin_coords_json TEXT
      )`,
      `CREATE TABLE expenses (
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
      `CREATE TABLE drafts (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        base_version_id TEXT,
        version_no INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        issues_json TEXT,
        ai_reply TEXT,
        source_channel TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        adopted_version_id TEXT
      )`,
      `CREATE TABLE templates (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE ai_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL DEFAULT 'provider_default',
        max_tokens_mode TEXT NOT NULL DEFAULT 'auto',
        max_tokens INTEGER,
        timeout_mode TEXT NOT NULL DEFAULT 'auto',
        timeout_seconds INTEGER,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE ai_jobs (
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
      `CREATE TABLE plan_member_accounts (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        user_id TEXT,
        contact_type TEXT NOT NULL DEFAULT 'none',
        contact_value TEXT,
        PRIMARY KEY (plan_id, member_id),
        FOREIGN KEY (plan_id, member_id) REFERENCES plan_members (plan_id, member_id) ON DELETE CASCADE
      )`,
      `CREATE TABLE itinerary_versions (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'version' CHECK (kind IN ('version', 'snapshot')),
        version_no INTEGER,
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
        created_at TEXT NOT NULL,
        CHECK (
          (kind = 'version' AND version_no IS NOT NULL) OR
          (kind = 'snapshot' AND version_no IS NULL)
        )
      )`,
      `CREATE UNIQUE INDEX idx_local_versions_no ON itinerary_versions (plan_id, version_no)
        WHERE version_no IS NOT NULL`,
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
      `CREATE TABLE sync_binding (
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
      , read_only INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE sync_replica (
        replica_id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE sync_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        library_id TEXT,
        epoch INTEGER,
        library_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_outbox (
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
      `CREATE TABLE sync_applied_ops (
        op_id TEXT PRIMARY KEY NOT NULL,
        library_id TEXT,
        plan_id TEXT,
        library_seq INTEGER NOT NULL,
        payload_hash TEXT,
        applied_at TEXT NOT NULL
      , replica_id TEXT, replica_seq INTEGER)`,
      `CREATE TABLE sync_ack_receipts (
        op_id TEXT PRIMARY KEY NOT NULL,
        library_id TEXT,
        plan_id TEXT,
        library_seq INTEGER,
        status TEXT NOT NULL,
        result_json TEXT,
        received_at TEXT NOT NULL
      , epoch INTEGER, replica_id TEXT, replica_seq INTEGER)`,
      `CREATE TABLE sync_conflicts (
        conflict_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        register TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
        resolution_op_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_blob_cache (
        sha256 TEXT PRIMARY KEY NOT NULL,
        byte_size INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'missing' CHECK (state IN ('missing', 'downloading', 'ready', 'corrupt')),
        local_key TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_snapshot_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        snapshot_id TEXT,
        library_id TEXT,
        epoch INTEGER,
        library_seq INTEGER NOT NULL DEFAULT 0,
        generated_at TEXT,
        applied_at TEXT,
        updated_at TEXT NOT NULL
      , purge_watermark INTEGER NOT NULL DEFAULT 0, protocol_version INTEGER, merge_rules_version INTEGER, state_hash TEXT)`,
      `CREATE TABLE sync_member_links (
        plan_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        PRIMARY KEY (plan_id, member_id),
        UNIQUE (plan_id, account_id)
      )`,
      `CREATE TABLE sync_maintenance (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        owner TEXT,
        token TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_merge_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        library_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_runtime_state (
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
      `CREATE TABLE sync_shared_copies (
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
      `CREATE TABLE sync_shared_outbox (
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
      `CREATE TABLE sync_shared_applied_ops (
        op_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        library_seq INTEGER NOT NULL,
        payload_hash TEXT,
        applied_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_shared_conflicts (
        conflict_id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        register TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
        resolution_op_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX idx_local_plans_updated ON plans (updated_at)`,
      `CREATE INDEX idx_local_expenses_plan ON expenses (plan_id, occurred_on DESC)`,
      `CREATE INDEX idx_local_drafts_plan ON drafts (plan_id, created_at DESC)`,
      `CREATE INDEX idx_local_ai_jobs_plan ON ai_jobs (plan_id, created_at DESC)`,
      `CREATE INDEX idx_local_plans_active_version ON plans (active_version_id)`,
      `CREATE INDEX idx_local_members_plan ON plan_members (plan_id, seq)`,
      `CREATE INDEX idx_local_member_accounts_user ON plan_member_accounts (user_id, plan_id)`,
      `CREATE INDEX idx_local_versions_plan ON itinerary_versions (plan_id, version_no DESC)`,
      `CREATE INDEX idx_local_versions_display ON itinerary_versions (plan_id, display_order)`,
      `CREATE INDEX idx_local_versions_derived ON itinerary_versions (plan_id, derived_from_version_id)`,
      `CREATE INDEX idx_local_versions_deleted ON itinerary_versions (plan_id, deleted_at)`,
      `CREATE INDEX idx_local_attachments_plan ON attachments (plan_id, created_at ASC)`,
      `CREATE INDEX idx_local_attachments_expense ON attachments (plan_id, expense_id, created_at ASC)`,
      `CREATE INDEX idx_local_attachments_deleted ON attachments (plan_id, deleted_at)`,
      `CREATE INDEX idx_sync_outbox_state ON sync_outbox (state, created_at, op_id)`,
      `CREATE INDEX idx_sync_outbox_plan ON sync_outbox (plan_id, replica_seq)`,
      `CREATE INDEX idx_sync_applied_plan ON sync_applied_ops (plan_id, library_seq)`,
      `CREATE INDEX idx_sync_conflicts_plan ON sync_conflicts (plan_id, state, conflict_id)`,
      `CREATE INDEX idx_sync_blob_cache_state ON sync_blob_cache (state, updated_at)`,
      `CREATE INDEX idx_sync_member_links_account ON sync_member_links (account_id, plan_id)`,
      `CREATE INDEX idx_sync_receipts_library_epoch
         ON sync_ack_receipts (library_id, epoch, status)`,
      `CREATE INDEX idx_sync_shared_outbox_plan ON sync_shared_outbox (plan_id, replica_seq)`,
      `CREATE INDEX idx_sync_shared_applied_plan ON sync_shared_applied_ops (plan_id, library_seq)`,
      `CREATE INDEX idx_sync_shared_conflicts_plan ON sync_shared_conflicts (plan_id, state, conflict_id)`,
    ],
  },
  {
    version: 2,
    name: 'schema_updates',
    statements: [
      `CREATE TABLE ai_configs (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL DEFAULT 'provider_default',
        max_tokens_mode TEXT NOT NULL DEFAULT 'auto',
        max_tokens INTEGER,
        timeout_mode TEXT NOT NULL DEFAULT 'auto',
        timeout_seconds INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO ai_configs (id, name, enabled, protocol, base_url, model, reasoning_effort, max_tokens_mode, max_tokens, timeout_mode, timeout_seconds, created_at, updated_at)
       SELECT 'local_default', '默认配置', 1, protocol, base_url, model, reasoning_effort, max_tokens_mode, max_tokens, timeout_mode, timeout_seconds, updated_at, updated_at FROM ai_config WHERE id = 1`,
      `DROP TABLE ai_config`,
      `ALTER TABLE ai_jobs ADD COLUMN config_id TEXT`,
      `CREATE UNIQUE INDEX idx_local_ai_configs_enabled ON ai_configs (enabled) WHERE enabled = 1`,
      `CREATE INDEX idx_local_ai_jobs_config ON ai_jobs (config_id, created_at DESC)`,
      `ALTER TABLE drafts ADD COLUMN updated_at TEXT`,
      `ALTER TABLE drafts ADD COLUMN reply TEXT`,
      `ALTER TABLE drafts ADD COLUMN expires_at TEXT`,
      `ALTER TABLE drafts ADD COLUMN author_account_id TEXT`,
      `UPDATE drafts SET updated_at = created_at WHERE updated_at IS NULL`,
      `CREATE TABLE sync_private_drafts (
        draft_id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        last_content TEXT NOT NULL,
        last_updated_at TEXT NOT NULL,
        last_writer_id TEXT NOT NULL,
        server_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE sync_private_draft_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT,
        cursor INTEGER NOT NULL DEFAULT 0,
        writer_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX idx_local_drafts_author ON drafts (author_account_id, plan_id)`,
      `ALTER TABLE itinerary_versions ADD COLUMN archive_kind TEXT`,
      `ALTER TABLE itinerary_versions ADD COLUMN archive_name TEXT`,
      `ALTER TABLE itinerary_versions ADD COLUMN archive_trigger TEXT`,
    ],
  },
  {
    version: 3,
    name: 'expense_sync_conflict',
    statements: [
      // 账单 revision / lifecycle 并发冲突时由物化器置 1，读模型（列表 / 结算 / 汇总）排除；解决后清零恢复。
      `ALTER TABLE expenses ADD COLUMN sync_conflict INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 4,
    name: 'repair_unbaselined_snapshots',
    statements: [],
    // 修复旧版本写出的「非存档快照没有编号基线」行：能回溯到编号版本的改指向最新编号版本，
    // 计划里没有任何编号版本的改成编号版本；否则导出同步寄存器时会被严格校验拒绝。
    async run(tx) {
      const rows = await tx.query<{
        id: string;
        plan_id: string;
        kind: string;
        version_no: number | null;
        derived_from_version_id: string | null;
        archive_kind: string | null;
      }>(
        `SELECT id, plan_id, kind, version_no, derived_from_version_id, archive_kind
           FROM itinerary_versions
          ORDER BY plan_id, COALESCE(version_no, 0) DESC, created_at, id`,
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      const maxNoByPlan = new Map<string, number>();
      const latestNumberedByPlan = new Map<string, string>();
      for (const row of rows) {
        if (row.kind !== 'version' || row.version_no === null) continue;
        const currentMax = maxNoByPlan.get(row.plan_id) ?? 0;
        if (row.version_no > currentMax) {
          maxNoByPlan.set(row.plan_id, row.version_no);
          latestNumberedByPlan.set(row.plan_id, row.id);
        }
      }
      const hasNumberedBaseline = (row: (typeof rows)[number]): boolean => {
        let cursor = row.derived_from_version_id;
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor)) {
          seen.add(cursor);
          const candidate = byId.get(cursor);
          if (!candidate || candidate.plan_id !== row.plan_id) return false;
          if (candidate.kind !== 'snapshot') return true;
          cursor = candidate.derived_from_version_id;
        }
        return false;
      };
      for (const row of rows) {
        if (row.kind !== 'snapshot' || row.archive_kind !== null) continue;
        if (hasNumberedBaseline(row)) continue;
        const latestNumbered = latestNumberedByPlan.get(row.plan_id);
        if (latestNumbered) {
          await tx.execute(
            `UPDATE itinerary_versions SET derived_from_version_id = ? WHERE id = ?`,
            [latestNumbered, row.id],
          );
          row.derived_from_version_id = latestNumbered;
          continue;
        }
        const nextNo = (maxNoByPlan.get(row.plan_id) ?? 0) + 1;
        maxNoByPlan.set(row.plan_id, nextNo);
        latestNumberedByPlan.set(row.plan_id, row.id);
        row.kind = 'version';
        row.version_no = nextNo;
        row.derived_from_version_id = null;
        await tx.execute(
          `UPDATE itinerary_versions
              SET kind = 'version', version_no = ?, display_order = ?, derived_from_version_id = NULL
            WHERE id = ?`,
          [nextNo, nextNo, row.id],
        );
      }
    },
  },
  {
    version: 5,
    name: 'attachment_restore_journal',
    statements: [
      `CREATE TABLE attachment_restore_journal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        restore_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 6,
    name: 'workspace_reset_cleanup',
    statements: [
      `CREATE TABLE workspace_reset_cleanup (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        operation TEXT NOT NULL CHECK (operation IN ('restore', 'clear')),
        generation INTEGER NOT NULL,
        space_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        account_id TEXT,
        device_id TEXT,
        device_issued_at TEXT,
        session_issued_at TEXT,
        registry_library_id TEXT,
        registry_updated_at TEXT,
        credentials_done INTEGER NOT NULL DEFAULT 0 CHECK (credentials_done IN (0, 1))
      )`,
    ],
  },
];

/** 备份格式 v2 导出与恢复的业务表；同步元数据永不进入备份。 */
export const BACKUP_TABLES = WORKSPACE_BACKUP_TABLE_NAMES;

/** 本地业务表清单，不含同步元数据与 SQLite 系统表。 */
export const LOCAL_TABLES: readonly string[] = BACKUP_TABLES;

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
  'sync_private_drafts',
  'sync_private_draft_cursor',
];

/** 清空 / 恢复时需清理的全部表（业务表 + 同步表），逆序删除以满足外键依赖。 */
export const RESET_TABLES: readonly string[] = [...SYNC_TABLES, ...LOCAL_TABLES];

/** 提交后待办与附件日志不是业务或同步数据，不进入备份，也不能随换库事务删除。 */
export const WORKSPACE_RECOVERY_TABLES = ['attachment_restore_journal', 'workspace_reset_cleanup'] as const;

export const LOCAL_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ['key', 'value'],
  plans: [
    'id', 'title', 'origin', 'destinations_json', 'date_from', 'date_to', 'travelers',
    'budget_min', 'budget_max', 'preferences_json', 'accommodation_standard',
    'member_roles_json', 'notes', 'owner_user_id', 'revision', 'deleted_at',
    'active_version_id', 'created_at', 'updated_at', 'origin_coords_json',
  ],
  plan_members: [
    'plan_id', 'member_id', 'role', 'display_name', 'avatar_url', 'joined_at', 'seq', 'status',
  ],
  plan_member_accounts: [
    'plan_id', 'member_id', 'user_id', 'contact_type', 'contact_value',
  ],
  itinerary_versions: [
    'id', 'plan_id', 'kind', 'version_no', 'display_order', 'data_json', 'phases_json', 'fingerprint',
    'contract_version', 'renderer_version', 'source', 'import_level', 'import_report_json',
    'derived_from_version_id', 'created_by', 'note', 'title', 'day_count', 'deleted_at',
    'created_at', 'archive_kind', 'archive_name', 'archive_trigger',
  ],
  expenses: [
    'id', 'plan_id', 'occurred_on', 'phase_id', 'phase_auto', 'category',
    'payment_method', 'payer_id', 'amount', 'amount_cny', 'currency', 'fx_rate',
    'unit_basis', 'unit_price', 'quantity', 'split_mode', 'participants_json',
    'shares_json', 'note', 'receipts_json', 'related_expense_id', 'budget_item_id',
    'node_key', 'revision', 'deleted_at', 'created_at', 'updated_at', 'sync_conflict',
  ],
  drafts: [
    'id', 'plan_id', 'base_version_id', 'version_no', 'payload_json', 'issues_json', 'ai_reply', 'reply',
    'source_channel', 'status', 'created_at', 'updated_at', 'expires_at', 'adopted_version_id',
  ],
  templates: ['id', 'name', 'data_json', 'created_at', 'updated_at'],
  ai_configs: ['id', 'name', 'enabled', 'protocol', 'base_url', 'model', 'reasoning_effort', 'max_tokens_mode', 'max_tokens', 'timeout_mode', 'timeout_seconds', 'created_at', 'updated_at'],
  ai_jobs: [
    'id', 'plan_id', 'mode', 'status', 'config_id', 'model', 'draft_id', 'error_code',
    'error_message', 'request_json', 'client_mutation_id', 'created_at', 'finished_at',
  ],
  attachments: [
    'id', 'plan_id', 'expense_id', 'file_name', 'mime_type', 'byte_size', 'sha256',
    'created_at', 'deleted_at',
  ],
};
