/**
 * 默认管理员账号（`DEFAULT_ADMIN` / `DEFAULT_PASSWORD`）的启动种子与配置契约。
 *
 * 覆盖：
 * - **首次启动**：账号不存在 → 创建并授予 `super_admin`，口令可直接登录；
 * - **幂等**：重复启动不产生重复账号、不重复写审计；
 * - **校正**：已存在的普通账号 → 补授超管 + 同步口令，且**旧会话立即失效**；
 * - **不越界**：被封禁的默认管理员**不会**被重启自动解封；
 * - **配置错误**：半截配置 / 口令过短 / 邮箱非法 → 启动即失败（不静默兜底）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';
import { DEFAULT_ADMIN_ENV_WARNING, ensureDefaultAdmin } from '../src/modules/auth/seedAdmin.js';
import { SessionRepository, UserRepository } from '../src/modules/auth/repository.js';
import { createLogger } from '../src/logger.js';
import { createHarness, registerUser, type Harness } from './helpers/harness.js';

const ADMIN_EMAIL = 'ops@example.com';
const ADMIN_PASSWORD = 'default-admin-pass-123';

describe('默认管理员启动种子', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  /** 以当前数据库为依赖执行一次种子。 */
  async function seed(email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
    return ensureDefaultAdmin(
      {
        db: harness.db,
        users: new UserRepository(harness.db),
        sessions: new SessionRepository(harness.db),
        logger: createLogger({ level: 'error', format: 'json' }),
      },
      { email, password },
    );
  }

  it('账号不存在 → 创建并授予超管，可直接登录', async () => {
    const result = await seed();

    expect(result).toMatchObject({ created: true, roleGranted: true, passwordSynced: true, banned: false });

    const login = await harness.request().post('/api/auth/login').send({
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(login.status).toBe(200);
    expect(login.body['user']['platform_role']).toBe('super_admin');
  });

  it('重复启动幂等：不重复建号、不重复授权', async () => {
    const first = await seed();
    const second = await seed();

    expect(second.created).toBe(false);
    expect(second.roleGranted).toBe(false);
    expect(second.passwordSynced).toBe(false);
    expect(second.userId).toBe(first.userId);

    const { rows } = await harness.db.query<{ total: number }>('SELECT COUNT(*) AS total FROM users');
    expect(Number(rows[0]?.total)).toBe(1);
  });

  it('已存在的普通账号 → 补授超管 + 同步口令，旧会话失效', async () => {
    const { token, userId } = await registerUser(harness, ADMIN_EMAIL, 'old-password-123', '早期账号');

    const result = await seed();

    expect(result).toMatchObject({ created: false, roleGranted: true, passwordSynced: true, userId });

    // 旧口令与旧会话都失效（口令轮换必须让旧凭据同时作废）
    const oldLogin = await harness.request().post('/api/auth/login').send({
      email: ADMIN_EMAIL,
      password: 'old-password-123',
    });
    expect(oldLogin.status).toBe(401);

    const me = await harness.request().get('/api/me').set('Authorization', `Bearer ${token}`);
    expect(me.status).toBe(401);

    const newLogin = await harness.request().post('/api/auth/login').send({
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body['user']['platform_role']).toBe('super_admin');
  });

  it('被封禁的默认管理员不会被重启自动解封', async () => {
    const { userId } = await seed();
    await harness.db.exec("UPDATE users SET status = 'banned' WHERE id = ?", [userId]);

    const result = await seed();

    expect(result.banned).toBe(true);
    const login = await harness.request().post('/api/auth/login').send({
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(login.status).toBe(403);
  });
});

describe('默认管理员配置校验', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tripatlas-admin-config-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** 只关心默认管理员字段的最小环境。 */
  const baseEnv = (): NodeJS.ProcessEnv => ({
    NODE_ENV: 'test',
    DATA_DIR: dir,
    JWT_SECRET: 'test-jwt-secret-0000000000000000000000000000',
    SECRET_KEY: 'test-app-secret-000000000000000000000000000',
  });

  it('两个都为空 → 不产生默认管理员（最小权限）', () => {
    const config = loadConfig(baseEnv());
    expect(config.defaultAdminEmail).toBeNull();
    expect(config.defaultAdminPassword).toBeNull();
  });

  it('只给邮箱或只给口令 → 启动失败（半截配置不能留到运行时）', () => {
    expect(() => loadConfig({ ...baseEnv(), DEFAULT_ADMIN: ADMIN_EMAIL })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv(), DEFAULT_PASSWORD: ADMIN_PASSWORD })).toThrow(ConfigError);
  });

  it('口令短于 12 位 / 邮箱非法 → 启动失败', () => {
    expect(() =>
      loadConfig({ ...baseEnv(), DEFAULT_ADMIN: ADMIN_EMAIL, DEFAULT_PASSWORD: 'short' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...baseEnv(), DEFAULT_ADMIN: ADMIN_EMAIL, DEFAULT_PASSWORD: '12345678901' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...baseEnv(), DEFAULT_ADMIN: 'not-an-email', DEFAULT_PASSWORD: ADMIN_PASSWORD }),
    ).toThrow(ConfigError);
  });

  it('合法配置 → 邮箱归一化为小写，口令原样保留', () => {
    const config = loadConfig({
      ...baseEnv(),
      DEFAULT_ADMIN: ' Ops@Example.COM ',
      DEFAULT_PASSWORD: ADMIN_PASSWORD,
    });
    expect(config.defaultAdminEmail).toBe(ADMIN_EMAIL);
    expect(config.defaultAdminPassword).toBe(ADMIN_PASSWORD);
  });

  it('口令恰好 12 位 → 允许配置', () => {
    const config = loadConfig({
      ...baseEnv(),
      DEFAULT_ADMIN: ADMIN_EMAIL,
      DEFAULT_PASSWORD: '123456789012',
    });
    expect(config.defaultAdminPassword).toBe('123456789012');
  });

  it('启动告警明确环境变量为唯一真相源并提示引导后移除', () => {
    expect(DEFAULT_ADMIN_ENV_WARNING).toContain('唯一真相源');
    expect(DEFAULT_ADMIN_ENV_WARNING).toContain('界面修改会被覆盖');
    expect(DEFAULT_ADMIN_ENV_WARNING).toContain('移除');
    expect(DEFAULT_ADMIN_ENV_WARNING).not.toContain(ADMIN_EMAIL);
    expect(DEFAULT_ADMIN_ENV_WARNING).not.toContain(ADMIN_PASSWORD);
  });

  it('旧环境变量别名不再生效，仅规范键配置默认管理员', () => {
    const legacy = loadConfig({
      ...baseEnv(),
      DEFAULT_ADMIN_EMAIL: ADMIN_EMAIL,
      DEFAULT_ADMIN_PASSWORD: ADMIN_PASSWORD,
    });
    expect(legacy.defaultAdminEmail).toBeNull();
    expect(legacy.defaultAdminPassword).toBeNull();
  });
});
