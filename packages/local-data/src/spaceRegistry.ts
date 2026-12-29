/**
 * 设备级本地空间注册表与单账号单绑定约束。
 *
 * 独立于业务空间 SQLite 的设备级数据库（如 `tripatlas_spaces`），记录：
 * - 空间列表：名称、独立 SQLite 数据库名、独立附件命名空间；
 * - 当前活动空间；
 * - 设备级绑定占位：同一设备实例上，一个账号同一时刻只允许一个空间处于绑定态。
 */
import type { SqliteDriver } from './driver.js';

export class SpaceRegistryError extends Error {
  constructor(
    readonly code:
      | 'SPACE_NOT_FOUND'
      | 'SPACE_NAME_INVALID'
      | 'SPACE_ACTIVE'
      | 'SPACE_LAST'
      | 'SPACE_BOUND'
      | 'ACCOUNT_BOUND_IN_OTHER_SPACE'
      | 'SPACE_BOUND_OTHER_ACCOUNT',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SpaceRegistryError';
  }
}

export interface DeviceSpaceRecord {
  id: string;
  name: string;
  databaseName: string;
  attachmentNamespace: string | null;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
}

export interface DeviceSpaceSummary extends DeviceSpaceRecord {
  active: boolean;
  bound: boolean;
  boundAccountId: string | null;
}

export interface DeviceSpaceBindingRecord {
  spaceId: string;
  instanceId: string;
  accountId: string;
  libraryId: string;
  updatedAt: string;
}

/** 供同步端口在绑定/解绑时校验设备级单账号单绑定。 */
export interface DeviceBindingRegistryPort {
  findConflict(input: { spaceId?: string; instanceId: string; accountId: string }): Promise<DeviceSpaceBindingRecord | null>;
  claim(input: { spaceId: string; instanceId: string; accountId: string; libraryId: string }): Promise<void>;
  release(spaceId: string): Promise<void>;
}

export interface SpaceRegistry extends DeviceBindingRegistryPort {
  init(): Promise<void>;
  ensureDefaultSpace(input?: { name?: string; now?: string }): Promise<DeviceSpaceRecord>;
  getActiveSpace(): Promise<DeviceSpaceRecord>;
  listSpaces(): Promise<DeviceSpaceSummary[]>;
  createSpace(name: string, now?: string): Promise<DeviceSpaceSummary>;
  setActiveSpace(spaceId: string, now?: string): Promise<DeviceSpaceRecord>;
  renameSpace(spaceId: string, name: string, now?: string): Promise<DeviceSpaceSummary>;
  removeSpace(spaceId: string): Promise<DeviceSpaceRecord>;
  getBinding(spaceId: string): Promise<DeviceSpaceBindingRecord | null>;
  releaseMatching(binding: DeviceSpaceBindingRecord): Promise<void>;
}

const DEFAULT_SPACE_ID = 'space_default';
const DEFAULT_DATABASE_NAME = 'tripatlas_workspace';
const ACTIVE_SPACE_META_KEY = 'active_space_id';

type Row = Record<string, unknown>;

function toSpaceRecord(row: Row): DeviceSpaceRecord {
  return {
    id: String(row['id']),
    name: String(row['name']),
    databaseName: String(row['database_name']),
    attachmentNamespace: typeof row['attachment_namespace'] === 'string' ? row['attachment_namespace'] : null,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    lastOpenedAt: typeof row['last_opened_at'] === 'string' ? row['last_opened_at'] : null,
  };
}

function normalizeSpaceName(name: string): string {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new SpaceRegistryError('SPACE_NAME_INVALID', '空间名称不能为空');
  if (trimmed.length > 40) throw new SpaceRegistryError('SPACE_NAME_INVALID', '空间名称不能超过 40 个字符');
  return trimmed;
}

function newSpaceId(): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  return `space_${uuid.replace(/-/g, '').slice(0, 16)}`;
}

/**
 * 创建设备级空间注册表（需调用方传入独立打开的 SQLite 驱动）。
 */
export function createSpaceRegistry(
  driver: SqliteDriver,
  clock: { nowIso(): string } = { nowIso: () => new Date().toISOString() },
  newId: () => string = newSpaceId,
): SpaceRegistry {
  let initialized: Promise<void> | null = null;

  async function init(): Promise<void> {
    if (!initialized) {
      initialized = (async () => {
        await driver.execute(
          `CREATE TABLE IF NOT EXISTS device_spaces (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             database_name TEXT NOT NULL UNIQUE,
             attachment_namespace TEXT,
             created_at TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             last_opened_at TEXT
           )`,
        );
        await driver.execute(
          `CREATE TABLE IF NOT EXISTS device_space_meta (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
           )`,
        );
        await driver.execute(
          `CREATE TABLE IF NOT EXISTS device_space_bindings (
             space_id TEXT PRIMARY KEY,
             instance_id TEXT NOT NULL,
             account_id TEXT NOT NULL,
             library_id TEXT NOT NULL,
             updated_at TEXT NOT NULL,
             UNIQUE(instance_id, account_id)
           )`,
        );
      })();
    }
    return initialized;
  }

  async function readMeta(key: string): Promise<string | null> {
    const rows = await driver.query<Row>('SELECT value FROM device_space_meta WHERE key = ?', [key]);
    const value = rows[0]?.['value'];
    return typeof value === 'string' ? value : null;
  }

  async function writeMeta(key: string, value: string): Promise<void> {
    await driver.execute(
      `INSERT INTO device_space_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  async function readSpace(spaceId: string): Promise<DeviceSpaceRecord> {
    const rows = await driver.query<Row>('SELECT * FROM device_spaces WHERE id = ?', [spaceId]);
    if (!rows[0]) throw new SpaceRegistryError('SPACE_NOT_FOUND', '本地空间不存在', { spaceId });
    return toSpaceRecord(rows[0]);
  }

  async function listRows(): Promise<DeviceSpaceRecord[]> {
    const rows = await driver.query<Row>('SELECT * FROM device_spaces ORDER BY created_at ASC, id ASC');
    return rows.map(toSpaceRecord);
  }

  async function readBinding(spaceId: string): Promise<DeviceSpaceBindingRecord | null> {
    const rows = await driver.query<Row>('SELECT * FROM device_space_bindings WHERE space_id = ?', [spaceId]);
    const row = rows[0];
    if (!row) return null;
    return {
      spaceId: String(row['space_id']),
      instanceId: String(row['instance_id']),
      accountId: String(row['account_id']),
      libraryId: String(row['library_id']),
      updatedAt: String(row['updated_at']),
    };
  }

  async function toSummary(space: DeviceSpaceRecord, activeId: string | null): Promise<DeviceSpaceSummary> {
    const binding = await readBinding(space.id);
    return {
      ...space,
      active: space.id === activeId,
      bound: Boolean(binding),
      boundAccountId: binding?.accountId ?? null,
    };
  }

  const registry: SpaceRegistry = {
    init,

    async ensureDefaultSpace(input = {}) {
      await init();
      const existing = await listRows();
      if (existing.length === 0) {
        const now = input.now ?? clock.nowIso();
        const name = normalizeSpaceName(input.name ?? '我的旅行空间');
        await driver.execute(
          `INSERT INTO device_spaces (id, name, database_name, attachment_namespace, created_at, updated_at, last_opened_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
          [DEFAULT_SPACE_ID, name, DEFAULT_DATABASE_NAME, now, now, now],
        );
      }
      let activeId = await readMeta(ACTIVE_SPACE_META_KEY);
      const rows = await listRows();
      if (!activeId || !rows.some((row) => row.id === activeId)) {
        activeId = rows[0]!.id;
        await writeMeta(ACTIVE_SPACE_META_KEY, activeId);
      }
      return readSpace(activeId);
    },

    async getActiveSpace() {
      await init();
      const rows = await listRows();
      if (rows.length === 0) {
        return registry.ensureDefaultSpace();
      }
      const activeId = await readMeta(ACTIVE_SPACE_META_KEY);
      const active = rows.find((row) => row.id === activeId) ?? rows[0]!;
      return active;
    },

    async listSpaces() {
      await init();
      const activeId = (await readMeta(ACTIVE_SPACE_META_KEY)) ?? null;
      const rows = await listRows();
      const out: DeviceSpaceSummary[] = [];
      for (const row of rows) out.push(await toSummary(row, activeId));
      return out;
    },

    async createSpace(name, now) {
      await init();
      const normalized = normalizeSpaceName(name);
      const id = newId();
      const timestamp = now ?? clock.nowIso();
      const databaseName = `tripatlas_workspace_${id}`;
      await driver.execute(
        `INSERT INTO device_spaces (id, name, database_name, attachment_namespace, created_at, updated_at, last_opened_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        [id, normalized, databaseName, id, timestamp, timestamp],
      );
      const activeId = (await readMeta(ACTIVE_SPACE_META_KEY)) ?? null;
      return toSummary(await readSpace(id), activeId);
    },

    async setActiveSpace(spaceId, now) {
      await init();
      const space = await readSpace(spaceId);
      const timestamp = now ?? clock.nowIso();
      await driver.execute(
        'UPDATE device_spaces SET last_opened_at = ?, updated_at = ? WHERE id = ?',
        [timestamp, timestamp, spaceId],
      );
      await writeMeta(ACTIVE_SPACE_META_KEY, space.id);
      return readSpace(spaceId);
    },

    async renameSpace(spaceId, name, now) {
      await init();
      const normalized = normalizeSpaceName(name);
      const existing = await readSpace(spaceId);
      const timestamp = now ?? clock.nowIso();
      await driver.execute('UPDATE device_spaces SET name = ?, updated_at = ? WHERE id = ?', [
        normalized,
        timestamp,
        existing.id,
      ]);
      const activeId = (await readMeta(ACTIVE_SPACE_META_KEY)) ?? null;
      return toSummary(await readSpace(spaceId), activeId);
    },

    async removeSpace(spaceId) {
      await init();
      let existing: DeviceSpaceRecord | null = null;
      await driver.transaction(async (tx) => {
        const spaceRows = await tx.query<Row>('SELECT * FROM device_spaces WHERE id = ?', [spaceId]);
        if (!spaceRows[0]) {
          throw new SpaceRegistryError('SPACE_NOT_FOUND', '本地空间不存在', { spaceId });
        }
        const record = toSpaceRecord(spaceRows[0]);
        const activeRows = await tx.query<Row>('SELECT value FROM device_space_meta WHERE key = ?', [
          ACTIVE_SPACE_META_KEY,
        ]);
        if (activeRows[0]?.['value'] === record.id) {
          throw new SpaceRegistryError('SPACE_ACTIVE', '不能删除当前正在使用的本地空间');
        }
        const countRows = await tx.query<Row>('SELECT COUNT(*) AS total FROM device_spaces');
        if (Number(countRows[0]?.['total'] ?? 0) <= 1) {
          throw new SpaceRegistryError('SPACE_LAST', '至少保留一个本地空间');
        }
        const bindingRows = await tx.query<Row>('SELECT * FROM device_space_bindings WHERE space_id = ?', [
          record.id,
        ]);
        if (bindingRows[0]) {
          throw new SpaceRegistryError('SPACE_BOUND', '已绑定同步账号的本地空间需先解绑后才能删除', {
            spaceId: record.id,
            accountId: String(bindingRows[0]['account_id']),
          });
        }
        await tx.execute('DELETE FROM device_space_bindings WHERE space_id = ?', [record.id]);
        await tx.execute('DELETE FROM device_spaces WHERE id = ?', [record.id]);
        existing = record;
      });
      if (!existing) throw new SpaceRegistryError('SPACE_NOT_FOUND', '本地空间不存在', { spaceId });
      return existing;
    },

    async findConflict(input) {
      await init();
      const rows = await driver.query<Row>(
        'SELECT * FROM device_space_bindings WHERE instance_id = ? AND account_id = ?',
        [input.instanceId, input.accountId],
      );
      const row = rows[0];
      if (!row) return null;
      const spaceId = String(row['space_id']);
      if (input.spaceId && spaceId === input.spaceId) return null;
      return {
        spaceId,
        instanceId: String(row['instance_id']),
        accountId: String(row['account_id']),
        libraryId: String(row['library_id']),
        updatedAt: String(row['updated_at']),
      };
    },

    async claim(input) {
      await init();
      const now = clock.nowIso();
      await driver.transaction(async (tx) => {
        const conflict = await tx.query<Row>(
          'SELECT * FROM device_space_bindings WHERE instance_id = ? AND account_id = ? AND space_id <> ? LIMIT 1',
          [input.instanceId, input.accountId, input.spaceId],
        );
        if (conflict[0]) {
          throw new SpaceRegistryError(
            'ACCOUNT_BOUND_IN_OTHER_SPACE',
            '同一账号在此设备上已有其他处于绑定态的本地空间，请先解绑那个空间',
            { spaceId: String(conflict[0]['space_id']), accountId: input.accountId },
          );
        }
        const existingSpace = await tx.query<Row>('SELECT * FROM device_space_bindings WHERE space_id = ?', [
          input.spaceId,
        ]);
        if (existingSpace[0] && existingSpace[0]['account_id'] !== input.accountId) {
          throw new SpaceRegistryError('SPACE_BOUND_OTHER_ACCOUNT', '当前本地空间已绑定其他账号', {
            spaceId: input.spaceId,
            boundAccountId: String(existingSpace[0]['account_id']),
          });
        }
        await tx.execute(
          `INSERT INTO device_space_bindings (space_id, instance_id, account_id, library_id, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(space_id) DO UPDATE SET
             instance_id = excluded.instance_id,
             account_id = excluded.account_id,
             library_id = excluded.library_id,
             updated_at = excluded.updated_at`,
          [input.spaceId, input.instanceId, input.accountId, input.libraryId, now],
        );
      });
    },

    async release(spaceId) {
      await init();
      await driver.execute('DELETE FROM device_space_bindings WHERE space_id = ?', [spaceId]);
    },

    async releaseMatching(binding) {
      await init();
      await driver.execute(
        `DELETE FROM device_space_bindings
          WHERE space_id = ? AND instance_id = ? AND account_id = ? AND library_id = ? AND updated_at = ?`,
        [binding.spaceId, binding.instanceId, binding.accountId, binding.libraryId, binding.updatedAt],
      );
    },

    async getBinding(spaceId) {
      await init();
      return readBinding(spaceId);
    },
  };

  return registry;
}
