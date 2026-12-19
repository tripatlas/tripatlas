/**
 * 创建计划必须等服务端成功，并用服务端 id（远程直读，无本地库）。
 * ---------------------------------------------------------------
 * 反证旧实现的「fire-and-forget + 吞错」：服务端 400 时 `createPlan` **必须 reject**，
 * 而不是把计划偷偷留在某个本地缓存里。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPlan, listPlans } from '../src/services/http/onlineApi';
import { persistSession } from './support/data/session';
import { fakeServer } from './support/fakeServer';
import type { PlanForm } from '@tripatlas/ui/online';

const FORM: PlanForm = {
  title: '五一婺源三日',
  origin: '杭州',
  destinations: ['婺源'],
  travelers: 3,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
};

/** 让当前会话生效（写 token + 当前用户）。 */
function loginAs(email: string): void {
  const { token, user } = fakeServer.loginAs(email);
  persistSession({ token, user });
}

describe('创建计划（服务端直读）', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('POST /api/plans 成功一次，用服务端 id，且 listPlans 能读回', async () => {
    loginAs('owner@example.com');

    const plan = await createPlan(FORM);

    const posts = fakeServer.requests.filter(
      (req) => req.method === 'POST' && req.path === '/api/plans',
    );
    expect(posts).toHaveLength(1);
    expect(plan.id).toBeTruthy();
    expect(plan.title).toBe('五一婺源三日');

    const list = await listPlans();
    expect(list.some((item) => item.id === plan.id)).toBe(true);
  });

  it('服务端 400 时 createPlan reject（不再吞错）', async () => {
    loginAs('owner@example.com');
    fakeServer.failNext(
      (req) => req.method === 'POST' && req.path === '/api/plans',
      { status: 400, code: 'VALIDATION_FAILED', message: '计划名称不能为空' },
    );

    await expect(createPlan(FORM)).rejects.toThrow('计划名称不能为空');
  });
});
