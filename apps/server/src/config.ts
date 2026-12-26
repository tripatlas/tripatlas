/**
 * 应用配置。
 *
 * 变量清单严格对齐服务端环境变量清单。
 * - **密钥类变量（`JWT_SECRET` / `SECRET_KEY`）可以留空**：留空时**首次启动自动生成**
 * 并**持久化**到 `DATA_DIR/secrets/`（每个变量一个文件、权限 0600），重启后值不变。
 * 这样「一条命令起」不需要用户先手填随机串，同时**镜像内不含任何密钥**。
 * - 显式提供的密钥若**长度不足**，一律启动失败（显式给错值不能被静默替换）。
 * - 需要「密钥只能由外部 secrets 注入」的部署（KMS / secrets manager），
 * 置 `REQUIRE_EXPLICIT_SECRETS=true` 即可恢复 **缺失即启动失败** 的严格语义。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { resolveWebDistDir } from './middleware/serveWeb.js';

/** 日志级别。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 日志输出格式。 */
export type LogFormat = 'json' | 'pretty';

/**
 * 密钥来源。
 *
 * - `env`：来自环境变量（运维显式注入，优先级最高）；
 * - `file`：来自 `DATA_DIR/secrets/` 下已持久化的文件（重启后复用）；
 * - `generated`：本次启动**首次生成**并已落盘。
 */
export type SecretSource = 'env' | 'file' | 'generated';

/** 单个密钥的来源信息（仅用于启动日志与排障，不参与业务逻辑）。 */
export interface SecretInfo {
  /** 取值来源。 */
  source: SecretSource;
  /** 落盘路径（`env` 来源时为空）。 */
  path?: string;
}

/** 应用配置快照。 */
export interface Config {
  /** 运行环境。 */
  nodeEnv: 'development' | 'production' | 'test';
  /** 是否生产环境。 */
  isProduction: boolean;
  /** 监听端口。 */
  port: number;
  /** 监听地址。 */
  host: string;
  /** 数据库连接串（`file:` → SQLite；`postgres:` → Postgres）。 */
  databaseUrl: string;
  /** Postgres 连接池上限（SQLite 形态下忽略）。 */
  dbPoolMax: number;
  /** Postgres 是否启用 SSL（SQLite 形态下忽略）。 */
  dbSsl: boolean;
  /** 登录态签名密钥。 */
  jwtSecret: string;
  /** 应用层密钥（分享令牌派生、密码哈希盐）。 */
  secretKey: string;
  /** 两个密钥各自的来源（启动时据此决定是否打「自动生成」告警）。 */
  secretInfo: { jwtSecret: SecretInfo; secretKey: SecretInfo };
  /** 数据目录（票据、导入缓存等）。 */
  dataDir: string;
  /**
   * Web 静态产物目录（同源托管）。
   *
   * 【默认值以本模块位置为锚点解析】见 `middleware/serveWeb.ts` 的 `resolveWebDistDir`——
   * 路径拼接的唯一真相源在那里，避免这里和中间件各算一次而错位。
   * 目录不存在时服务端**仍可启动**（纯 API 形态），只是不提供 UI。
   */
  webDistDir: string;
  /** 备份目录。 */
  backupDir: string;
  /** 允许的跨域来源。 */
  corsOrigins: string[];
  /** 是否信任反向代理头（影响审计里的客户端 IP 准确性）。 */
  trustProxy: boolean;
  /** 反向代理层数。 */
  trustedProxyCount: number;
  /** 日志级别。 */
  logLevel: LogLevel;
  /** 日志格式。 */
  logFormat: LogFormat;
  /** 超管白名单邮箱（逗号分隔，启动时幂等同步授予）。 */
  superAdminEmails: string[];
  /**
   * 默认管理员邮箱（`DEFAULT_ADMIN`，启动时幂等创建/校正为超级管理员）。
   *
   * 与 {@link defaultAdminPassword} **必须同时出现**：只给一个视为配置错误，
   * 启动即失败（半截配置会让「默认管理员」在部署后既不存在也无法登录）。
   */
  defaultAdminEmail: string | null;
  /** 默认管理员口令（`DEFAULT_PASSWORD`，只在启动种子时使用，绝不写日志/审计）。 */
  defaultAdminPassword: string | null;
  /** 单个票据文件大小上限（字节）。 */
  maxUploadBytes: number;
  /** 单笔账单允许的票据数量上限。 */
  maxReceiptsPerExpense: number;
  /** 分享链接默认有效期（天）。 */
  shareDefaultDays: number;
  /** 回收站自动过期天数（默认 30 天，过期且无阻塞引用时自动彻底清除）。 */
  recycleBinRetentionDays: number;
  /** 回收站自动清扫间隔（毫秒）；0 表示禁用后台定时清扫（仍可使用 CLI）。 */
  recycleBinSweepIntervalMs: number;
  /** 账号自助注销冷静期天数（默认 7 天，期间可撤销申请）。 */
  accountDeletionCoolingOffDays: number;
  /** 账号注销到期执行清扫间隔（毫秒）；0 表示禁用后台定时执行（仍可使用 CLI）。 */
  accountDeletionSweepIntervalMs: number;
  /** 平台超管 break-glass 计划正文授权默认有效时长（分钟）。 */
  adminBreakGlassTtlMinutes: number;
  /** 请求体大小上限（字节）。 */
  jsonBodyLimit: number;
  /** 优雅停机等待在途请求的时长（毫秒）。 */
  shutdownGraceMs: number;
  /** 登录失败锁定：窗口内允许的最大连续失败次数（达到后锁定）。 */
  authLoginMaxFailures: number;
  /** 登录失败锁定持续时间（毫秒）。 */
  authLoginLockMs: number;
  /** 登录失败计数窗口（毫秒）。 */
  authLoginFailureWindowMs: number;
  /** 分享链接访问限流：窗口秒数。 */
  shareRateWindowSec: number;
  /** 分享链接访问限流：窗口内最大次数。 */
  shareRateMax: number;
  /** 分享密码连续错误锁定时长（毫秒）。 */
  sharePasswordLockMs: number;
  /** 分享密码允许的最大连续错误次数。 */
  sharePasswordMaxErrors: number;
  /** 每个账号允许同时持有的有效设备凭证数量上限。 */
  syncMaxDevicesPerAccount: number;
  /** 单个同步计划允许的活跃成员数量上限。 */
  syncMaxMembersPerPlan: number;
  /** 单个同步计划允许的未删除行程版本数量上限。 */
  syncMaxVersionsPerPlan: number;
  /** 单个同步计划允许的未删除账单数量上限。 */
  syncMaxExpensesPerPlan: number;
  /** 单条同步操作 JSON 字节上限。 */
  syncPushMaxOpBytes: number;
  /** 同步推送请求体上限（字节，独立于通用 JSON 限制）。 */
  syncPushBodyLimit: number;
  /** 同步请求 JSON 最大嵌套深度。 */
  syncJsonDepth: number;
  /** 单次同步推送最大操作数。 */
  syncPushMaxBatch: number;
  /** 同步限流窗口（毫秒）。 */
  syncRateWindowMs: number;
  /** 窗口内单设备最大请求数。 */
  syncRateMaxPerDevice: number;
  /** 窗口内单 IP 最大请求数。 */
  syncRateMaxPerIp: number;
  /** 未压缩操作日志达到该数量时生成检查点并压缩；0 表示禁用自动压缩。 */
  syncCheckpointIntervalOps: number;
  /** 单个同步计划允许的未压缩操作日志条数上限。 */
  syncMaxOpsPerPlan: number;
  /** 服务端地理编码主备顺序（按配置数组顺序；空数组 = 离线不解析）。 */
  geocodingProviders: GeocodingProviderId[];
  /** 服务端地理编码 Web 服务 key（独立于前端地图 JS key，绝不进入前端 bundle）。 */
  geocodingAmapKey: string;
  /** 腾讯位置服务 WebService key。 */
  geocodingTencentKey: string;
  /** 单次地理编码请求超时（毫秒）。 */
  geocodingTimeoutMs: number;
  /** 地理编码网络/5xx 失败后的最大重试次数。 */
  geocodingMaxRetries: number;
  /** 两次地理编码请求最小间隔（毫秒，简单限流）。 */
  geocodingMinIntervalMs: number;
  /** 地理编码结果缓存 TTL（毫秒；0 = 不缓存）。 */
  geocodingCacheTtlMs: number;
  /** 地理编码候选接受最低置信度（0–1）。 */
  geocodingMinConfidence: number;
  /** AI 模型目录远端源地址（默认 models.dev；失败时保留内置/缓存目录）。 */
  aiCatalogSourceUrl: string;
  /** AI 模型目录默认自动更新间隔（毫秒）；0 表示默认关闭自动更新（可在界面开启）。 */
  aiCatalogRefreshIntervalMs: number;
  /** 拉取 AI 模型目录的超时时间（毫秒）。 */
  aiCatalogTimeoutMs: number;
  /** Android App Links：应用包名与签名证书 SHA-256 指纹。 */
  androidAppLinkPackageName?: string;
  androidAppLinkCertSha256?: string[];
}

/** 支持的服务端地理编码供应商。 */
export type GeocodingProviderId = 'amap' | 'tencent';

/** 配置加载失败。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** 读取整型环境变量。 */
function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new ConfigError(`环境变量 ${key} 必须是整数，收到 "${raw}"`);
  }
  return parsed;
}

/** 读取浮点环境变量并校验范围。 */
function readFloat(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`环境变量 ${key} 必须是 ${min}–${max} 之间的数字，收到 "${raw}"`);
  }
  return parsed;
}

/** 读取布尔环境变量。 */
function readBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

/** 读取逗号分隔列表（去空白、去空项）。 */
function readList(env: NodeJS.ProcessEnv, key: string): string[] {
  const raw = env[key];
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 读取枚举型环境变量。 */
function readEnum<T extends string>(env: NodeJS.ProcessEnv, key: string, allowed: readonly T[], fallback: T): T {
  const raw = env[key];
  if (!raw) return fallback;
  if (!allowed.includes(raw as T)) {
    throw new ConfigError(`环境变量 ${key} 必须是 ${allowed.join(' | ')} 之一，收到 "${raw}"`);
  }
  return raw as T;
}

/** 密钥最小长度（字节）。 */
const MIN_SECRET_BYTES = 32;

/**
 * 读取已持久化的密钥。
 *
 * @returns 文件不存在或内容为空时返回 `undefined`（交给下一级来源处理）。
 * @throws {ConfigError} 文件存在但内容短于下限 —— 视为损坏，**不静默重建**。
 */
function readSecretFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, 'utf8').trim();
  if (raw.length === 0) return undefined;
  if (raw.length < MIN_SECRET_BYTES) {
    // 【不静默重建】文件被截断时若自动换新密钥，所有登录态/派生令牌会无声失效，
    // 且没有任何线索指向真正原因（磁盘写满、卷被部分覆盖）。
    throw new ConfigError(
      `密钥文件 ${path} 内容异常（长度 ${raw.length} 字节，需 ≥ ${MIN_SECRET_BYTES}）。` +
        '请修复该文件，或删除后重启（删除会使既有登录态与派生令牌失效）。',
    );
  }
  return raw;
}

/** 把密钥写入文件：目录 0700、文件 0600，避免同容器内其它进程顺手读到。 */
function writeSecretFile(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { encoding: 'utf8', mode: 0o600 });
}

/**
 * 把「密钥是本次自动生成的」这件事写到 stderr。
 *
 * 【为什么不能用 logger】容器里的第一个装载配置的进程是 `wait-for-db`（早于日志器与迁移），
 * 密钥正是在那里被生成。若只在 `index.ts` 里打日志，运维**永远看不到**这条告警 ——
 * 日志器起来时密钥已经是「从文件读到」的了。这里直接输出一行 JSON，与启动期 CLI 的写法一致。
 * **绝不输出密钥值本身**，只给变量名与路径。
 */
function announceSecret(event: string, variable: string, path: string): void {
  process.stderr.write(`${JSON.stringify({ level: 'warn', message: event, variable, path })}\n`);
}

/**
 * 解析一个密钥：**环境变量 → 已持久化文件 → 共享密钥文件 → 首次生成并落盘**。
 *
 * 【为什么允许「没填就自动生成」】密钥是**每个部署各不相同的随机串**，
 * 不是「代码里的弱默认值」——生成值 64 字节随机、落在数据卷、权限 0600，
 * 既不进镜像也不进版本库，安全性上等价于用户自己 `randomBytes(64)` 抄进 `.env`，
 * 却省掉了「一条命令起」之前必须手填两步的摩擦。
 *
 * 【严格模式】`strict` 为真时不做任何生成/回退，缺失即启动失败 ——
 * 供「密钥只能由 KMS / secrets manager 注入」的部署使用。
 *
 * @param env 环境变量集合。
 * @param key 环境变量名（同时决定落盘文件名：小写）。
 * @param dataDir 数据目录（密钥落在其下的 `secrets/`）。
 * @param strict 是否要求必须由环境变量显式提供。
 * @returns 密钥值与来源。
 * @throws {ConfigError} 显式值过短、严格模式下缺失、密钥文件损坏或无法写入。
 */
function resolveSecret(
  env: NodeJS.ProcessEnv,
  key: string,
  dataDir: string,
  strict: boolean,
): { value: string; info: SecretInfo } {
  const fromEnv = env[key];

  if (fromEnv !== undefined && fromEnv !== '') {
    if (fromEnv.length < MIN_SECRET_BYTES) {
      throw new ConfigError(
        `环境变量 ${key} 长度不足（需 ≥ ${MIN_SECRET_BYTES} 字节，收到 ${fromEnv.length} 字节）。`,
      );
    }
    return { value: fromEnv, info: { source: 'env' } };
  }

  if (strict) {
    throw new ConfigError(
      `缺少必填环境变量 ${key}（至少 ${MIN_SECRET_BYTES} 字节）：当前开启了 REQUIRE_EXPLICIT_SECRETS，` +
        '密钥只接受环境变量 / secrets 注入，不会自动生成。',
    );
  }

  const filePath = join(dataDir, 'secrets', key.toLowerCase());

  const persisted = readSecretFile(filePath);
  if (persisted) return { value: persisted, info: { source: 'file', path: filePath } };

  const generated = randomSecret();
  try {
    writeSecretFile(filePath, generated);
  } catch (error) {
    // 【必须失败】拿不到持久化的密钥时，退化成「每次启动换一个」会让登录态随机失效，
    // 排障成本极高；直接失败并给出可操作的指引更诚实。
    throw new ConfigError(
      `无法持久化 ${key} 到 ${filePath}（${error instanceof Error ? error.message : String(error)}）。` +
        `请让数据目录可写，或通过环境变量 ${key} 显式注入密钥。`,
    );
  }
  announceSecret('config.secret_generated', key, filePath);
  return { value: generated, info: { source: 'generated', path: filePath } };
}

/**
 * Postgres 连接串的密码兜底检查。
 *
 * 【为什么需要】编排层把 `POSTGRES_PASSWORD` 设成**可选**（`:-`）——
 * 否则「可选 profile 的必填变量」会**连带阻断默认的单容器 SQLite 形态**
 * （compose 在解析阶段就要求所有服务的变量都有值，与 profile 无关）。
 *
 * 但缺密码的 Postgres 连接串会在驱动层报一个**难以定位**的连接错误。
 * 这里把它提前成一条**明确的启动失败**信息，与其它必填变量的失败方式一致。
 *
 * @param databaseUrl 数据库连接串。
 * @throws {ConfigError} 当 Postgres 连接串缺密码或主机名时。
 */
function assertPostgresPassword(databaseUrl: string): void {
  if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) return;
  const authority = databaseUrl.replace(/^postgres(ql)?:\/\//i, '').split('/')[0] ?? '';
  const at = authority.lastIndexOf('@');
  const hostPart = at >= 0 ? authority.slice(at + 1) : authority;
  const userInfo = at >= 0 ? authority.slice(0, at) : '';
  const password = userInfo.includes(':') ? userInfo.slice(userInfo.indexOf(':') + 1) : '';
  if (password.length === 0) {
    throw new ConfigError(
      'Postgres 连接串缺少口令：请设置 POSTGRES_PASSWORD（或直接在 DATABASE_URL 里带上口令）后重启。',
    );
  }
  if (hostPart.length === 0) {
    throw new ConfigError('Postgres 连接串缺少主机名：请检查 DATABASE_URL 的格式。');
  }
}

/** 生成 64 字节十六进制随机串。 */
function randomSecret(): string {
  return randomBytes(64).toString('hex');
}

/** 默认管理员口令的最短长度（与 `/api/auth/register` 的口令校验保持一致）。 */
const MIN_ADMIN_PASSWORD_LENGTH = 8;

/** 默认管理员邮箱格式（只做「像邮箱」的基础校验，真正的规范化交给数据库与业务层）。 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 解析「默认管理员」账号配置。
 *
 * 【为什么必须成对出现】`DEFAULT_ADMIN` / `DEFAULT_PASSWORD` 只有同时给出才有意义：
 * - 只给邮箱 → 没有口令，账号建不出来（或建出来也登不上）；
 * - 只给口令 → 没有账号主体，口令无处落地。
 * 两种半截配置都在**启动时**失败，而不是让运维在登录页上反复试错。
 *
 * 【为什么口令有下限】注册接口要求 ≥ 8 位；默认管理员是**超管**，
 * 更不应该允许比普通注册更弱的口令。显式给错就失败，不静默截断/补位。
 *
 * @param env 环境变量集合。
 * @returns 未配置时返回 `{ email: null, password: null }`。
 * @throws {ConfigError} 半截配置、邮箱格式非法或口令过短。
 */
function resolveDefaultAdmin(env: NodeJS.ProcessEnv): { email: string | null; password: string | null } {
  const rawEmail = (env.DEFAULT_ADMIN ?? '').trim();
  const rawPassword = env.DEFAULT_PASSWORD ?? '';

  if (rawEmail === '' && rawPassword === '') return { email: null, password: null };

  if (rawEmail === '') {
    throw new ConfigError(
      '已设置 DEFAULT_PASSWORD 但缺少 DEFAULT_ADMIN（默认管理员邮箱）：两者必须同时提供。',
    );
  }
  if (rawPassword === '') {
    throw new ConfigError(
      '已设置 DEFAULT_ADMIN 但缺少 DEFAULT_PASSWORD（默认管理员口令）：两者必须同时提供。',
    );
  }
  const email = rawEmail.toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw new ConfigError(`DEFAULT_ADMIN 不是合法邮箱：收到 "${rawEmail}"。`);
  }
  if (rawPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new ConfigError(
      `DEFAULT_PASSWORD 长度不足（需 ≥ ${MIN_ADMIN_PASSWORD_LENGTH} 位，收到 ${rawPassword.length} 位）。`,
    );
  }
  return { email, password: rawPassword };
}

/**
 * 从环境变量装载配置。
 *
 * @param env 环境变量集合（默认 `process.env`）。
 * @returns 校验通过的配置快照。
 * @throws {ConfigError} 当必填变量缺失或取值非法时。
 */
function readAppLinkFingerprints(env: Parameters<typeof readList>[0]): string[] {
  const raw = env.ANDROID_APP_LINK_CERT_SHA256;
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(/[\s,;]+/)
        .map((value) => value.replace(/:/g, '').trim().toLowerCase())
        .filter((value) => /^[0-9a-f]{64}$/.test(value)),
    ),
  ];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = readEnum(env, 'NODE_ENV', ['development', 'production', 'test'] as const, 'development');
  const isProduction = nodeEnv === 'production';

  const dataDir = resolve(env.DATA_DIR ?? join(process.cwd(), 'data'));
  const backupDir = resolve(env.BACKUP_DIR ?? join(dataDir, 'backups'));

  const databaseUrl = env.DATABASE_URL && env.DATABASE_URL.length > 0
    ? env.DATABASE_URL
    : `file:${join(dataDir, 'trip.db')}`;

  assertPostgresPassword(databaseUrl);

  const strictSecrets = readBool(env, 'REQUIRE_EXPLICIT_SECRETS', false);
  const jwt = resolveSecret(env, 'JWT_SECRET', dataDir, strictSecrets);
  const appSecret = resolveSecret(env, 'SECRET_KEY', dataDir, strictSecrets);
  const defaultAdmin = resolveDefaultAdmin(env);
  const recycleBinRetentionDays = readInt(env, 'RECYCLE_BIN_RETENTION_DAYS', 30);
  if (recycleBinRetentionDays < 1) {
    throw new ConfigError(
      `环境变量 RECYCLE_BIN_RETENTION_DAYS 必须是 ≥ 1 的整数，收到 "${env.RECYCLE_BIN_RETENTION_DAYS}"`,
    );
  }
  const recycleBinSweepIntervalMs = readInt(env, 'RECYCLE_BIN_SWEEP_INTERVAL_MS', 60 * 60 * 1000);
  if (recycleBinSweepIntervalMs < 0) {
    throw new ConfigError(
      `环境变量 RECYCLE_BIN_SWEEP_INTERVAL_MS 必须是 ≥ 0 的整数，收到 "${env.RECYCLE_BIN_SWEEP_INTERVAL_MS}"`,
    );
  }

  const accountDeletionCoolingOffDays = readInt(env, 'ACCOUNT_DELETION_COOLING_OFF_DAYS', 7);
  if (accountDeletionCoolingOffDays < 1) {
    throw new ConfigError(
      `环境变量 ACCOUNT_DELETION_COOLING_OFF_DAYS 必须为 >= 1 的整数，收到 "${env.ACCOUNT_DELETION_COOLING_OFF_DAYS}"`,
    );
  }
  const accountDeletionSweepIntervalMs = readInt(env, 'ACCOUNT_DELETION_SWEEP_INTERVAL_MS', 60 * 60 * 1000);
  if (accountDeletionSweepIntervalMs < 0) {
    throw new ConfigError(
      `环境变量 ACCOUNT_DELETION_SWEEP_INTERVAL_MS 必须为 >= 0 的整数，收到 "${env.ACCOUNT_DELETION_SWEEP_INTERVAL_MS}"`,
    );
  }

  const adminBreakGlassTtlMinutes = readInt(env, 'ADMIN_BREAK_GLASS_TTL_MINUTES', 15);
  if (adminBreakGlassTtlMinutes < 1 || adminBreakGlassTtlMinutes > 120) {
    throw new ConfigError(
      `环境变量 ADMIN_BREAK_GLASS_TTL_MINUTES 必须为 1-120 的整数，收到 "${env.ADMIN_BREAK_GLASS_TTL_MINUTES}"`,
    );
  }

  const geocodingAmapKey = (env.GEOCODING_AMAP_KEY ?? '').trim();
  const geocodingTencentKey = (env.GEOCODING_TENCENT_KEY ?? '').trim();
  const providerKeys: Record<GeocodingProviderId, string> = {
    amap: geocodingAmapKey,
    tencent: geocodingTencentKey,
  };
  const geocodingProviders: GeocodingProviderId[] = [];
  for (const raw of readList(env, 'GEOCODING_PROVIDERS')) {
    const provider = raw.toLowerCase();
    if (provider !== 'amap' && provider !== 'tencent') {
      throw new ConfigError(
        `环境变量 GEOCODING_PROVIDERS 只能包含 amap / tencent，收到 "${raw}"`,
      );
    }
    if (providerKeys[provider].length === 0) {
      throw new ConfigError(
        `GEOCODING_PROVIDERS 包含 ${provider}，但未配置 ${provider === 'amap' ? 'GEOCODING_AMAP_KEY' : 'GEOCODING_TENCENT_KEY'}`,
      );
    }
    if (!geocodingProviders.includes(provider)) geocodingProviders.push(provider);
  }
  const geocodingTimeoutMs = readInt(env, 'GEOCODING_TIMEOUT_MS', 5000);
  if (geocodingTimeoutMs < 100 || geocodingTimeoutMs > 60_000) {
    throw new ConfigError(
      `环境变量 GEOCODING_TIMEOUT_MS 必须是 100–60000 的整数，收到 "${env.GEOCODING_TIMEOUT_MS}"`,
    );
  }
  const geocodingMaxRetries = readInt(env, 'GEOCODING_MAX_RETRIES', 1);
  if (geocodingMaxRetries < 0 || geocodingMaxRetries > 5) {
    throw new ConfigError(
      `环境变量 GEOCODING_MAX_RETRIES 必须是 0–5 的整数，收到 "${env.GEOCODING_MAX_RETRIES}"`,
    );
  }
  const geocodingMinIntervalMs = readInt(env, 'GEOCODING_MIN_INTERVAL_MS', 100);
  if (geocodingMinIntervalMs < 0 || geocodingMinIntervalMs > 60_000) {
    throw new ConfigError(
      `环境变量 GEOCODING_MIN_INTERVAL_MS 必须是 0–60000 的整数，收到 "${env.GEOCODING_MIN_INTERVAL_MS}"`,
    );
  }
  const geocodingCacheTtlMs = readInt(env, 'GEOCODING_CACHE_TTL_MS', 7 * 24 * 60 * 60 * 1000);
  if (geocodingCacheTtlMs < 0) {
    throw new ConfigError(
      `环境变量 GEOCODING_CACHE_TTL_MS 必须是 ≥ 0 的整数，收到 "${env.GEOCODING_CACHE_TTL_MS}"`,
    );
  }
  const geocodingMinConfidence = readFloat(env, 'GEOCODING_MIN_CONFIDENCE', 0.8, 0, 1);

  const aiCatalogSourceUrl = (env.AI_CATALOG_SOURCE_URL ?? 'https://models.dev/api.json').trim();
  try {
    const parsed = new URL(aiCatalogSourceUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('unsupported_protocol');
    }
  } catch {
    throw new ConfigError(
      `环境变量 AI_CATALOG_SOURCE_URL 必须是 http(s) 地址，收到 "${env.AI_CATALOG_SOURCE_URL}"`,
    );
  }
  const aiCatalogRefreshIntervalMs = readInt(env, 'AI_CATALOG_REFRESH_INTERVAL_MS', 24 * 60 * 60 * 1000);
  if (
    aiCatalogRefreshIntervalMs !== 0 &&
    (aiCatalogRefreshIntervalMs < 3_600_000 || aiCatalogRefreshIntervalMs > 604_800_000)
  ) {
    throw new ConfigError(
      `环境变量 AI_CATALOG_REFRESH_INTERVAL_MS 必须为 0（关闭）或 3600000–604800000 的整数毫秒，收到 "${env.AI_CATALOG_REFRESH_INTERVAL_MS}"`,
    );
  }
  const aiCatalogTimeoutMs = readInt(env, 'AI_CATALOG_TIMEOUT_MS', 15_000);
  if (aiCatalogTimeoutMs < 1000 || aiCatalogTimeoutMs > 120_000) {
    throw new ConfigError(
      `环境变量 AI_CATALOG_TIMEOUT_MS 必须是 1000–120000 的整数毫秒，收到 "${env.AI_CATALOG_TIMEOUT_MS}"`,
    );
  }

  return {
    nodeEnv,
    isProduction,
    port: readInt(env, 'PORT', 8080),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl,
    dbPoolMax: readInt(env, 'DB_POOL_MAX', 10),
    dbSsl: readBool(env, 'DB_SSL', false),
    jwtSecret: jwt.value,
    secretKey: appSecret.value,
    secretInfo: { jwtSecret: jwt.info, secretKey: appSecret.info },
    dataDir,
    webDistDir: resolveWebDistDir(env.WEB_DIST_DIR),
    backupDir,
    corsOrigins: readList(env, 'CORS_ORIGINS'),
    trustProxy: readBool(env, 'TRUST_PROXY', false),
    trustedProxyCount: readInt(env, 'TRUSTED_PROXY_COUNT', 0),
    logLevel: readEnum(env, 'LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    logFormat: readEnum(env, 'LOG_FORMAT', ['json', 'pretty'] as const, 'json'),
    superAdminEmails: readList(env, 'SUPERADMIN_EMAILS'),
    defaultAdminEmail: defaultAdmin.email,
    defaultAdminPassword: defaultAdmin.password,
    maxUploadBytes: readInt(env, 'MAX_UPLOAD_BYTES', 5 * 1024 * 1024),
    maxReceiptsPerExpense: readInt(env, 'MAX_RECEIPTS_PER_EXPENSE', 3),
    shareDefaultDays: readInt(env, 'SHARE_DEFAULT_DAYS', 7),
    recycleBinRetentionDays,
    recycleBinSweepIntervalMs,
    accountDeletionCoolingOffDays,
    accountDeletionSweepIntervalMs,
    adminBreakGlassTtlMinutes,
    jsonBodyLimit: readInt(env, 'JSON_BODY_LIMIT', 2 * 1024 * 1024),
    shutdownGraceMs: readInt(env, 'SHUTDOWN_GRACE_MS', 30_000),
    authLoginMaxFailures: readInt(env, 'AUTH_LOGIN_MAX_FAILURES', 5),
    authLoginLockMs: readInt(env, 'AUTH_LOGIN_LOCK_MS', 15 * 60 * 1000),
    authLoginFailureWindowMs: readInt(env, 'AUTH_LOGIN_FAILURE_WINDOW_MS', 15 * 60 * 1000),
    shareRateWindowSec: readInt(env, 'SHARE_RATE_WINDOW_SEC', 60),
    shareRateMax: readInt(env, 'SHARE_RATE_MAX', 30),
    sharePasswordLockMs: readInt(env, 'SHARE_PASSWORD_LOCK_MS', 30 * 60 * 1000),
    sharePasswordMaxErrors: readInt(env, 'SHARE_PASSWORD_MAX_ERRORS', 3),
    syncMaxDevicesPerAccount: readInt(env, 'SYNC_MAX_DEVICES_PER_ACCOUNT', 10),
    syncMaxMembersPerPlan: readInt(env, 'SYNC_MAX_MEMBERS_PER_PLAN', 100),
    syncMaxVersionsPerPlan: readInt(env, 'SYNC_MAX_VERSIONS_PER_PLAN', 200),
    syncMaxExpensesPerPlan: readInt(env, 'SYNC_MAX_EXPENSES_PER_PLAN', 5000),
    syncPushMaxOpBytes: readInt(env, 'SYNC_PUSH_MAX_OP_BYTES', 256 * 1024),
    syncPushBodyLimit: readInt(env, 'SYNC_PUSH_BODY_LIMIT', 4 * 1024 * 1024),
    syncJsonDepth: readInt(env, 'SYNC_JSON_DEPTH', 32),
    syncPushMaxBatch: readInt(env, 'SYNC_PUSH_MAX_BATCH', 100),
    syncRateWindowMs: readInt(env, 'SYNC_RATE_WINDOW_MS', 60_000),
    syncRateMaxPerDevice: readInt(env, 'SYNC_RATE_MAX_PER_DEVICE', 120),
    syncRateMaxPerIp: readInt(env, 'SYNC_RATE_MAX_PER_IP', 600),
    syncCheckpointIntervalOps: readInt(env, 'SYNC_CHECKPOINT_INTERVAL_OPS', 100),
    syncMaxOpsPerPlan: readInt(env, 'SYNC_MAX_OPS_PER_PLAN', 5000),
    geocodingProviders,
    geocodingAmapKey,
    geocodingTencentKey,
    geocodingTimeoutMs,
    geocodingMaxRetries,
    geocodingMinIntervalMs,
    geocodingCacheTtlMs,
    geocodingMinConfidence,
    aiCatalogSourceUrl,
    aiCatalogRefreshIntervalMs,
    aiCatalogTimeoutMs,
    androidAppLinkPackageName: (env.ANDROID_APP_LINK_PACKAGE_NAME ?? '').trim() || 'com.tripatlas.app',
    androidAppLinkCertSha256: readAppLinkFingerprints(env),
  };
}
