/**
 * 写操作失败必须 reject，且 message 用服务端文案（不再静默成功）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createExpense } from '../src/services/http/onlineApi';
import { persistSession } from './support/data/session';
import { fakeServer } from './support/fakeServer';
import type { Expense } from '@tripatlas/core/types';

const PLAN_ID = 'plan_w';

/** 一笔最小账单。 */
function makeExpense(): Expense {
  return {
    id: '',
    occurred_on: '2031-05-01',
    phase_auto: true,
    category: '餐饮',
    payment_method: '现金',
    payer_id: 'mem_1',
    amount: 1234,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['mem_1'],
    shares: { mem_1: 1234 },
  };
}

describe('账单写失败冒泡', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    const { token, user } = fakeServer.loginAs('owner@example.com');
    persistSession({ token, user });
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('POST /expenses 返回 500 → createExpense reject 且 message 是服务端文案', async () => {
    fakeServer.failNext(
      (req) => req.method === 'POST' && req.path === `/api/plans/${PLAN_ID}/expenses`,
      { status: 500, code: 'SPLIT_MISMATCH', message: '分摊合计与总额不一致' },
    );

    await expect(createExpense(PLAN_ID, makeExpense())).rejects.toThrow('分摊合计与总额不一致');
  });
});
