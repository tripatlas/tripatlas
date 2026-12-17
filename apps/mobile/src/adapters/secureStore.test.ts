import { describe, expect, it } from 'vitest';

import type { NativeSecretStore } from './secureStore.js';
import {
  clearSyncCredentials,
  createScopedSecretStore,
  syncCredentialNamespace,
  SYNC_CREDENTIAL_PREFIX,
} from './secureStore.js';

function memoryNativeStore(): NativeSecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
    async listKeys() { return [...values.keys()]; },
  };
}

describe('TriAtlasSecure namespaced credentials', () => {
  it('isolates sync credentials by instance + account and never removes AI keys', async () => {
    const store = memoryNativeStore();
    await store.set('ai.apiKey', 'sk-ai-key');
    const namespace = syncCredentialNamespace({ instanceId: 'inst/1', accountId: 'user-1' });
    expect(namespace).toBe(`${SYNC_CREDENTIAL_PREFIX}inst%2F1:user-1:`);
    const scoped = createScopedSecretStore(store, namespace);
    const otherScoped = createScopedSecretStore(
      store,
      syncCredentialNamespace({ instanceId: 'inst/1', accountId: 'user-2' }),
    );
    await scoped.set('deviceCredential', 'cred-a');
    await scoped.set('cursor', '42');
    await otherScoped.set('deviceCredential', 'cred-b');

    const removed = await clearSyncCredentials(store, { instanceId: 'inst/1', accountId: 'user-1' });
    expect(removed).toBe(2);
    expect(await scoped.get('deviceCredential')).toBeNull();
    expect(await otherScoped.get('deviceCredential')).toBe('cred-b');
    expect(await store.get('ai.apiKey')).toBe('sk-ai-key');
  });

  it('clearSyncCredentials without scope clears all sync keys only', async () => {
    const store = memoryNativeStore();
    await store.set('ai.apiKey', 'sk-ai-key');
    await createScopedSecretStore(store, 'sync:i:a:').set('token', 't1');
    await createScopedSecretStore(store, 'sync:i:b:').set('token', 't2');
    expect(await clearSyncCredentials(store)).toBe(2);
    expect([...store.values.keys()]).toEqual(['ai.apiKey']);
  });

  it('rejects invalid namespaces and scope IDs', () => {
    expect(() => syncCredentialNamespace({ instanceId: '', accountId: 'a' })).toThrow();
    expect(() => syncCredentialNamespace({ instanceId: 'i', accountId: ' ' })).toThrow();
    const store = memoryNativeStore();
    expect(() => createScopedSecretStore(store, 'no-trailing-colon')).toThrow();
  });
});
