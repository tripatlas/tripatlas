import type { ProbeRecord, ProbeStore } from '@tripatlas/core';

import type { SqliteExecutor } from './driver.js';

export function createSqliteProbeStore(executor: SqliteExecutor): ProbeStore {
  return {
    async insert(record: ProbeRecord): Promise<void> {
      await executor.execute(
        'INSERT INTO probe_records (id, text, created_at) VALUES (?, ?, ?)',
        [record.id, record.text, record.createdAt],
      );
    },
    async list(): Promise<ProbeRecord[]> {
      const rows = await executor.query<{ id: string; text: string; created_at: string }>(
        'SELECT id, text, created_at FROM probe_records ORDER BY created_at ASC, id ASC',
      );
      return rows.map((row) => ({
        id: String(row.id),
        text: String(row.text),
        createdAt: String(row.created_at),
      }));
    },
    async count(): Promise<number> {
      const rows = await executor.query<{ n: number }>('SELECT COUNT(*) AS n FROM probe_records');
      return Number(rows[0]?.n ?? 0);
    },
  };
}
