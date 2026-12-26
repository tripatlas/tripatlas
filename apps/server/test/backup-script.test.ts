/**
 * `docker/backup.sh` 行为测试：脚本显式设置 umask 077，
 * 不依赖宿主机/容器默认 umask 即创建 0700 备份目录并让备份进程继承收紧后的 umask。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docker/backup.sh');

const shProbe = spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' });
const CAN_RUN_POSIX_SH = !shProbe.error && shProbe.status === 0;

describe('docker/backup.sh 权限', () => {
  it.skipIf(!CAN_RUN_POSIX_SH)('umask 077：备份目录 0700、子进程创建的文件 0600', () => {
    const root = mkdtempSync(join(tmpdir(), 'tripatlas-backup-script-'));
    try {
      const backupDir = join(root, 'backups');
      const dataDir = join(root, 'data');
      const fakeCli = join(root, 'fake-cli.mjs');
      writeFileSync(
        fakeCli,
        `import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.BACKUP_DIR;
const file = join(dir, 'probe.txt');
writeFileSync(file, 'probe');
process.stdout.write(JSON.stringify({
  umask: process.umask().toString(8),
  dirMode: statSync(dir).mode & 0o777,
  fileMode: statSync(file).mode & 0o777,
}));
`,
      );
      const result = spawnSync('sh', [scriptPath], {
        encoding: 'utf8',
        env: { ...process.env, BACKUP_CLI: fakeCli, BACKUP_DIR: backupDir, DATA_DIR: dataDir },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const probe = JSON.parse(result.stdout) as { umask: string; dirMode: number; fileMode: number };
      expect(probe.umask).toBe((0o077).toString(8));
      expect(probe.dirMode).toBe(0o700);
      expect(probe.fileMode).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
