/**
 * 跨平台启动器的参数与配置解析。
 *
 * 配置优先级与主流 Node 部署脚本一致：
 * 命令行参数 > 当前进程环境变量 > `.env` 文件 > 内置默认值。
 * `.env` 的解析交给 Node 自带的 `util.parseEnv`，避免自己实现一套与
 * `node --env-file` 语义不一致的解析器。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs, parseEnv } from 'node:util';

export const DEFAULT_ENV_FILE = 'apps/server/.env';

const MIN_ADMIN_PASSWORD_LENGTH = 8;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const START_HELP = `TripAtlas 本地一键启动

用法:
  node scripts/start.mjs [选项]
  npm start -- [选项]
  npm run start:clean

选项:
  --env-file <path>        环境变量文件，默认 apps/server/.env
  --port <n>               服务端口，默认 PORT 或 8080
  --host <addr>            监听地址，默认 HOST 或 0.0.0.0
  --database-url <url>     数据库连接串，默认 DATABASE_URL 或 SQLite DATA_DIR/trip.db
  --data-dir <path>        数据目录，默认 DATA_DIR 或 apps/server/data
  --backup-dir <path>      备份目录，默认 BACKUP_DIR 或 DATA_DIR/backups
  --admin-email <value>    默认管理员邮箱，对应 DEFAULT_ADMIN
  --admin-password <value> 默认管理员口令，对应 DEFAULT_PASSWORD
  --cors-origins <value>   跨域来源白名单，对应 CORS_ORIGINS
  --log-level <value>      日志级别：debug / info / warn / error
  --log-format <value>     日志格式：json / pretty
  --clear-data             清空历史数据后启动（仅 SQLite；保留 secrets）
  --skip-install           缺少工作区依赖链接时不自动安装
  --skip-build             跳过服务端与 Web 构建
  --foreground             前台运行，Ctrl+C 停止服务
  -h, --help               显示本帮助

说明:
  1. 相对路径中 --env-file 相对仓库根目录；DATA_DIR、BACKUP_DIR、DATABASE_URL
     的 file: 路径相对 apps/server 解析，与服务端运行时一致。
  2. 默认后台运行；日志写入 DATA_DIR/server.out.log 与 DATA_DIR/server.err.log。
  3. --clear-data 会删除 DATA_DIR 下除 secrets 外的全部内容、BACKUP_DIR 内容
     以及 SQLite 数据库及其 -wal/-shm/-journal 文件，操作不可恢复。
`;

const OPTION_SPECS = {
  'env-file': { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  'database-url': { type: 'string' },
  'data-dir': { type: 'string' },
  'backup-dir': { type: 'string' },
  'admin-email': { type: 'string' },
  'admin-password': { type: 'string' },
  'cors-origins': { type: 'string' },
  'log-level': { type: 'string' },
  'log-format': { type: 'string' },
  'clear-data': { type: 'boolean' },
  'skip-install': { type: 'boolean' },
  'skip-build': { type: 'boolean' },
  foreground: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * 解析命令行参数（仅接受 kebab-case 长选项，便于三个平台保持同一套参数）。
 *
 * @param {string[]} argv 不含 node 与脚本路径的参数列表。
 * @returns {Record<string, string | boolean | undefined>} 归一化后的参数对象。
 */
export function parseStartArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTION_SPECS,
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new UsageError(`参数错误：${error instanceof Error ? error.message : String(error)}`);
  }
  const values = parsed.values;
  return {
    help: values.help === true,
    envFile: values['env-file'],
    port: values.port,
    host: values.host,
    databaseUrl: values['database-url'],
    dataDir: values['data-dir'],
    backupDir: values['backup-dir'],
    adminEmail: values['admin-email'],
    adminPassword: values['admin-password'],
    corsOrigins: values['cors-origins'],
    logLevel: values['log-level'],
    logFormat: values['log-format'],
    clearData: values['clear-data'] === true,
    skipInstall: values['skip-install'] === true,
    skipBuild: values['skip-build'] === true,
    foreground: values.foreground === true,
  };
}

/**
 * 读取并解析 `.env` 文件。文件不存在时返回空对象，由调用方决定是否报错。
 *
 * @param {string} filePath 绝对路径。
 * @returns {{ exists: boolean, values: Record<string, string> }} 解析结果。
 */
export function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, values: {} };
  let content;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取环境变量文件 ${filePath}：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const values = parseEnv(content);
    return { exists: true, values };
  } catch (error) {
    throw new Error(`解析环境变量文件失败 ${filePath}：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 从 DATABASE_URL 解析 SQLite 文件路径。
 *
 * 服务端按自身 cwd（apps/server）解释相对路径，因此这里也必须以 serverDir 为基准。
 *
 * @param {string} databaseUrl `file:` 连接串。
 * @param {string} serverDir apps/server 绝对路径。
 * @returns {string | null} SQLite 文件绝对路径；Postgres 或内存库返回 null。
 */
export function resolveSqliteFile(databaseUrl, serverDir) {
  if (!databaseUrl.startsWith('file:')) return null;
  const rawPath = databaseUrl.slice('file:'.length);
  if (rawPath === '') {
    throw new Error('DATABASE_URL 的 file: 路径不能为空；需要内存库时请使用 file::memory:。');
  }
  if (rawPath.startsWith(':')) return null;
  return path.resolve(serverDir, rawPath);
}

function pickDefinedStrings(source) {
  const result = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

function cliEnvOverrides(args) {
  const env = {};
  if (args.port !== undefined) env.PORT = args.port;
  if (args.host !== undefined) env.HOST = args.host;
  if (args.databaseUrl !== undefined) env.DATABASE_URL = args.databaseUrl;
  if (args.dataDir !== undefined) env.DATA_DIR = args.dataDir;
  if (args.backupDir !== undefined) env.BACKUP_DIR = args.backupDir;
  if (args.adminEmail !== undefined) env.DEFAULT_ADMIN = args.adminEmail;
  if (args.adminPassword !== undefined) env.DEFAULT_PASSWORD = args.adminPassword;
  if (args.corsOrigins !== undefined) env.CORS_ORIGINS = args.corsOrigins;
  if (args.logLevel !== undefined) env.LOG_LEVEL = args.logLevel;
  if (args.logFormat !== undefined) env.LOG_FORMAT = args.logFormat;
  return env;
}

function parsePort(raw) {
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) {
    throw new Error(`PORT 必须是 1-65535 的整数，当前为 "${raw}"。`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT 必须是 1-65535 的整数，当前为 "${raw}"。`);
  }
  return port;
}

function validateDefaultAdmin(merged) {
  const rawEmail = (merged.DEFAULT_ADMIN ?? merged.DEFAULT_ADMIN_EMAIL ?? '').trim();
  const rawPassword = merged.DEFAULT_PASSWORD ?? merged.DEFAULT_ADMIN_PASSWORD ?? '';
  if (rawEmail === '' && rawPassword === '') return { email: null, password: null };
  if (rawEmail === '') {
    throw new Error('设置了 DEFAULT_PASSWORD 但缺少 DEFAULT_ADMIN（默认管理员邮箱），两者必须同时提供。');
  }
  if (rawPassword === '') {
    throw new Error('设置了 DEFAULT_ADMIN 但缺少 DEFAULT_PASSWORD（默认管理员口令），两者必须同时提供。');
  }
  const email = rawEmail.toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw new Error(`DEFAULT_ADMIN 不是合法邮箱："${rawEmail}"。`);
  }
  if (rawPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`DEFAULT_PASSWORD 长度不足（需至少 ${MIN_ADMIN_PASSWORD_LENGTH} 位）。`);
  }
  return { email, password: rawPassword };
}

function validateLogOptions(merged) {
  const logLevel = merged.LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new Error(`LOG_LEVEL 不合法："${logLevel}"（可选 debug / info / warn / error）。`);
  }
  const logFormat = merged.LOG_FORMAT ?? 'json';
  if (!['json', 'pretty'].includes(logFormat)) {
    throw new Error(`LOG_FORMAT 不合法："${logFormat}"（可选 json / pretty）。`);
  }
  return { logLevel, logFormat };
}

/**
 * 合并参数、进程环境与 `.env`，得到启动器与服务端都能使用的生效配置。
 *
 * @param {ReturnType<typeof parseStartArgs>} args 已解析的命令行参数。
 * @param {{ repoRoot?: string, processEnv?: NodeJS.ProcessEnv }} [options] 依赖注入，便于测试。
 */
export function resolveStartupConfig(args, options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const processEnv = options.processEnv ?? process.env;
  const serverDir = path.join(repoRoot, 'apps', 'server');

  const envFile = args.envFile !== undefined
    ? path.resolve(repoRoot, args.envFile)
    : path.join(repoRoot, DEFAULT_ENV_FILE);
  const envFileExplicit = args.envFile !== undefined;
  const loadedEnv = loadEnvFile(envFile);
  if (envFileExplicit && !loadedEnv.exists) {
    throw new Error(`环境变量文件不存在：${envFile}`);
  }

  const cliEnv = cliEnvOverrides(args);
  const merged = {
    ...loadedEnv.values,
    ...pickDefinedStrings(processEnv),
    ...cliEnv,
  };

  const port = parsePort(merged.PORT ?? '8080');
  const host = String(merged.HOST ?? '0.0.0.0').trim();
  if (host === '') throw new Error('HOST 不能为空。');

  const dataDirRaw = merged.DATA_DIR ?? './data';
  if (dataDirRaw.trim() === '') throw new Error('DATA_DIR 不能为空。');
  const dataDir = path.resolve(serverDir, dataDirRaw);
  if (args.dataDir !== undefined) cliEnv.DATA_DIR = dataDir;

  const backupDirRaw = merged.BACKUP_DIR;
  let backupDir;
  if (backupDirRaw === undefined) {
    backupDir = path.join(dataDir, 'backups');
  } else {
    if (backupDirRaw.trim() === '') throw new Error('BACKUP_DIR 不能为空。');
    backupDir = path.resolve(serverDir, backupDirRaw);
  }
  if (args.backupDir !== undefined) cliEnv.BACKUP_DIR = backupDir;

  const rawDatabaseUrl = merged.DATABASE_URL;
  let databaseUrl;
  let databaseKind;
  if (rawDatabaseUrl === undefined || rawDatabaseUrl === '') {
    databaseUrl = `file:${path.join(dataDir, 'trip.db')}`;
    databaseKind = 'sqlite';
  } else if (rawDatabaseUrl.startsWith('file:')) {
    databaseUrl = rawDatabaseUrl;
    databaseKind = 'sqlite';
  } else if (rawDatabaseUrl.startsWith('postgres:') || rawDatabaseUrl.startsWith('postgresql:')) {
    databaseUrl = rawDatabaseUrl;
    databaseKind = 'postgres';
  } else {
    throw new Error(
      `不支持的 DATABASE_URL scheme：${rawDatabaseUrl.slice(0, 16)}…（仅支持 file: / postgres: / postgresql:）。`,
    );
  }
  const sqliteFile = databaseKind === 'sqlite' ? resolveSqliteFile(databaseUrl, serverDir) : null;

  const admin = validateDefaultAdmin(merged);
  const { logLevel, logFormat } = validateLogOptions(merged);

  return {
    repoRoot,
    serverDir,
    envFile,
    envFileExists: loadedEnv.exists,
    envFileExplicit,
    env: merged,
    cliEnv,
    port,
    host,
    dataDir,
    backupDir,
    databaseUrl,
    databaseKind,
    sqliteFile,
    defaultAdminEmail: admin.email,
    logLevel,
    logFormat,
    clearData: args.clearData === true,
    skipInstall: args.skipInstall === true,
    skipBuild: args.skipBuild === true,
    foreground: args.foreground === true,
  };
}
