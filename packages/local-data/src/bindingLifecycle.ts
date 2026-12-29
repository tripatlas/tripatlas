import type { AttachmentFileStore, SyncCredentialScope, SyncCredentialStore, SyncPort, WorkspaceStore } from '@tripatlas/core';
import { SYNC_OFFLINE_UNBIND_NOTE } from '@tripatlas/core/sync';

import { collectAttachmentGarbage } from './attachmentGc.js';
import { readBinding, type BindingRow } from './boundSyncState.js';
import type { SqliteDriver, SqliteExecutor } from './driver.js';
import type { MaintenanceCoordinator } from './maintenance.js';
import { snapshotBootstrapInTx, type SyncSnapshotWrapper } from './snapshotBootstrap.js';
import type { DeviceBindingRegistryPort } from './spaceRegistry.js';
import { updateSyncRuntimeStateInTx, type SyncCoordinator } from './syncCoordinator.js';
import { SyncCoordinatorError, SyncPortError } from './syncErrors.js';
import type { SqliteWorkspaceReset } from './workspaceReset.js';

interface BindingOwner {
  readonly spaceId: string;
  readonly accountId: string | null;
  readonly libraryId: string | null;
  readonly generation: number;
  readonly serverUrl: string | null;
  readonly sessionVersion: number;
}

interface BindingLifecycleDeps {
  driver: SqliteDriver;
  maintenance: MaintenanceCoordinator;
  coordinator: SyncCoordinator;
  workspaceReset?: SqliteWorkspaceReset | undefined;
  bindingRegistry?: DeviceBindingRegistryPort | undefined;
  credentials: SyncCredentialStore;
  store: WorkspaceStore;
  files: AttachmentFileStore;
  spaceId: string;
  instanceId: string;
  now(): string;
  generateReplicaId(): string;
  accountId(): string | null;
  serverUrl(): string | null;
  resolveCredentialScope(): Promise<SyncCredentialScope | null>;
  releaseServerCredentials(scope: SyncCredentialScope): Promise<void>;
  clearAccount(): void;
}

/** 会话和落地都属于当前本地空间；维护闸门仍负责同步取消、等待和独占顺序。 */
export function createBindingLifecycle<Session>(deps: BindingLifecycleDeps) {
  const { driver, maintenance, workspaceReset, bindingRegistry, instanceId, spaceId } = deps;
  const sessions = new Map<string, { owner: BindingOwner; value: Session }>();
  let sessionVersion = 0;

  function ownerOf(binding: BindingRow | undefined): BindingOwner {
    return {
      spaceId,
      accountId: deps.accountId() ?? (binding?.state === 'bound' ? binding.account_id || null : null),
      libraryId: binding?.state === 'bound' ? binding.library_id : null,
      generation: Number(binding?.binding_generation ?? 0),
      serverUrl: deps.serverUrl(),
      sessionVersion,
    };
  }

  async function readOwner(): Promise<BindingOwner> {
    return ownerOf(await readBinding(driver));
  }

  function assertOwner(expected: BindingOwner, actual: BindingOwner): void {
    if (expected.spaceId !== actual.spaceId || expected.accountId !== actual.accountId ||
        expected.libraryId !== actual.libraryId || expected.generation !== actual.generation || expected.serverUrl !== actual.serverUrl ||
        expected.sessionVersion !== actual.sessionVersion) {
      throw new SyncPortError('PREVIEW_STALE', '空间绑定或账号已变化，请重新预览绑定');
    }
  }

  async function readSession(id: string): Promise<{ owner: BindingOwner; value: Session }> {
    const session = sessions.get(id);
    if (!session) throw new SyncPortError('BIND_SESSION_NOT_FOUND', '绑定会话不存在或已过期');
    const actual = await readOwner();
    if (sessions.get(id) !== session) throw new SyncPortError('BIND_SESSION_NOT_FOUND', '绑定会话不存在或已过期');
    try {
      assertOwner(session.owner, actual);
    } catch (error) {
      sessions.delete(id);
      throw error;
    }
    return session;
  }

  function clearIdentity(): void {
    clearBindSessions();
    deps.clearAccount();
  }

  function clearBindSessions(): void {
    sessionVersion += 1;
    sessions.clear();
  }

  function runBinding<T>(work: () => Promise<T>): Promise<T> {
    return maintenance.runExclusive('bind', async () => {
      await workspaceReset?.assertNoPending();
      return work();
    });
  }

  async function collectGarbage(): Promise<void> {
    try {
      await collectAttachmentGarbage({ driver, files: deps.files });
    } catch {
      // 提交后的附件回收不改变绑定结果；失败留待启动对账。
    }
  }

  async function assertNoOtherSpaceBinding(owner: BindingOwner): Promise<void> {
    if (!owner.accountId || !bindingRegistry) return;
    const conflict = await bindingRegistry.findConflict({ spaceId: owner.spaceId, instanceId, accountId: owner.accountId });
    if (conflict) {
      throw new SyncPortError(
        'ACCOUNT_BOUND_IN_OTHER_SPACE',
        '同一账号在此设备上已有其他处于绑定态的本地空间，请先解绑那个空间',
        { spaceId: conflict.spaceId, accountId: owner.accountId },
      );
    }
  }

  function checkBinding(existing: BindingRow | undefined, libraryId: string, accountId: string | null): void {
    if (existing?.state !== 'bound') return;
    if (existing.library_id && existing.library_id !== libraryId) {
      throw new SyncPortError('INVALID_STATE', '当前本地空间已绑定其他账号计划库，不能直接切换', {
        boundLibraryId: existing.library_id, nextLibraryId: libraryId,
      });
    }
    if (existing.account_id && accountId && existing.account_id !== accountId) {
      throw new SyncPortError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，不能直接用该凭证绑定', {
        boundAccountId: existing.account_id, nextAccountId: accountId,
      });
    }
  }

  async function commitBinding(input: {
    sessionId: string;
    owner: BindingOwner;
    libraryId: string;
    epoch: number;
    wrapper: SyncSnapshotWrapper;
  }): Promise<string[]> {
    const { sessionId, owner, libraryId, epoch, wrapper } = input;
    const preBinding = await readBinding(driver);
    assertOwner(owner, ownerOf(preBinding));
    checkBinding(preBinding, libraryId, owner.accountId);

    // 设备级占位先于本地事务；占位冲突不能留下已绑定的本地快照。
    let claimed = false;
    if (owner.accountId && bindingRegistry) {
      try {
        await bindingRegistry.claim({ spaceId: owner.spaceId, instanceId, accountId: owner.accountId, libraryId });
        claimed = true;
      } catch (error) {
        sessions.delete(sessionId);
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (code === 'ACCOUNT_BOUND_IN_OTHER_SPACE' || code === 'SPACE_BOUND_OTHER_ACCOUNT') {
          throw new SyncPortError('ACCOUNT_BOUND_IN_OTHER_SPACE', error instanceof Error ? error.message : '账号已绑定其他本地空间', { code });
        }
        throw error;
      }
    }

    const now = deps.now();
    let changedPlanIds: string[];
    try {
      changedPlanIds = await driver.transaction(async (tx) => {
        const existing = await readBinding(tx);
        assertOwner(owner, ownerOf(existing));
        checkBinding(existing, libraryId, owner.accountId);
        const generation = owner.generation + 1;
        const existingBound = existing?.state === 'bound';
        const replicaId = existingBound && existing.library_id === libraryId && existing.replica_id
          ? existing.replica_id : deps.generateReplicaId();
        if (!existingBound) {
          for (const table of [
            'sync_outbox', 'sync_ack_receipts', 'sync_applied_ops', 'sync_conflicts', 'sync_blob_cache',
            'sync_snapshot_meta', 'sync_merge_state', 'sync_cursor', 'sync_replica', 'sync_member_links',
          ]) {
            await tx.execute(`DELETE FROM ${table}`);
          }
        }
        await tx.execute(
          `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
             replica_id, bound_at, updated_at, read_only)
           VALUES (1, 'bound', ?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(id) DO UPDATE SET state = 'bound', library_id = excluded.library_id,
             account_id = excluded.account_id, instance_id = excluded.instance_id, epoch = excluded.epoch,
             binding_generation = excluded.binding_generation, replica_id = excluded.replica_id,
             bound_at = excluded.bound_at, updated_at = excluded.updated_at, read_only = 0`,
          [libraryId, owner.accountId ?? existing?.account_id ?? null, instanceId, epoch, generation, replicaId, existing?.bound_at ?? now, now],
        );
        const bootstrapped = await snapshotBootstrapInTx(tx, { wrapper, passGeneration: generation, now });
        await updateSyncRuntimeStateInTx(tx, {
          state: 'idle', reasonCode: null, attemptCount: 0, retryAfterAt: null, lastAttemptAt: now,
          lastSuccessAt: now, lastErrorCode: null, lastErrorAt: null,
        }, now);
        return bootstrapped.changedPlanIds;
      });
    } catch (error) {
      // 只撤回此次新占位；已绑定空间保留原占位。
      if (claimed && preBinding?.state !== 'bound' && bindingRegistry) {
        await bindingRegistry.release(owner.spaceId).catch(() => undefined);
      }
      if (error instanceof SyncCoordinatorError) {
        throw new SyncPortError('INVALID_STATE', `绑定后快照引导失败：${error.message}`, { code: error.code });
      }
      throw error;
    }
    sessions.delete(sessionId);
    await collectGarbage();
    return changedPlanIds;
  }

  async function countPendingOutbox(): Promise<number> {
    const rows = await driver.query<{ total: number }>("SELECT COUNT(*) AS total FROM sync_outbox WHERE state = 'pending'");
    return Number(rows[0]?.total ?? 0);
  }

  async function clearLocalBinding(scope: SyncCredentialScope | null): Promise<void> {
    await collectGarbage();
    if (scope) await deps.credentials.clearSyncCredentials(scope);
    await bindingRegistry?.release(spaceId);
    clearIdentity();
  }

  const unbind: SyncPort['unbind'] = async (input) => {
    if (input.mode === 'offline_clear_pending') {
      // 离线仅说明未发操作的去向，二次确认前不写入。
      return {
        mode: 'offline_clear_pending', clearedPendingOps: await countPendingOutbox(),
        localDataRetained: true, remoteLibraryRetained: true, note: SYNC_OFFLINE_UNBIND_NOTE,
      };
    }
    const pending = await maintenance.runExclusive('unbind', async () => {
      const count = await countPendingOutbox();
      const scope = await deps.resolveCredentialScope();
      if (scope) await deps.releaseServerCredentials(scope);
      await deps.coordinator.resetSyncScope({ reason: 'unbind' });
      // 独立空间仍用本地 owner 通过成员和权限判定。
      await driver.transaction(async (tx) => {
        await tx.execute(`UPDATE plans SET owner_user_id = 'local-owner' WHERE owner_user_id <> 'local-owner' OR owner_user_id IS NULL`);
        await tx.execute(`UPDATE plan_member_accounts SET user_id = NULL, contact_type = 'none', contact_value = NULL`);
      });
      await clearLocalBinding(scope);
      return count;
    });
    return { mode: 'online', clearedPendingOps: pending, localDataRetained: true, remoteLibraryRetained: true, note: null };
  };

  async function prepareSyncCredentialCleanup(): Promise<() => Promise<void>> {
    const scope = await deps.resolveCredentialScope();
    let completed = false;
    return async () => {
      if (completed) return;
      try {
        if (scope) {
          await deps.releaseServerCredentials(scope);
          await deps.credentials.clearSyncCredentials(scope);
        }
        completed = true;
      } finally {
        clearIdentity();
      }
    };
  }

  async function writeRemovedCopyState(tx: SqliteExecutor, generation: number, now: string): Promise<void> {
    await tx.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)
       ON CONFLICT(id) DO UPDATE SET state = 'unbound', library_id = NULL, account_id = NULL,
         instance_id = NULL, epoch = NULL, binding_generation = excluded.binding_generation,
         replica_id = NULL, bound_at = NULL, read_only = 0, updated_at = excluded.updated_at`,
      [generation, now],
    );
    await updateSyncRuntimeStateInTx(tx, {
      state: 'unbound', reasonCode: 'remove_local_copy', attemptCount: 0, retryAfterAt: null,
      lastAttemptAt: null, lastErrorCode: null, lastErrorAt: null,
    }, now);
  }

  const removeLocalCopy: SyncPort['removeLocalCopy'] = async (input) => {
    if (!input.confirmed) throw new SyncPortError('CONFIRM_REQUIRED', '移除本机副本需要显式确认');
    await maintenance.runExclusive('clear', async () => {
      // 清库修改绑定行，凭证作用域和旧代次必须在其之前捕获。
      const scope = await deps.resolveCredentialScope();
      if (scope) await deps.releaseServerCredentials(scope);
      const { generation } = await readOwner();
      await deps.store.clearAll();
      const now = deps.now();
      await driver.transaction((tx) => writeRemovedCopyState(tx, generation + 1, now));
      await clearLocalBinding(scope);
    });
  };

  return {
    clearBindSessions,
    runBinding,
    cancelBinding: <T>(work: () => Promise<T>) => maintenance.runExclusive('bind', work),
    readOwner,
    async checkSessionOwner(owner: BindingOwner): Promise<void> {
      assertOwner(owner, await readOwner());
    },
    readSession,
    async saveSession(id: string, owner: BindingOwner, value: Session): Promise<void> {
      assertOwner(owner, await readOwner());
      sessions.set(id, { owner, value });
    },
    deleteSession: (id: string) => sessions.delete(id),
    clearIdentity,
    assertNoOtherSpaceBinding,
    commitBinding,
    unbind,
    prepareSyncCredentialCleanup,
    removeLocalCopy,
  };
}
