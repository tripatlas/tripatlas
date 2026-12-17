import { registerPlugin } from '@capacitor/core';

import type { SecretStore } from '@tripatlas/core';

interface SecureStorePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  keys(): Promise<{ keys: string[] }>;
}

/** 原生 Android Keystore + AES-GCM 加密存储插件（见 TriAtlasSecurePlugin.java）。 */
const SecureStoreNative = registerPlugin<SecureStorePlugin>('TriAtlasSecure');

export interface NativeSecretStore extends SecretStore {
  /** 列出当前实例安全存储中的所有键（用于按命名空间清理同步凭证，不影响 AI Key）。 */
  listKeys(): Promise<string[]>;
}

export function createNativeSecretStore(): NativeSecretStore {
  return {
    async get(key: string): Promise<string | null> {
      const result = await SecureStoreNative.get({ key });
      return result.value ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      await SecureStoreNative.set({ key, value });
    },
    async remove(key: string): Promise<void> {
      await SecureStoreNative.remove({ key });
    },
    async listKeys(): Promise<string[]> {
      const result = await SecureStoreNative.keys();
      return Array.isArray(result.keys) ? result.keys : [];
    },
  };
}

/** 同步凭证前缀：与 AI 配置键（`ai.*`）隔离，退出 / 解绑只清理该前缀。 */
export const SYNC_CREDENTIAL_PREFIX = 'sync:';

export interface SyncCredentialScope {
  instanceId: string;
  accountId: string;
}

/** 实例 + 账号命名空间：`sync:<instanceId>:<accountId>:<key>`（对两段做 URI 编码避免分隔符冲突）。 */
export function syncCredentialNamespace(scope: SyncCredentialScope): string {
  const instanceId = String(scope.instanceId ?? '').trim();
  const accountId = String(scope.accountId ?? '').trim();
  if (!instanceId || !accountId) {
    throw new Error('同步凭证命名空间需要非空的实例 ID 与账号 ID');
  }
  return `${SYNC_CREDENTIAL_PREFIX}${encodeURIComponent(instanceId)}:${encodeURIComponent(accountId)}:`;
}

/** 将任意 SecretStore 包装成带固定命名空间前缀的存储（实例/账号隔离）。 */
export function createScopedSecretStore(base: SecretStore, namespace: string): SecretStore {
  if (!namespace || !namespace.endsWith(':')) {
    throw new Error('凭证命名空间必须以冒号结尾');
  }
  return {
    async get(key: string): Promise<string | null> {
      return base.get(`${namespace}${key}`);
    },
    async set(key: string, value: string): Promise<void> {
      await base.set(`${namespace}${key}`, value);
    },
    async remove(key: string): Promise<void> {
      await base.remove(`${namespace}${key}`);
    },
  };
}

/**
 * 清理同步凭证：指定 scope 时只删除该实例+账号命名空间下的键；不传时删除全部 `sync:` 前缀键。
 * 绝不触碰 `ai.*` 等本地业务键（AI Key 不因退出登录或解绑丢失）。
 */
export async function clearSyncCredentials(
  store: NativeSecretStore,
  scope?: SyncCredentialScope,
): Promise<number> {
  const prefix = scope ? syncCredentialNamespace(scope) : SYNC_CREDENTIAL_PREFIX;
  const keys = await store.listKeys();
  let removed = 0;
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    await store.remove(key);
    removed += 1;
  }
  return removed;
}
