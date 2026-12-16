import { registerPlugin } from '@capacitor/core';

import type { SecretStore } from '@tripatlas/core';

interface SecureStorePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

/** 原生 Android Keystore + AES-GCM 加密存储插件（见 TriAtlasSecurePlugin.java）。 */
const SecureStoreNative = registerPlugin<SecureStorePlugin>('TriAtlasSecure');

export function createNativeSecretStore(): SecretStore {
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
  };
}
