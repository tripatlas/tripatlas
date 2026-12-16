import { describe, expect, it } from 'vitest';

import { AppError, createProbeService, type ProbeRecord, type ProbeStore } from '../src/index.js';

function createMemoryStore(): ProbeStore & { rows: ProbeRecord[] } {
  const rows: ProbeRecord[] = [];
  return {
    rows,
    async insert(record) {
      rows.push(record);
    },
    async list() {
      return [...rows];
    },
    async count() {
      return rows.length;
    },
  };
}

describe('probe service', () => {
  it('trims input and persists a record with injected id and time', async () => {
    const store = createMemoryStore();
    const service = createProbeService({
      store,
      clock: { nowIso: () => '2026-01-01T00:00:00.000Z' },
      ids: { newId: () => 'id-1' },
    });

    const record = await service.append('  hello  ');

    expect(record).toEqual({ id: 'id-1', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(await service.list()).toEqual([record]);
    expect(await service.count()).toBe(1);
  });

  it('rejects blank input with a validation error', async () => {
    const store = createMemoryStore();
    const service = createProbeService({
      store,
      clock: { nowIso: () => '2026-01-01T00:00:00.000Z' },
      ids: { newId: () => 'id-1' },
    });

    await expect(service.append('   ')).rejects.toBeInstanceOf(AppError);
    expect(store.rows).toHaveLength(0);
  });
});
