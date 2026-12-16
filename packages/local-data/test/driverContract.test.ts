import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runDriverContract } from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite driver contract (node:sqlite)', () => {
  it('passes every contract check including VACUUM INTO backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-contract-'));
    tempDirs.push(dir);
    const primaryPath = join(dir, 'primary.db');
    const backupPath = join(dir, 'backup.db');

    const report = await runDriverContract({
      driverName: 'node:sqlite',
      driver: createNodeSqliteDriver(primaryPath),
      backup: {
        path: backupPath,
        openBackup: async () => createNodeSqliteDriver(backupPath, 'node:sqlite-backup'),
      },
    });

    const failed = report.checks.filter((item) => !item.passed);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(report.checks.map((item) => item.name)).toEqual([
      'open_and_version',
      'reset_state',
      'migrate_to_latest',
      'migrate_idempotent',
      'parameterized_crud',
      'transaction_commit',
      'transaction_rollback',
      'migration_failure_keeps_data',
      'batch_insert_10000',
      'snapshot_vacuum_into',
    ]);
    expect(report.checks.find((item) => item.name === 'batch_insert_10000')?.detail).toContain('10000');
  });
});
