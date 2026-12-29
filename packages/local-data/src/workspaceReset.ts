import {
  withAttachmentFileLock,
  workspaceCommittedPending,
  type AttachmentFileStore,
  type Clock,
  type SyncCredentialScope,
  type SyncCredentialStore,
  type SyncDeviceCredentialRecord,
  type SyncSessionRecord,
  type WorkspaceInfo,
  type WorkspaceResetPort,
} from '@tripatlas/core';
import {
  beginAttachmentRestore,
  markAttachmentRestoreCommitted,
  recoverAttachmentRestoreLocked,
} from './attachmentRestore.js';
import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { RESET_TABLES } from './localSchema.js';
import type { DeviceSpaceBindingRecord, SpaceRegistry } from './spaceRegistry.js';

type ResetOperation = 'restore' | 'clear';
type BindingRow = Record<string, unknown> & {
  state: string;
  binding_generation: number;
  account_id: string | null;
  instance_id: string | null;
  library_id: string | null;
};
type PendingRow = Record<string, unknown> & {
  operation: ResetOperation;
  generation: number;
  space_id: string;
  instance_id: string;
  account_id: string | null;
  device_id: string | null;
  device_issued_at: string | null;
  session_issued_at: string | null;
  registry_library_id: string | null;
  registry_updated_at: string | null;
  credentials_done: number;
};

async function readBinding(executor: SqliteExecutor): Promise<BindingRow | undefined> {
  return (await executor.query<BindingRow>(
    'SELECT state, binding_generation, account_id, instance_id, library_id FROM sync_binding WHERE id = 1',
  ))[0];
}

export async function resetWorkspaceRowsInTx(tx: SqliteExecutor, now: string): Promise<number> {
  const generation = Number((await readBinding(tx))?.binding_generation ?? 0) + 1;
  for (const table of [...RESET_TABLES].reverse()) {
    await tx.execute(`DELETE FROM "${table}"`);
  }
  await tx.execute(
    `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
       replica_id, bound_at, updated_at, read_only)
     VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)`,
    [generation, now],
  );
  return generation;
}

interface SyncRuntimeCleanup {
  accountId(): string | null;
  release(device: SyncDeviceCredentialRecord | null, session: SyncSessionRecord | null): Promise<void>;
  invalidate(accountId: string): void;
}

export interface SqliteWorkspaceReset extends WorkspaceResetPort {
  resume(): Promise<boolean>;
  /** 供备份端口与同步端口共用同一活动空间与附件锁。 */
  resumeLocked(): Promise<boolean>;
  assertNoPending(): Promise<void>;
  withCredentialWrite<T>(work: () => Promise<T>): Promise<T>;
  prepare(operation: ResetOperation): Promise<(tx: SqliteExecutor, generation: number) => Promise<void>>;
  finishLocked(operation: ResetOperation): Promise<void>;
  attachSyncRuntime(runtime: SyncRuntimeCleanup): void;
}

export function createSqliteWorkspaceReset(deps: {
  driver: SqliteDriver;
  files: AttachmentFileStore;
  clock: Clock;
  credentials: SyncCredentialStore;
  instanceId: string;
  spaceId?: string;
  deviceBindingRegistry?: Pick<SpaceRegistry, 'getBinding' | 'releaseMatching'>;
}): SqliteWorkspaceReset {
  const { driver, files, clock, credentials, instanceId, deviceBindingRegistry } = deps;
  const scopeSpaceId = deps.spaceId?.trim() || undefined;
  const spaceId = scopeSpaceId ?? 'space_default';
  let runtime: SyncRuntimeCleanup | undefined;

  function scope(accountId: string): SyncCredentialScope {
    return { instanceId, accountId, ...(scopeSpaceId ? { spaceId: scopeSpaceId } : {}) };
  }

  async function readPending(): Promise<PendingRow | undefined> {
    return (await driver.query<PendingRow>('SELECT * FROM workspace_reset_cleanup WHERE id = 1'))[0];
  }

  async function assertNoPending(): Promise<void> {
    const pending = await readPending();
    if (pending) throw workspaceCommittedPending(pending.operation);
  }

  async function prepare(operation: ResetOperation) {
    const binding = await readBinding(driver);
    const registry = await deviceBindingRegistry?.getBinding(spaceId);
    const shared = await driver.query<{ account_id: string }>(
      'SELECT account_id FROM sync_shared_copies WHERE account_id IS NOT NULL LIMIT 1',
    );
    const accountId = binding?.state === 'bound'
      ? (binding.instance_id === instanceId ? binding.account_id : null)
      : runtime?.accountId() ?? shared[0]?.account_id ?? (registry?.instanceId === instanceId ? registry.accountId : null);
    const registryMatch = registry?.instanceId === instanceId && registry.accountId === accountId &&
      (binding?.state !== 'bound' || registry.libraryId === binding.library_id) ? registry : null;
    const [device, session] = await (async () => {
      if (!accountId) return [null, null] as const;
      try {
        return await Promise.all([credentials.read(scope(accountId)), credentials.readSession(scope(accountId))]);
      } catch {
        throw new Error('无法读取本地同步凭证，未更改空间数据。请重新打开应用后再试。');
      }
    })();
    return async (tx: SqliteExecutor, generation: number): Promise<void> => {
      if (generation !== Number(binding?.binding_generation ?? 0) + 1) {
        throw new Error('空间绑定已变化，请重新确认操作');
      }
      // 只记录目标的非密钥标识：设备/会话令牌和服务地址不进入数据库。
      await tx.execute(
        `INSERT INTO workspace_reset_cleanup (id, operation, generation, space_id, instance_id, account_id,
           device_id, device_issued_at, session_issued_at, registry_library_id, registry_updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [operation, generation, spaceId, instanceId, accountId, device?.deviceId ?? null,
          device?.issuedAt ?? null, session?.issuedAt ?? null, registryMatch?.libraryId ?? null,
          registryMatch?.updatedAt ?? null],
      );
    };
  }

  async function completeBindingCleanup(row: PendingRow): Promise<void> {
    const binding = await readBinding(driver);
    if (binding?.state !== 'unbound' || Number(binding.binding_generation) !== Number(row.generation)) return;
    if (!row.account_id) return;

    const expectedRegistry: DeviceSpaceBindingRecord | null = row.registry_library_id && row.registry_updated_at
      ? { spaceId, instanceId, accountId: row.account_id, libraryId: row.registry_library_id, updatedAt: row.registry_updated_at }
      : null;
    if (expectedRegistry && !deviceBindingRegistry) throw new Error('当前平台未配置本地空间绑定注册表');
    const currentRegistry = await deviceBindingRegistry?.getBinding(spaceId);
    const replacedRegistry = currentRegistry && (!expectedRegistry ||
      currentRegistry.instanceId !== instanceId || currentRegistry.accountId !== row.account_id ||
      currentRegistry.libraryId !== expectedRegistry.libraryId || currentRegistry.updatedAt !== expectedRegistry.updatedAt);

    if (!row.credentials_done && !replacedRegistry) {
      const targetScope = scope(row.account_id);
      const [device, session] = await Promise.all([credentials.read(targetScope), credentials.readSession(targetScope)]);
      const newerDevice = device && (device.deviceId !== row.device_id || device.issuedAt !== row.device_issued_at);
      const newerSession = session && session.issuedAt !== row.session_issued_at;
      if (!newerDevice && !newerSession) {
        runtime?.invalidate(row.account_id);
        if (device || session) {
          if (runtime) await runtime.release(device, session);
          await credentials.clearSyncCredentials(targetScope);
        }
      }
      await driver.execute('UPDATE workspace_reset_cleanup SET credentials_done = 1 WHERE id = 1');
    }
    if (expectedRegistry && currentRegistry && !replacedRegistry) {
      await deviceBindingRegistry?.releaseMatching(expectedRegistry);
    }
  }

  async function resumeLocked(): Promise<boolean> {
    const pending = await readPending();
    if (!pending) return recoverAttachmentRestoreLocked(driver, files);
    try {
      if (pending.space_id !== spaceId || pending.instance_id !== instanceId) {
        throw new Error('待清理记录不属于当前本地空间');
      }
      // 一类外部资源失败不妨碍尝试另一类；各自保留剩余待办。
      const results = await Promise.allSettled([
        recoverAttachmentRestoreLocked(driver, files),
        completeBindingCleanup(pending),
      ]);
      if (results.some((result) => result.status === 'rejected')) throw workspaceCommittedPending(pending.operation);
      await driver.execute('DELETE FROM workspace_reset_cleanup WHERE id = 1');
      return true;
    } catch {
      // 错误提示不携带附件标识、安全存储或网络响应细节。
      throw workspaceCommittedPending(pending.operation);
    }
  }

  async function finishLocked(operation: ResetOperation): Promise<void> {
    try {
      await resumeLocked();
    } catch {
      throw workspaceCommittedPending(operation);
    }
  }

  return {
    resume: () => withAttachmentFileLock(files, resumeLocked),
    resumeLocked,
    assertNoPending,
    withCredentialWrite: (work) => withAttachmentFileLock(files, async () => {
      await assertNoPending();
      return work();
    }),
    prepare,
    attachSyncRuntime(next) { runtime = next; },
    finishLocked,
    clear(workspace?: WorkspaceInfo): Promise<void> {
      return withAttachmentFileLock(files, async () => {
        await assertNoPending();
        await recoverAttachmentRestoreLocked(driver, files);
        const recordCleanup = await prepare('clear');
        const now = clock.nowIso();
        const attachments = await beginAttachmentRestore(driver, files, new Map(), await files.listIds(), now, true);
        try {
          await driver.transaction(async (tx) => {
            const generation = await resetWorkspaceRowsInTx(tx, now);
            if (workspace) {
              await tx.execute('INSERT INTO meta (key, value) VALUES (?, ?)', ['workspace', JSON.stringify(workspace)]);
            }
            if (attachments) await markAttachmentRestoreCommitted(tx, attachments.restoreId, now);
            await recordCleanup(tx, generation);
          });
        } catch (error) {
          // 原生提交结果回传失败时，持久化待办才是是否已换库的依据。
          await assertNoPending();
          if (attachments) await recoverAttachmentRestoreLocked(driver, files);
          throw error;
        }
        await finishLocked('clear');
      });
    },
  };
}
