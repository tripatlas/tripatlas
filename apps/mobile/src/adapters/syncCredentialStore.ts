import type {
  SyncCredentialScope,
  SyncCredentialStore,
  SyncDeviceCredentialRecord,
  SyncSessionRecord,
} from '@tripatlas/core';

import {
  SYNC_CREDENTIAL_PREFIX,
  clearSyncCredentials,
  syncCredentialNamespace,
  type NativeSecretStore,
} from './secureStore.js';

const DEVICE_KEY = 'device';
const SESSION_KEY = 'session';

export interface MobileSyncCredentialStore extends SyncCredentialStore {
  /**
   * 解析当前实例（可限定当前本地空间）下最近签发的活动设备凭证，供原生同步传输按 `auth: 'device'` 附加请求头。
   * 仅返回 token；不暴露给 UI、日志或业务数据库。无活动凭证时返回 null。
   */
  readActiveDeviceToken(instanceId: string, spaceId?: string): Promise<string | null>;
}

function parseRecord(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseDevice(scope: SyncCredentialScope, text: string | null): SyncDeviceCredentialRecord | null {
  const record = parseRecord(text);
  if (!record) return null;
  const deviceId = stringField(record, 'deviceId');
  const token = stringField(record, 'token');
  const label = stringField(record, 'label');
  const issuedAt = stringField(record, 'issuedAt');
  const state = record['state'];
  if (
    !deviceId ||
    !token ||
    !label ||
    !issuedAt ||
    (state !== 'active' && state !== 'revoked' && state !== 'missing')
  ) {
    return null;
  }
  const revokedAt = record['revokedAt'];
  return {
    scope,
    deviceId,
    token,
    label,
    issuedAt,
    state,
    ...(typeof revokedAt === 'string' ? { revokedAt } : {}),
  };
}

function parseSession(scope: SyncCredentialScope, text: string | null): SyncSessionRecord | null {
  const record = parseRecord(text);
  if (!record) return null;
  const sessionToken = stringField(record, 'sessionToken');
  const accountId = stringField(record, 'accountId');
  const issuedAt = stringField(record, 'issuedAt');
  if (!sessionToken || !accountId || !issuedAt) return null;
  const expiresAt = record['expiresAt'];
  return {
    scope,
    sessionToken,
    accountId,
    issuedAt,
    ...(typeof expiresAt === 'string' || expiresAt === null ? { expiresAt } : {}),
  };
}

/**
 * 基于原生安全存储的同步凭证实现。
 *
 * 键空间：`sync:<encodeURIComponent(instanceId)>:<encodeURIComponent(accountId)>:(device|session)`，
 * 与 `ai.*` 等本地配置键隔离；清理只删除 `sync:` 前缀，不影响 AI Key。
 */
export function createMobileSyncCredentialStore(store: NativeSecretStore): MobileSyncCredentialStore {
  function deviceKey(scope: SyncCredentialScope): string {
    return `${syncCredentialNamespace(scope)}${DEVICE_KEY}`;
  }

  function sessionKey(scope: SyncCredentialScope): string {
    return `${syncCredentialNamespace(scope)}${SESSION_KEY}`;
  }

  return {
    async read(scope) {
      const text = await store.get(deviceKey(scope));
      return parseDevice(scope, text);
    },

    async write(record) {
      const { scope, ...rest } = record;
      await store.set(deviceKey(scope), JSON.stringify(rest));
    },

    async markRevoked({ scope, revokedAt }) {
      const current = await this.read(scope);
      if (!current) return;
      await this.write({ ...current, state: 'revoked', revokedAt });
    },

    async readSession(scope) {
      const text = await store.get(sessionKey(scope));
      return parseSession(scope, text);
    },

    async writeSession(record) {
      const { scope, ...rest } = record;
      await store.set(sessionKey(scope), JSON.stringify(rest));
    },

    async clearSyncCredentials(scope) {
      return clearSyncCredentials(store, scope);
    },

    async readActiveDeviceToken(instanceId, spaceId) {
      const trimmed = String(instanceId ?? '').trim();
      const trimmedSpace = String(spaceId ?? '').trim();
      if (!trimmed) return null;
      const encodedInstance = encodeURIComponent(trimmed);
      const prefix = trimmedSpace
        ? `${SYNC_CREDENTIAL_PREFIX}${encodedInstance}:${encodeURIComponent(trimmedSpace)}:`
        : `${SYNC_CREDENTIAL_PREFIX}${encodedInstance}:`;
      const keys = await store.listKeys();
      let best: { token: string; issuedAt: string } | null = null;
      for (const key of keys) {
        if (!key.startsWith(prefix) || !key.endsWith(`:${DEVICE_KEY}`)) continue;
        const remainder = key.slice(prefix.length);
        // 默认空间（无 spaceId 命名空间）不得误读带空间段的键。
        if (!trimmedSpace && remainder.split(':').length !== 2) continue;
        const record = parseRecord(await store.get(key));
        if (!record || record['state'] !== 'active') continue;
        const token = stringField(record, 'token');
        const issuedAt = stringField(record, 'issuedAt');
        if (!token || !issuedAt) continue;
        if (!best || issuedAt > best.issuedAt) best = { token, issuedAt };
      }
      return best?.token ?? null;
    },
  };
}
