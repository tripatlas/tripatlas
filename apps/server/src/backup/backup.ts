/**
 * 服务端一致性备份与备份校验。
 *
 * 一次备份是一个目录（`BACKUP_DIR/trip-<UTC 时间戳>/`），包含：
 * - 数据库一致性副本（SQLite 用 `VACUUM INTO`；PostgreSQL 用 `pg_dump -Fc`）；
 * - `uploads/`（票据 / blob 文件）与 `secrets/`（服务端密钥文件）；
 * - `instance-control.json`（实例控制元数据，存在时）；
 * - `manifest.json`：记录以上每个文件的相对路径、大小与 SHA-256，以及实例身份快照。
 *
 * 备份先写入临时目录并经 `verifyServerBackup` 校验（缺失、大小/哈希、SQLite 完整性）
 * 后才原子改名为正式目录；校验失败会清理临时目录并抛错。
 *
 * 备份目录显式收紧为 0700、备份文件为 0600（不依赖进程 umask）；PostgreSQL 口令经
 * `PGPASSWORD` 环境变量传给 `pg_dump`，不出现在命令行参数中。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

import type { DriverName } from '../db/driver/types.js';
import { readInstanceControlLenient } from '../instance/identity.js';

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');

/** 备份格式标识。 */
export const SERVER_BACKUP_FORMAT = 'tripatlas-server-backup';
/** 备份格式版本。 */
export const SERVER_BACKUP_FORMAT_VERSION = 1;
/** 清单文件名。 */
export const SERVER_BACKUP_MANIFEST = 'manifest.json';

const SQLITE_BACKUP_DB = 'database.db';
const POSTGRES_BACKUP_DUMP = 'database.dump';
/** 备份目录权限：仅所有者可读写/进入。 */
const BACKUP_DIR_MODE = 0o700;
/** 备份文件权限：仅所有者可读写。 */
const BACKUP_FILE_MODE = 0o600;

/** 备份错误码。 */
export type ServerBackupErrorCode = 'BACKUP_FAILED' | 'BACKUP_INVALID' | 'BACKUP_VERIFY_FAILED';

/** 备份错误。 */
export class ServerBackupError extends Error {
  readonly code: ServerBackupErrorCode;

  constructor(code: ServerBackupErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'ServerBackupError';
    this.code = code;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** 清单中的单个附带文件条目。 */
export interface ServerBackupFileEntry {
  kind: 'upload' | 'secret' | 'control';
  /** 相对于备份目录的 POSIX 路径。 */
  path: string;
  size: number;
  sha256: string;
}

/** 备份清单。 */
export interface ServerBackupManifest {
  format: typeof SERVER_BACKUP_FORMAT;
  formatVersion: typeof SERVER_BACKUP_FORMAT_VERSION;
  createdAt: string;
  driver: DriverName;
  database: {
    /** `database.db`（SQLite）或 `database.dump`（PostgreSQL）。 */
    path: string;
    size: number;
    sha256: string;
  };
  identity: {
    instanceId: string | null;
    epoch: number | null;
  };
  directories: {
    uploads: boolean;
    secrets: boolean;
  };
  files: ServerBackupFileEntry[];
}

/** 校验通过的备份。 */
export interface VerifiedServerBackup {
  backupDir: string;
  manifest: ServerBackupManifest;
}

/** 创建备份选项。 */
export interface CreateServerBackupOptions {
  databaseUrl: string;
  dataDir: string;
  backupDir: string;
  ssl?: boolean;
  /** 备份时间（默认当前时间；测试可注入固定值）。 */
  now?: Date;
  /** 显式指定实例身份（缺省从控制文件读取）。 */
  instanceId?: string | null;
  epoch?: number | null;
  /** 环境变量（用于可选覆盖 pg_dump 路径并决定 ssl 默认值；默认 process.env）。 */
  env?: NodeJS.ProcessEnv;
}

/** 备份创建结果。 */
export interface CreateServerBackupResult extends VerifiedServerBackup {
  backupName: string;
}

/** 判断驱动类型。 */
function driverFromUrl(url: string): DriverName {
  if (url.startsWith('file:')) return 'sqlite';
  if (url.startsWith('postgres:') || url.startsWith('postgresql:')) return 'postgres';
  throw new ServerBackupError('BACKUP_FAILED', `不支持的 DATABASE_URL scheme：${url.slice(0, 12)}…`);
}

/** 异步计算文件 SHA-256（流式，避免大文件整块读入内存）。 */
export async function sha256File(path: string): Promise<string> {
  const { createReadStream } = await import('node:fs');
  return new Promise<string>((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

/** 递归列出目录下所有文件（返回 POSIX 相对路径，升序）。 */
function listFilesRecursive(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/** 收集备份目录中某一子目录的文件条目。 */
async function collectEntries(
  tempDir: string,
  kind: 'upload' | 'secret',
  dirName: 'uploads' | 'secrets',
): Promise<ServerBackupFileEntry[]> {
  const root = join(tempDir, dirName);
  const files = listFilesRecursive(root);
  const entries: ServerBackupFileEntry[] = [];
  for (const rel of files) {
    const abs = join(root, ...rel.split('/'));
    const stat = statSync(abs);
    entries.push({
      kind,
      path: `${dirName}/${rel}`,
      size: stat.size,
      sha256: await sha256File(abs),
    });
  }
  return entries;
}

/** 生成 UTC 时间戳（`YYYYMMDDTHHMMSSZ`）。 */
function utcStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** 选择不冲突的备份目录名。 */
function allocateBackupName(backupDir: string, stamp: string): string {
  let name = `trip-${stamp}`;
  let suffix = 1;
  while (existsSync(join(backupDir, name))) {
    name = `trip-${stamp}-${suffix}`;
    suffix += 1;
  }
  return name;
}

/** 运行外部命令（pg_dump / pg_restore）并返回标准输出；失败抛出带 stderr 的错误。 */
export function runPostgresTool(
  command: string,
  args: string[],
  errorCode: ServerBackupErrorCode,
  env?: NodeJS.ProcessEnv,
): string {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new ServerBackupError(
      errorCode,
      `无法执行 ${command}：${result.error.message}（PostgreSQL 形态需要安装 postgresql-client）`,
      result.error,
    );
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 1000);
    throw new ServerBackupError(errorCode, `${command} 失败（退出码 ${String(result.status)}）：${detail}`);
  }
  return result.stdout ?? '';
}

/** 显式收紧目录权限（不依赖进程 umask）。 */
function secureBackupDir(path: string): void {
  chmodSync(path, BACKUP_DIR_MODE);
}

/** 递归收紧备份目录树：目录 0700、普通文件 0600。 */
function secureBackupTree(root: string): void {
  secureBackupDir(root);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = join(root, entry.name);
    if (entry.isDirectory()) secureBackupTree(abs);
    else if (entry.isFile()) chmodSync(abs, BACKUP_FILE_MODE);
  }
}

/** 用 pg_dump 生成自定义格式备份文件。 */
function dumpPostgresDatabase(databaseUrl: string, targetFile: string, env: NodeJS.ProcessEnv): void {
  const { connectionUrl, env: toolEnv } = postgresToolConnection(databaseUrl, env);
  runPostgresTool(
    env.PG_DUMP_PATH || 'pg_dump',
    ['--format=custom', '--file', targetFile, connectionUrl],
    'BACKUP_FAILED',
    toolEnv,
  );
}

/**
 * 把 PostgreSQL 连接串中的口令移到 `PGPASSWORD` 环境变量并返回去口令的连接串，
 * 避免含口令的 DATABASE_URL 出现在 pg_dump 命令行参数中。
 */
function postgresToolConnection(
  databaseUrl: string,
  env: NodeJS.ProcessEnv,
): { connectionUrl: string; env: NodeJS.ProcessEnv } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch (error) {
    throw new ServerBackupError('BACKUP_FAILED', 'PostgreSQL DATABASE_URL 不是合法的连接 URI', error);
  }
  let password: string | undefined;
  try {
    if (url.password.length > 0) password = decodeURIComponent(url.password);
    // 手工解析查询串：URLSearchParams 会把 `+` 当成空格，而 libpq 只做百分号解码
    const query = url.search.startsWith('?') ? url.search.slice(1) : url.search;
    const keptParams: string[] = [];
    for (const part of query.split('&')) {
      if (!part) continue;
      const separator = part.indexOf('=');
      const rawKey = separator >= 0 ? part.slice(0, separator) : part;
      const rawValue = separator >= 0 ? part.slice(separator + 1) : '';
      if (decodeURIComponent(rawKey).toLowerCase() === 'password') {
        const value = decodeURIComponent(rawValue);
        if (value.length > 0) password = value;
        continue;
      }
      keptParams.push(part);
    }
    url.search = keptParams.length > 0 ? `?${keptParams.join('&')}` : '';
  } catch (error) {
    throw new ServerBackupError('BACKUP_FAILED', 'PostgreSQL DATABASE_URL 中的口令编码非法', error);
  }
  url.password = '';
  const toolEnv: NodeJS.ProcessEnv = { ...env };
  if (password !== undefined && password.length > 0) toolEnv.PGPASSWORD = password;
  return { connectionUrl: url.toString(), env: toolEnv };
}

/** 用 VACUUM INTO 生成 SQLite 一致性副本。 */
function vacuumSqliteDatabase(databaseUrl: string, targetFile: string): void {
  const sourceFile = databaseUrl.replace(/^file:/, '');
  if (!sourceFile || sourceFile === ':memory:' || sourceFile.startsWith(':')) {
    throw new ServerBackupError('BACKUP_FAILED', '无法备份内存 SQLite 数据库');
  }
  if (!existsSync(sourceFile)) {
    throw new ServerBackupError('BACKUP_FAILED', `SQLite 数据库文件不存在：${sourceFile}`);
  }
  rmSync(targetFile, { force: true });
  const db = new DatabaseSync(sourceFile);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(targetFile);
  } finally {
    db.close();
  }
  if (!existsSync(targetFile)) {
    throw new ServerBackupError('BACKUP_FAILED', 'SQLite VACUUM INTO 未生成备份文件');
  }
}

/** 校验相对路径没有目录穿越。 */
function assertSafeRelativePath(relPath: string, label: string): string {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\\')) {
    throw new ServerBackupError('BACKUP_INVALID', `${label} 路径非法：${relPath}`);
  }
  const normalized = normalize(relPath).replace(/\\/g, '/');
  if (normalized.startsWith('../') || normalized === '..' || normalized.includes('/../') || normalized !== relPath) {
    throw new ServerBackupError('BACKUP_INVALID', `${label} 路径越界：${relPath}`);
  }
  return normalized;
}

/** 校验 SQLite 副本可打开且完整性检查通过。 */
function verifySqliteCopy(file: string): void {
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(file);
    const integrity = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined;
    const integrityValue = String(Object.values(integrity ?? {})[0] ?? '').toLowerCase();
    if (integrityValue !== 'ok') {
      throw new ServerBackupError('BACKUP_VERIFY_FAILED', `SQLite 备份完整性检查失败：${integrityValue || 'unknown'}`);
    }
    const tables = db
      .prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'")
      .get() as Record<string, unknown> | undefined;
    if (Number(tables?.['total'] ?? 0) <= 0) {
      throw new ServerBackupError('BACKUP_VERIFY_FAILED', 'SQLite 备份中没有任何表');
    }
  } catch (error) {
    if (error instanceof ServerBackupError) throw error;
    throw new ServerBackupError(
      'BACKUP_VERIFY_FAILED',
      `SQLite 备份无法打开或已损坏：${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** 校验 PostgreSQL dump 可读（`pg_restore --list`）。 */
function verifyPostgresDump(file: string, env: NodeJS.ProcessEnv = process.env): void {
  runPostgresTool(env.PG_RESTORE_PATH || 'pg_restore', ['--list', file], 'BACKUP_VERIFY_FAILED', env);
}

/** 校验清单结构。 */
function parseManifest(raw: string): ServerBackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ServerBackupError(
      'BACKUP_INVALID',
      `备份清单不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单必须是对象');
  }
  const record = parsed as Record<string, unknown>;
  if (record['format'] !== SERVER_BACKUP_FORMAT || record['formatVersion'] !== SERVER_BACKUP_FORMAT_VERSION) {
    throw new ServerBackupError(
      'BACKUP_INVALID',
      `不支持的备份格式：format=${String(record['format'])}, formatVersion=${String(record['formatVersion'])}`,
    );
  }
  if (record['driver'] !== 'sqlite' && record['driver'] !== 'postgres') {
    throw new ServerBackupError('BACKUP_INVALID', `备份清单 driver 非法：${String(record['driver'])}`);
  }
  if (typeof record['createdAt'] !== 'string') {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单缺少 createdAt');
  }
  const database = record['database'];
  if (typeof database !== 'object' || database === null) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单缺少 database');
  }
  const dbRecord = database as Record<string, unknown>;
  const expectedDbPath = record['driver'] === 'sqlite' ? SQLITE_BACKUP_DB : POSTGRES_BACKUP_DUMP;
  if (dbRecord['path'] !== expectedDbPath) {
    throw new ServerBackupError('BACKUP_INVALID', `备份清单数据库文件路径非法：${String(dbRecord['path'])}`);
  }
  if (
    typeof dbRecord['size'] !== 'number' ||
    typeof dbRecord['sha256'] !== 'string' ||
    dbRecord['size'] < 0 ||
    !/^[0-9a-f]{64}$/.test(dbRecord['sha256'])
  ) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单 database 大小或哈希字段非法');
  }
  const identity = record['identity'];
  if (typeof identity !== 'object' || identity === null) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单缺少 identity');
  }
  const identityRecord = identity as Record<string, unknown>;
  const instanceId = identityRecord['instanceId'];
  const epoch = identityRecord['epoch'];
  if (
    !(instanceId === null || (typeof instanceId === 'string' && instanceId.length > 0)) ||
    !(epoch === null || (typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 1))
  ) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单 identity 字段非法');
  }
  const directories = record['directories'];
  if (typeof directories !== 'object' || directories === null) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单缺少 directories');
  }
  const dirRecord = directories as Record<string, unknown>;
  if (typeof dirRecord['uploads'] !== 'boolean' || typeof dirRecord['secrets'] !== 'boolean') {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单 directories 字段非法');
  }
  if (!Array.isArray(record['files'])) {
    throw new ServerBackupError('BACKUP_INVALID', '备份清单 files 必须是数组');
  }
  const files: ServerBackupFileEntry[] = [];
  for (const item of record['files']) {
    if (typeof item !== 'object' || item === null) {
      throw new ServerBackupError('BACKUP_INVALID', '备份清单 files 条目非法');
    }
    const file = item as Record<string, unknown>;
    const kind = file['kind'];
    if (kind !== 'upload' && kind !== 'secret' && kind !== 'control') {
      throw new ServerBackupError('BACKUP_INVALID', `备份清单文件 kind 非法：${String(kind)}`);
    }
    const path = file['path'];
    if (typeof path !== 'string') throw new ServerBackupError('BACKUP_INVALID', '备份清单文件 path 非法');
    const safePath = assertSafeRelativePath(path, '备份文件');
    if (typeof file['size'] !== 'number' || file['size'] < 0 || typeof file['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(file['sha256'])) {
      throw new ServerBackupError('BACKUP_INVALID', `备份清单文件 ${safePath} 大小或哈希字段非法`);
    }
    files.push({ kind, path: safePath, size: file['size'], sha256: file['sha256'] });
  }
  return {
    format: SERVER_BACKUP_FORMAT,
    formatVersion: SERVER_BACKUP_FORMAT_VERSION,
    createdAt: record['createdAt'],
    driver: record['driver'],
    database: { path: expectedDbPath, size: dbRecord['size'], sha256: dbRecord['sha256'] },
    identity: {
      instanceId: instanceId === null ? null : (instanceId as string),
      epoch: epoch === null ? null : (epoch as number),
    },
    directories: {
      uploads: dirRecord['uploads'] as boolean,
      secrets: dirRecord['secrets'] as boolean,
    },
    files,
  };
}

/**
 * 校验备份目录：清单结构、文件存在性、大小与 SHA-256、数据库副本可恢复性。
 *
 * @throws {ServerBackupError} 缺失、损坏或哈希不一致时。
 */
export async function verifyServerBackup(
  backupDir: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<VerifiedServerBackup> {
  const root = resolve(backupDir);
  const manifestPath = join(root, SERVER_BACKUP_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new ServerBackupError('BACKUP_INVALID', `备份清单不存在：${manifestPath}`);
  }
  const manifest = parseManifest(readFileSync(manifestPath, 'utf8'));

  // 数据库副本
  const dbFile = join(root, manifest.database.path);
  if (!existsSync(dbFile)) {
    throw new ServerBackupError('BACKUP_VERIFY_FAILED', `备份数据库文件缺失：${manifest.database.path}`);
  }
  const dbStat = statSync(dbFile);
  if (dbStat.size !== manifest.database.size) {
    throw new ServerBackupError(
      'BACKUP_VERIFY_FAILED',
      `备份数据库文件大小不一致：期望 ${manifest.database.size}，实际 ${dbStat.size}`,
    );
  }
  const dbHash = await sha256File(dbFile);
  if (dbHash !== manifest.database.sha256) {
    throw new ServerBackupError('BACKUP_VERIFY_FAILED', '备份数据库文件 SHA-256 不一致，文件可能损坏或被修改');
  }

  // 附带文件（uploads / secrets / control）
  for (const entry of manifest.files) {
    const safePath = assertSafeRelativePath(entry.path, '备份文件');
    const abs = resolve(root, ...safePath.split('/'));
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
      throw new ServerBackupError('BACKUP_INVALID', `备份文件路径越界：${entry.path}`);
    }
    if (!existsSync(abs)) {
      throw new ServerBackupError('BACKUP_VERIFY_FAILED', `备份文件缺失：${entry.path}`);
    }
    const stat = statSync(abs);
    if (!stat.isFile()) {
      throw new ServerBackupError('BACKUP_VERIFY_FAILED', `备份路径不是普通文件：${entry.path}`);
    }
    if (stat.size !== entry.size) {
      throw new ServerBackupError(
        'BACKUP_VERIFY_FAILED',
        `备份文件大小不一致：${entry.path}（期望 ${entry.size}，实际 ${stat.size}）`,
      );
    }
    const hash = await sha256File(abs);
    if (hash !== entry.sha256) {
      throw new ServerBackupError('BACKUP_VERIFY_FAILED', `备份文件 SHA-256 不一致：${entry.path}`);
    }
  }

  // 目录存在性（空目录也要能恢复）
  if (manifest.directories.uploads && !existsSync(join(root, 'uploads'))) {
    throw new ServerBackupError('BACKUP_VERIFY_FAILED', '备份缺少 uploads 目录');
  }
  if (manifest.directories.secrets && !existsSync(join(root, 'secrets'))) {
    throw new ServerBackupError('BACKUP_VERIFY_FAILED', '备份缺少 secrets 目录');
  }

  // 数据库副本可恢复性
  if (manifest.driver === 'sqlite') verifySqliteCopy(dbFile);
  else verifyPostgresDump(dbFile, options.env ?? process.env);

  return { backupDir: root, manifest };
}

/**
 * 创建服务端一致性备份。
 *
 * @returns 校验通过并已落盘的备份目录与清单。
 */
export async function createServerBackup(options: CreateServerBackupOptions): Promise<CreateServerBackupResult> {
  const env = options.env ?? process.env;
  const driver = driverFromUrl(options.databaseUrl);
  const backupRoot = resolve(options.backupDir);
  mkdirSync(backupRoot, { recursive: true, mode: BACKUP_DIR_MODE });
  secureBackupDir(backupRoot);

  const now = options.now ?? new Date();
  const stamp = utcStamp(now);
  const backupName = allocateBackupName(backupRoot, stamp);
  const finalDir = join(backupRoot, backupName);
  const tempDir = join(backupRoot, `.tmp-${backupName}-${process.pid}-${Date.now()}`);
  mkdirSync(tempDir, { recursive: true, mode: BACKUP_DIR_MODE });
  secureBackupDir(tempDir);

  try {
    // 1. 数据库一致性副本（先做数据库快照，再收集文件，保证数据库引用的 blob 已在磁盘上）
    const databaseFile = driver === 'sqlite' ? SQLITE_BACKUP_DB : POSTGRES_BACKUP_DUMP;
    const databaseAbs = join(tempDir, databaseFile);
    if (driver === 'sqlite') {
      vacuumSqliteDatabase(options.databaseUrl, databaseAbs);
    } else {
      dumpPostgresDatabase(options.databaseUrl, databaseAbs, env);
    }
    const dbStat = statSync(databaseAbs);
    const dbHash = await sha256File(databaseAbs);

    // 2. 文件与目录：uploads（票据/blob）、secrets（密钥）、instance-control.json
    const files: ServerBackupFileEntry[] = [];
    const uploadsSrc = join(options.dataDir, 'uploads');
    const secretsSrc = join(options.dataDir, 'secrets');
    const uploadsExists = existsSync(uploadsSrc) && statSync(uploadsSrc).isDirectory();
    const secretsExists = existsSync(secretsSrc) && statSync(secretsSrc).isDirectory();

    if (uploadsExists) {
      cpSync(uploadsSrc, join(tempDir, 'uploads'), { recursive: true });
      files.push(...(await collectEntries(tempDir, 'upload', 'uploads')));
    }
    if (secretsExists) {
      cpSync(secretsSrc, join(tempDir, 'secrets'), { recursive: true });
      files.push(...(await collectEntries(tempDir, 'secret', 'secrets')));
    }

    let identityInstanceId = options.instanceId ?? null;
    let identityEpoch = options.epoch ?? null;
    const controlSrc = join(options.dataDir, 'instance-control.json');
    if (existsSync(controlSrc) && statSync(controlSrc).isFile()) {
      cpSync(controlSrc, join(tempDir, 'instance-control.json'));
      const controlStat = statSync(join(tempDir, 'instance-control.json'));
      files.push({
        kind: 'control',
        path: 'instance-control.json',
        size: controlStat.size,
        sha256: await sha256File(join(tempDir, 'instance-control.json')),
      });
      const control = readInstanceControlLenient(options.dataDir);
      if (control) {
        if (identityInstanceId === null) identityInstanceId = control.instanceId;
        if (identityEpoch === null) identityEpoch = control.epoch;
      }
    }

    const manifest: ServerBackupManifest = {
      format: SERVER_BACKUP_FORMAT,
      formatVersion: SERVER_BACKUP_FORMAT_VERSION,
      createdAt: now.toISOString(),
      driver,
      database: { path: databaseFile, size: dbStat.size, sha256: dbHash },
      identity: { instanceId: identityInstanceId, epoch: identityEpoch },
      directories: { uploads: uploadsExists, secrets: secretsExists },
      files,
    };
    writeFileSync(join(tempDir, SERVER_BACKUP_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: BACKUP_FILE_MODE,
    });
    // 复制来的上传文件/密钥与数据库副本按备份目录树统一收紧为 0600
    secureBackupTree(tempDir);

    // 3. 校验后才发布为正式备份目录
    const verified = await verifyServerBackup(tempDir, { env });
    renameSync(tempDir, finalDir);
    return { backupDir: finalDir, backupName, manifest: verified.manifest };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    if (error instanceof ServerBackupError) throw error;
    throw new ServerBackupError(
      'BACKUP_FAILED',
      `创建服务端备份失败：${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/**
 * 清理超过保留天数的旧备份目录（仅删除 `trip-*` 目录）。
 *
 * @returns 被删除的目录名列表。
 */
export function pruneServerBackups(
  backupDir: string,
  retentionDays: number,
  nowMs: number = Date.now(),
): string[] {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return [];
  const root = resolve(backupDir);
  if (!existsSync(root)) return [];
  const cutoff = nowMs - retentionDays * 86_400_000;
  const removed: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('trip-')) continue;
    const abs = join(root, entry.name);
    try {
      if (statSync(abs).mtimeMs < cutoff) {
        rmSync(abs, { recursive: true, force: true });
        removed.push(entry.name);
      }
    } catch {
      /* 清理失败不影响已完成的备份 */
    }
  }
  return removed;
}
