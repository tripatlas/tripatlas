import type { Migration } from './migrations.js';

/** 本地单用户工作空间 SQLite 结构。迁移只增不改，历史版本由 user_version 管理。 */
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
        fx_rate REAL,
        unit_basis TEXT NOT NULL,
        unit_price INTEGER,
        quantity REAL,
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
    ],
  },
  {
    version: 2,
    name: 'local_attachments',
    statements: [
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
];

/** 备份/恢复涉及的本地表白名单（不含 SQLite 系统表）。 */
export const LOCAL_TABLES: readonly string[] = [
  'meta',
  'plans',
  'plan_members',
  'itinerary_versions',
  'expenses',
  'drafts',
  'templates',
  'ai_config',
  'ai_jobs',
  'attachments',
];

export const LOCAL_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ['key', 'value'],
  plans: [
    'id', 'title', 'origin', 'destinations_json', 'date_from', 'date_to', 'travelers',
    'budget_min', 'budget_max', 'preferences_json', 'accommodation_standard',
    'member_roles_json', 'notes', 'owner_user_id', 'revision', 'deleted_at',
    'created_at', 'updated_at',
  ],
  plan_members: [
    'plan_id', 'member_id', 'user_id', 'display_name', 'role', 'avatar_url',
    'contact_type', 'contact_value', 'joined_at', 'seq', 'status',
  ],
  itinerary_versions: [
    'id', 'plan_id', 'version_no', 'data_json', 'phases_json', 'fingerprint',
    'contract_version', 'renderer_version', 'source', 'import_level',
    'import_report_json', 'is_active', 'created_by', 'note', 'title', 'day_count',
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
    'id', 'plan_id', 'expense_id', 'file_name', 'mime_type', 'byte_size', 'created_at',
  ],
};
