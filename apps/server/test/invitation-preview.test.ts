import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { createDatabase } from '../src/db/connection.js';
import { seedBoundPlan } from './helpers/boundPlan.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const DRIVERS: ('SQLite' | 'PostgreSQL')[] = PG_URL ? ['SQLite', 'PostgreSQL'] : ['SQLite'];

let harness: Harness | undefined;
let cleanupSchema: (() => Promise<void>) | undefined;

afterEach(async () => {
  try {
    await harness?.cleanup();
  } finally {
    harness = undefined;
    const cleanup = cleanupSchema;
    cleanupSchema = undefined;
    await cleanup?.();
  }
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function isolatedPostgresUrl(): Promise<string> {
  const url = new URL(PG_URL);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('TEST_DATABASE_URL 必须使用 PostgreSQL');
  }
  const schema = `invite_preview_${randomUUID().replaceAll('-', '')}`;
  const admin = createDatabase(url.href, { max: 1 });
  try {
    // pg_trgm 是数据库级扩展，与默认 schema 中的 PG 集成测试共用；业务表只在用例 schema 中迁移。
    await admin.transaction(async (tx) => {
      // 与 runMigrations 使用同一咨询锁，避免并行安装扩展。
      await tx.query('SELECT pg_advisory_xact_lock(?, ?)', [20261217, 3576524]);
      await tx.exec('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await tx.exec(`CREATE SCHEMA ${schema}`);
    });
  } catch (error) {
    await admin.close();
    throw error;
  }
  cleanupSchema = async () => {
    try {
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.close();
    }
  };
  const options = url.searchParams.get('options') ?? '';
  url.searchParams.set('options', `${options} -c search_path=${schema},public`.trim());
  return url.href;
}

async function setup(driver: (typeof DRIVERS)[number], bound = false) {
  const dbHarness = driver === 'PostgreSQL'
    ? await createHarness({ config: { databaseUrl: await isolatedPostgresUrl() } })
    : await createHarness();
  harness = dbHarness;
  const owner = await registerUser(dbHarness, 'owner@example.com');
  const guest = await registerUser(dbHarness, 'guest@example.com');
  const { planId, ownerMemberId } = await createPlan(dbHarness, owner.token, '仅邀请对象可见的计划');
  if (bound) await seedBoundPlan(dbHarness, owner.userId, planId, ownerMemberId);
  const api = dbHarness.request();

  return {
    db: dbHarness.db,
    guest,
    planId,
    async invite(role: 'admin' | 'participant' = 'participant', maxUses = 1) {
      const response = await api.post(`/api/plans/${planId}/members/invitations`)
        .set(auth(owner.token)).send({ role, max_uses: maxUses }).expect(201);
      return { token: String(response.body['token']), id: String(response.body['id']) };
    },
    preview(token: string, userToken = guest.token) {
      return api.get(`/api/invitations/${token}/preview`).set(auth(userToken))
        .expect('Cache-Control', 'private, no-store').expect('Referrer-Policy', 'no-referrer');
    },
    accept(token: string, userToken = guest.token) {
      return api.post(`/api/invitations/${token}/accept`).set(auth(userToken)).send({ display_name: '新成员' });
    },
    async deletePlan() {
      if (bound) {
        const baseline = await api.get(`/api/plans/${planId}/sync-commands/baseline`)
          .set(auth(owner.token)).expect(200);
        await api.post(`/api/plans/${planId}/sync-commands`).set(auth(owner.token))
          .send({ command: 'plan.delete', base_revision_id: String(baseline.body['revision']) }).expect(200);
      } else {
        await api.delete(`/api/plans/${planId}`).set(auth(owner.token)).expect(204);
      }
    },
    async snapshot(invitationId: string) {
      const { rows } = await dbHarness.db.query(
        `SELECT p.revision, p.updated_at, p.public_roster_json, p.deleted_at, i.use_count,
                CAST((SELECT COUNT(*) FROM plan_members WHERE plan_id = p.id) AS INTEGER) AS members,
                CAST((SELECT COUNT(*) FROM plan_member_accounts WHERE plan_id = p.id) AS INTEGER) AS account_links,
                (SELECT COUNT(*) FROM audit_log) AS audits,
                (SELECT COUNT(*) FROM sync_ops WHERE plan_id = p.id) AS sync_ops,
                (SELECT l.library_seq FROM plan_libraries l
                   JOIN plan_library_bindings b ON b.library_id = l.id WHERE b.plan_id = p.id) AS library_seq
           FROM plans p JOIN invitations i ON i.plan_id = p.id
          WHERE p.id = ? AND i.id = ?`,
        [planId, invitationId],
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    },
  };
}

function expectNoDisclosure(
  response: { body: unknown; text: string },
  code: string,
  token: string,
  title: string,
  details: Record<string, unknown> = {},
) {
  expect(response.body).toEqual({
    error: { code, message: expect.any(String), details, request_id: expect.any(String) },
  });
  expect(response.text).not.toContain(token);
  expect(response.text).not.toContain(title);
}

describe.each(DRIVERS)('%s · 团队邀请预览鉴权', (driver) => {
  it('未登录不能预览或接受，未知邀请的 GET/POST 分别返回 LINK_EXPIRED/NOT_FOUND', async () => {
    const ctx = await setup(driver);
    const { token, id } = await ctx.invite();
    const before = await ctx.snapshot(id);
    const api = harness!.request();
    const title = '仅邀请对象可见的计划';

    const anonymous = await api.get(`/api/invitations/${token}/preview`)
      .expect(401).expect('Cache-Control', 'private, no-store');
    expectNoDisclosure(anonymous, 'UNAUTHORIZED', token, title);
    const anonymousAccept = await api.post(`/api/invitations/${token}/accept`).send({}).expect(401);
    expectNoDisclosure(anonymousAccept, 'UNAUTHORIZED', token, title);

    const unknown = 'unknown-invitation-token';
    expectNoDisclosure(await ctx.preview(unknown).expect(410), 'LINK_EXPIRED', unknown, title);
    expectNoDisclosure(await ctx.accept(unknown).expect(404), 'NOT_FOUND', unknown, title);
    expect(await ctx.snapshot(id)).toEqual(before);
  });
});

const PLAN_CASES = [
  { mode: '未绑定', bound: false, title: '仅邀请对象可见的计划', role: 'participant' },
  { mode: '已绑定', bound: true, title: '命令层测试计划', role: 'admin' },
] as const;
const DRIVER_PLAN_CASES = DRIVERS.flatMap((driver) => PLAN_CASES.map((plan) => ({ driver, ...plan })));

describe.each(DRIVER_PLAN_CASES)('$driver · $mode 计划的邀请', ({ driver, bound, title, role }) => {
  it('重复预览仅返回计划名和邀请角色；接受才写入成员、次数与版本；已加入不再披露', async () => {
    const ctx = await setup(driver, bound);
    const { token, id } = await ctx.invite(role, 2);
    const before = await ctx.snapshot(id);
    expect(before).toMatchObject({ use_count: 0, members: 1, account_links: 1 });

    for (let i = 0; i < 2; i += 1) {
      const preview = await ctx.preview(token).expect(200);
      expect(preview.body).toEqual({ plan_title: title, role });
      expect(preview.text).not.toContain(token);
    }
    expect(await ctx.snapshot(id)).toEqual(before);

    const accepted = await ctx.accept(token).expect(200);
    expect(accepted.body).toMatchObject({
      plan_id: ctx.planId, role, display_name: '新成员', is_me: true, status: 'active',
    });
    const after = await ctx.snapshot(id);
    expect(after).toMatchObject({ use_count: 1, members: 2, account_links: 2 });
    if (bound) {
      expect(after['revision']).not.toBe(before['revision']);
      expect(Number(after['library_seq'])).toBe(Number(before['library_seq']) + 1);
      expect(Number(after['sync_ops'])).toBe(Number(before['sync_ops']) + 1);
    } else {
      expect(Number(after['revision'])).toBe(Number(before['revision']) + 1);
    }

    const details = { reason: 'already_member' };
    expectNoDisclosure(await ctx.preview(token).expect(409), 'CONFLICT', token, title, details);
    expectNoDisclosure(await ctx.accept(token).expect(409), 'CONFLICT', token, title, details);
    expect(await ctx.snapshot(id)).toEqual(after);
  });

  it('预览后过期，GET 和 POST 均拒绝且不写入', async () => {
    const ctx = await setup(driver, bound);
    const { token, id } = await ctx.invite();
    await ctx.preview(token).expect(200);
    await ctx.db.exec('UPDATE invitations SET expires_at = ? WHERE id = ?', ['2000-01-01T00:00:00.000Z', id]);
    const before = await ctx.snapshot(id);

    expectNoDisclosure(await ctx.preview(token).expect(410), 'LINK_EXPIRED', token, title);
    expectNoDisclosure(await ctx.accept(token).expect(410), 'LINK_EXPIRED', token, title);
    expect(await ctx.snapshot(id)).toEqual(before);
  });

  it('预览不保留名额，另一账号用完后 GET 和 POST 都拒绝且不写入', async () => {
    const ctx = await setup(driver, bound);
    const other = await registerUser(harness!, 'other@example.com');
    const { token, id } = await ctx.invite();
    await ctx.preview(token).expect(200);
    await ctx.accept(token, other.token).expect(200);
    const before = await ctx.snapshot(id);
    expect(before).toMatchObject({ use_count: 1, members: 2 });

    const details = { reason: 'max_uses_reached' };
    expectNoDisclosure(await ctx.preview(token).expect(409), 'CONFLICT', token, title, details);
    expectNoDisclosure(await ctx.accept(token).expect(409), 'CONFLICT', token, title, details);
    expect(await ctx.snapshot(id)).toEqual(before);
  });

  it('预览后计划进入回收站，GET 不披露且 POST 不允许加入', async () => {
    const ctx = await setup(driver, bound);
    const { token, id } = await ctx.invite();
    await ctx.preview(token).expect(200);
    await ctx.deletePlan();
    const before = await ctx.snapshot(id);
    expect(before).toMatchObject({ use_count: 0, members: 1, deleted_at: expect.any(String) });

    expectNoDisclosure(await ctx.preview(token).expect(410), 'LINK_EXPIRED', token, title);
    expectNoDisclosure(await ctx.accept(token).expect(404), 'NOT_FOUND', token, title);
    expect(await ctx.snapshot(id)).toEqual(before);
  });
});
