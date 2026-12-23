import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { AiConfigRecord } from '@tripatlas/core';

import { createSqliteWorkspaceStore, LOCAL_MIGRATIONS, migrate } from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    await driver.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-ai-config-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  return { driver, store: createSqliteWorkspaceStore(driver) };
}

function record(overrides: Partial<AiConfigRecord> = {}): AiConfigRecord {
  return {
    id: 'aiconf-local-1',
    name: '配置 1',
    enabled: true,
    protocol: 'openai_chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'deepseek-v4.1-flash',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    reasoningEffort: 'provider_default',
    maxTokensMode: 'auto',
    maxTokens: null,
    timeoutMode: 'auto',
    timeoutSeconds: null,
    ...overrides,
  };
}

describe('local AI config reasoning effort', () => {
  it('preserves catalog tokens beyond the built-in tier names and falls back only on invalid syntax', async () => {
    const { driver, store } = await setup();
    const initial = record({ reasoningEffort: 'xhigh' });
    await store.ai.createConfig(initial);
    expect((await store.ai.getConfig())?.reasoningEffort).toBe('xhigh');

    await store.ai.updateConfig(record({ reasoningEffort: 'max', updatedAt: '2026-01-02T00:00:00.000Z' }));
    expect((await store.ai.getConfigById(initial.id))?.reasoningEffort).toBe('max');

    await store.ai.updateConfig(record({ reasoningEffort: 'catalog-tier-2' }));
    expect((await store.ai.getConfigById(initial.id))?.reasoningEffort).toBe('catalog-tier-2');

    await driver.execute('UPDATE ai_configs SET reasoning_effort = ? WHERE id = ?', ['invalid tier', initial.id]);
    expect((await store.ai.getConfigById(initial.id))?.reasoningEffort).toBe('provider_default');
  });
});
