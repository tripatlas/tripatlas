import { createCapabilityProfile, createProbeService, type AppServices } from '@tripatlas/core';

import { createMemoryProbeStore } from './adapters/memoryProbeStore.js';

export function createWebServices(): AppServices {
  const probe = createProbeService({
    store: createMemoryProbeStore(),
    clock: { nowIso: () => new Date().toISOString() },
    ids: { newId: () => crypto.randomUUID() },
  });
  return {
    capabilities: createCapabilityProfile('cloud'),
    probe,
  };
}
