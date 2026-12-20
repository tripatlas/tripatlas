/**
 * 历史数据清理：只面向 SQLite 本地部署，并在删除前做路径安全校验。
 *
 * 清理规则与部署约定一致：
 * - DATA_DIR 下保留 `secrets`，其余内容（数据库、上传、锁/控制文件等）全部删除；
 * - BACKUP_DIR 下内容全部删除；
 * - SQLite 主库及其 -wal/-shm/-journal 兄弟文件一并删除（兼容自定义 file: 路径）。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

function canonicalize(filePath) {
  let current = path.resolve(filePath);
  const suffix = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = realpathSync.native(current);
  } catch {
    /* 路径在检查瞬间消失时退回解析后的路径 */
  }
  return path.resolve(real, ...suffix);
}

function compareKey(filePath) {
  const resolved = canonicalize(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrAncestorByKey(candidate, target) {
  const rel = path.relative(candidate, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 判断 candidate 是否为 target 的同一目录或其上级目录。
 *
 * @param {string} candidate 候选目录/文件。
 * @param {string} target 目标目录/文件。
 */
export function isSameOrAncestor(candidate, target) {
  return isSameOrAncestorByKey(compareKey(candidate), compareKey(target));
}

function isInside(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertSafeDirectory(dir, label, { repoRoot, serverDir, allowedRepoDirs = [] }) {
  const resolved = path.resolve(dir);
  if (path.parse(resolved).root === resolved) {
    throw new Error(`${label} 不能指向文件系统根目录：${resolved}`);
  }
  const key = compareKey(resolved);
  const repoKey = compareKey(repoRoot);
  const serverKey = compareKey(serverDir);
  if (isSameOrAncestorByKey(key, repoKey) || isSameOrAncestorByKey(key, serverKey)) {
    throw new Error(`${label} 不能指向仓库目录、服务端目录或其上级目录：${resolved}`);
  }
  if (isInside(key, repoKey) || key === repoKey) {
    const allowed = allowedRepoDirs.some((candidate) => {
      const candidateKey = compareKey(candidate);
      return key === candidateKey || isInside(key, candidateKey);
    });
    if (!allowed) {
      throw new Error(`${label} 位于仓库内且不在允许的数据目录内，拒绝清理：${resolved}`);
    }
  }
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new Error(`${label} 已存在但不是目录：${resolved}`);
  }
  return resolved;
}

/**
 * 在真正删除任何文件前校验所有危险路径。
 *
 * @param {{ repoRoot: string, serverDir: string, dataDir: string, backupDir: string, sqliteFile: string | null }} targets
 * @returns {{ dataDir: string, backupDir: string, sqliteFile: string | null }} 规范化后的清理目标。
 */
export function assertSafeClearTargets({ repoRoot, serverDir, dataDir, backupDir, sqliteFile }) {
  const safeRepoRoot = path.resolve(repoRoot);
  const safeServerDir = path.resolve(serverDir);

  const safeDataDir = assertSafeDirectory(dataDir, 'DATA_DIR', {
    repoRoot: safeRepoRoot,
    serverDir: safeServerDir,
    allowedRepoDirs: [path.join(safeServerDir, 'data')],
  });
  const safeBackupDir = assertSafeDirectory(backupDir, 'BACKUP_DIR', {
    repoRoot: safeRepoRoot,
    serverDir: safeServerDir,
    allowedRepoDirs: [path.join(safeServerDir, 'backups'), path.join(safeServerDir, 'data'), safeDataDir],
  });

  const secretsDir = path.join(safeDataDir, 'secrets');
  if (isSameOrAncestor(safeBackupDir, secretsDir)) {
    throw new Error(`BACKUP_DIR 不能指向 DATA_DIR/secrets 或其上级目录：${safeBackupDir}`);
  }

  let safeSqliteFile = null;
  if (sqliteFile) {
    safeSqliteFile = path.resolve(sqliteFile);
    const dbKey = compareKey(safeSqliteFile);
    const repoKey = compareKey(safeRepoRoot);
    const serverKey = compareKey(safeServerDir);
    if (isSameOrAncestorByKey(dbKey, repoKey) || isSameOrAncestorByKey(dbKey, serverKey)) {
      throw new Error(`SQLite 数据库路径不能指向仓库目录、服务端目录或其上级目录：${safeSqliteFile}`);
    }
    if (isInside(dbKey, repoKey) && !isInside(dbKey, compareKey(safeDataDir))) {
      throw new Error(`SQLite 数据库位于仓库内但不在 DATA_DIR 下，拒绝清理：${safeSqliteFile}`);
    }
    if (isSameOrAncestorByKey(compareKey(secretsDir), dbKey)) {
      throw new Error(`SQLite 数据库不能位于 DATA_DIR/secrets 内：${safeSqliteFile}`);
    }
    for (const file of [
      safeSqliteFile,
      `${safeSqliteFile}-wal`,
      `${safeSqliteFile}-shm`,
      `${safeSqliteFile}-journal`,
    ]) {
      if (existsSync(file)) {
        const stat = lstatSync(file);
        const isDirectory = stat.isSymbolicLink() ? statSync(file).isDirectory() : stat.isDirectory();
        if (isDirectory) {
          throw new Error(`待清理的 SQLite 文件路径是目录：${file}`);
        }
      }
    }
  }

  return { dataDir: safeDataDir, backupDir: safeBackupDir, sqliteFile: safeSqliteFile };
}

/**
 * 执行清理（调用前必须已完成旧服务停止，并通过 assertSafeClearTargets）。
 *
 * @param {{ dataDir: string, backupDir: string, sqliteFile: string | null }} targets
 * @returns {{ deletedDataEntries: number, deletedBackupEntries: number, keptSecrets: boolean }} 清理摘要。
 */
export function clearHistoricalData({ dataDir, backupDir, sqliteFile }) {
  mkdirSync(dataDir, { recursive: true });
  let deletedDataEntries = 0;
  for (const entry of readdirSync(dataDir)) {
    if (entry === 'secrets') continue;
    rmSync(path.join(dataDir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    deletedDataEntries += 1;
  }

  mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  let deletedBackupEntries = 0;
  for (const entry of readdirSync(backupDir)) {
    rmSync(path.join(backupDir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    deletedBackupEntries += 1;
  }

  if (sqliteFile) {
    for (const file of [
      sqliteFile,
      `${sqliteFile}-wal`,
      `${sqliteFile}-shm`,
      `${sqliteFile}-journal`,
    ]) {
      rmSync(file, { force: true });
    }
  }

  return {
    deletedDataEntries,
    deletedBackupEntries,
    keptSecrets: existsSync(path.join(dataDir, 'secrets')),
  };
}
