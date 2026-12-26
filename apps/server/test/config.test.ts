/**
 * 配置装载与环境变量契约。
 *
 * 覆盖：
 * - **密钥留空** → 自动生成并**持久化**（重启不变、两个密钥互不相同、权限收紧）；
 * - **严格模式**（`REQUIRE_EXPLICIT_SECRETS`）→ 缺失即启动失败；
 * - **显式给错值**（过短）→ 启动失败，不得被静默替换成生成值；
 * - **Postgres 连接串缺口令** → 明确报错（而不是在驱动层报一个难以定位的连接错误）。
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';

/** 够长的测试密钥（≥ 32 字节）。 */
const JWT = 'test-jwt-secret-0000000000000000000000000000';
const KEY = 'test-app-secret-0000000000000000000000000000';

/** 是否在 Windows 上跑（文件权限位不可断言）。 */
const IS_WINDOWS = process.platform === 'win32';

describe('配置装载', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tripatlas-config-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('未配置 DATABASE_URL → 默认落到数据目录下的 SQLite 文件', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: dir,
      JWT_SECRET: JWT,
      SECRET_KEY: KEY,
    });
    expect(config.databaseUrl).toBe(`file:${join(dir, 'trip.db')}`);
  });

  describe('密钥留空 → 自动生成并持久化', () => {
    it('生产态不填 JWT_SECRET / SECRET_KEY → 生成 64 字节随机值并落盘', () => {
      const config = loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });

      expect(config.jwtSecret).toHaveLength(128);
      expect(config.secretKey).toHaveLength(128);
      // 两个密钥必须是**两个**独立随机值：共用一份等于把两处用途的密钥面合并。
      expect(config.jwtSecret).not.toBe(config.secretKey);

      const jwtPath = join(dir, 'secrets', 'jwt_secret');
      const keyPath = join(dir, 'secrets', 'secret_key');
      expect(readFileSync(jwtPath, 'utf8')).toBe(config.jwtSecret);
      expect(readFileSync(keyPath, 'utf8')).toBe(config.secretKey);

      expect(config.secretInfo.jwtSecret.source).toBe('generated');
      expect(config.secretInfo.jwtSecret.path).toBe(jwtPath);
    });

    it('二次启动沿用同一份密钥（持久化生效，登录态不会被重启冲掉）', () => {
      const first = loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });
      const second = loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });

      expect(second.jwtSecret).toBe(first.jwtSecret);
      expect(second.secretKey).toBe(first.secretKey);
      expect(second.secretInfo.jwtSecret.source).toBe('file');
      expect(second.secretInfo.secretKey.source).toBe('file');
    });

    it('密钥文件权限为 0600（同容器内其它进程不该读得到）', () => {
      loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });
      if (IS_WINDOWS) return; // Windows 上 POSIX 权限位无意义，跳过断言
      const mode = statSync(join(dir, 'secrets', 'jwt_secret')).mode & 0o777;
      expect(mode.toString(8)).toBe('600');
    });

    it('显式提供的环境变量优先于已持久化的文件', () => {
      loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });
      const overridden = loadConfig({
        NODE_ENV: 'production',
        DATA_DIR: dir,
        JWT_SECRET: JWT,
        SECRET_KEY: KEY,
      });
      expect(overridden.jwtSecret).toBe(JWT);
      expect(overridden.secretKey).toBe(KEY);
      expect(overridden.secretInfo.jwtSecret.source).toBe('env');
    });
  });

  describe('严格模式与显式错误值', () => {
    it('REQUIRE_EXPLICIT_SECRETS=true 且未提供密钥 → 抛出 ConfigError（启动失败）', () => {
      expect(() =>
        loadConfig({ NODE_ENV: 'production', DATA_DIR: dir, REQUIRE_EXPLICIT_SECRETS: 'true' }),
      ).toThrow(ConfigError);
    });

    it('严格模式下提供全部密钥 → 正常装载', () => {
      const config = loadConfig({
        NODE_ENV: 'production',
        DATA_DIR: dir,
        REQUIRE_EXPLICIT_SECRETS: 'true',
        JWT_SECRET: JWT,
        SECRET_KEY: KEY,
      });
      expect(config.jwtSecret).toBe(JWT);
    });

    it('显式提供的密钥过短 → 抛出 ConfigError（不被静默替换成生成值）', () => {
      expect(() =>
        loadConfig({ NODE_ENV: 'production', DATA_DIR: dir, JWT_SECRET: 'short' }),
      ).toThrow(/JWT_SECRET 长度不足/);
      // 失败后不得留下半套持久化密钥
      expect(() => readFileSync(join(dir, 'secrets', 'jwt_secret'), 'utf8')).toThrow();
    });

    it('密钥文件被截断 → 抛出明确 ConfigError（不静默换新密钥）', () => {
      loadConfig({ NODE_ENV: 'production', DATA_DIR: dir });
      writeFileSync(join(dir, 'secrets', 'jwt_secret'), 'truncated', 'utf8');
      expect(() => loadConfig({ NODE_ENV: 'production', DATA_DIR: dir })).toThrow(/内容异常/);
    });
  });

  it('Postgres 连接串缺口令 → 抛出明确的 ConfigError', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        DATA_DIR: dir,
        JWT_SECRET: JWT,
        SECRET_KEY: KEY,
        DATABASE_URL: 'postgres://trip:@db:5432/trip',
      }),
    ).toThrow(/Postgres 连接串缺少口令/);
  });

  it('Postgres 连接串带口令 → 正常装载', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: dir,
      JWT_SECRET: JWT,
      SECRET_KEY: KEY,
      DATABASE_URL: 'postgres://trip:secret@db:5432/trip',
    });
    expect(config.databaseUrl).toBe('postgres://trip:secret@db:5432/trip');
  });

  it('回收站保留天数默认 30 天，可由环境变量覆盖并校验非法值', () => {
    const baseEnv = { NODE_ENV: 'test', DATA_DIR: dir, JWT_SECRET: JWT, SECRET_KEY: KEY };
    const defaults = loadConfig(baseEnv);
    expect(defaults.recycleBinRetentionDays).toBe(30);
    expect(defaults.recycleBinSweepIntervalMs).toBe(60 * 60 * 1000);

    const overridden = loadConfig({
      ...baseEnv,
      RECYCLE_BIN_RETENTION_DAYS: '7',
      RECYCLE_BIN_SWEEP_INTERVAL_MS: '0',
    });
    expect(overridden.recycleBinRetentionDays).toBe(7);
    expect(overridden.recycleBinSweepIntervalMs).toBe(0);

    expect(() => loadConfig({ ...baseEnv, RECYCLE_BIN_RETENTION_DAYS: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, RECYCLE_BIN_SWEEP_INTERVAL_MS: '-1' })).toThrow(ConfigError);
  });

  it('账号注销冷静期默认 7 天，可由环境变量覆盖并校验非法值', () => {
    const baseEnv = { NODE_ENV: 'test', DATA_DIR: dir, JWT_SECRET: JWT, SECRET_KEY: KEY };
    const defaults = loadConfig(baseEnv);
    expect(defaults.accountDeletionCoolingOffDays).toBe(7);
    expect(defaults.accountDeletionSweepIntervalMs).toBe(60 * 60 * 1000);

    const overridden = loadConfig({
      ...baseEnv,
      ACCOUNT_DELETION_COOLING_OFF_DAYS: '3',
      ACCOUNT_DELETION_SWEEP_INTERVAL_MS: '0',
    });
    expect(overridden.accountDeletionCoolingOffDays).toBe(3);
    expect(overridden.accountDeletionSweepIntervalMs).toBe(0);

    expect(() => loadConfig({ ...baseEnv, ACCOUNT_DELETION_COOLING_OFF_DAYS: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, ACCOUNT_DELETION_SWEEP_INTERVAL_MS: '-1' })).toThrow(ConfigError);
  });

  it('break-glass 授权默认 15 分钟，可由环境变量覆盖并校验范围', () => {
    const baseEnv = { NODE_ENV: 'test', DATA_DIR: dir, JWT_SECRET: JWT, SECRET_KEY: KEY };
    expect(loadConfig(baseEnv).adminBreakGlassTtlMinutes).toBe(15);
    expect(loadConfig({ ...baseEnv, ADMIN_BREAK_GLASS_TTL_MINUTES: '30' }).adminBreakGlassTtlMinutes).toBe(30);
    expect(() => loadConfig({ ...baseEnv, ADMIN_BREAK_GLASS_TTL_MINUTES: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, ADMIN_BREAK_GLASS_TTL_MINUTES: '121' })).toThrow(ConfigError);
  });

  it('超管白名单只读取规范键 SUPERADMIN_EMAILS，忽略旧别名', () => {
    const baseEnv = { NODE_ENV: 'test', DATA_DIR: dir, JWT_SECRET: JWT, SECRET_KEY: KEY };
    expect(
      loadConfig({ ...baseEnv, SUPER_ADMIN_EMAILS: 'legacy@example.com' }).superAdminEmails,
    ).toEqual([]);
    expect(
      loadConfig({ ...baseEnv, SUPERADMIN_EMAILS: 'ops@example.com, root@example.com' })
        .superAdminEmails,
    ).toEqual(['ops@example.com', 'root@example.com']);
  });

  it('SQLite 连接串不受 Postgres 口令检查影响', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        DATA_DIR: dir,
        JWT_SECRET: JWT,
        SECRET_KEY: KEY,
        DATABASE_URL: 'file:/app/data/trip.db',
      }),
    ).not.toThrow();
  });
});
