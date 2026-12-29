/**
 * Web 账单写路径：已绑定计划直接走 expense.* 同步命令并携带基线令牌，
 * 不读取当前行套补丁；未绑定与并发绑定场景保留旧路由兼容。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExpense,
  deleteExpense,
  restoreExpense,
  updateExpense,
} from '../src/services/http/onlineApi';
import type { Expense } from '@tripatlas/core/types';

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

const NOW = '2026-01-01T00:00:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const revision = {
  occurredOn: '2026-05-01',
  phaseId: null,
  phaseAuto: true,
  category: '餐饮',
  paymentMethod: '微信',
  payerId: 'mem-1',
  amountCents: 12345,
  amountCnyCents: 12345,
  currency: 'CNY',
  fxRate: '7.2',
  unitBasis: 'per_group',
  unitPriceCents: 500,
  quantity: '2',
  splitMode: 'equal',
  participants: ['mem-1'],
  shares: { 'mem-1': 12345 },
  note: '午餐',
  attachmentIds: ['att-1'],
  relatedExpenseId: null,
  budgetItemId: null,
  nodeKey: null,
  createdAt: NOW,
};

const wireExpense = {
  id: 'e1',
  plan_id: 'p1',
  occurred_on: '2026-05-01',
  phase_id: null,
  phase_auto: true,
  category: '餐饮',
  payment_method: '微信',
  payer_id: 'mem-1',
  amount: 12345,
  amount_cny: 12345,
  currency: 'CNY',
  fx_rate: 7.2,
  unit_basis: 'per_group',
  unit_price: 500,
  quantity: 2,
  split_mode: 'equal',
  participants: ['mem-1'],
  shares: { 'mem-1': 12345 },
  note: '午餐',
  receipts: ['att-1'],
  related_expense_id: null,
  budget_item_id: null,
  node_key: null,
  revision: 4,
  deleted_at: null,
  created_at: NOW,
  updated_at: NOW,
};

function installFetch(options: { bound?: boolean; bindRace?: boolean } = {}): Recorded[] {
  const bound = options.bound ?? true;
  const bindRace = options.bindRace ?? false;
  let baselineCalls = 0;
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      recorded.push({ method, path: parsed.pathname, body });
      if (method === 'GET' && parsed.pathname === '/api/plans/p1/sync-commands/baseline') {
        baselineCalls += 1;
        if (!bound || (bindRace && baselineCalls === 1)) {
          return jsonResponse(
            { error: { code: 'CONFLICT', message: '未绑定', details: { reason: 'plan_not_bound' } } },
            409,
          );
        }
        return jsonResponse({
          plan_id: 'p1',
          library_id: 'lib-1',
          epoch: 1,
          library_seq: 3,
          revision: 7,
          projection_etag: 'sha256:etag',
          tokens: {
            'expense/e1/revision': 'tok-rev',
            'expense/e1/lifecycle': 'tok-life',
          },
          registers: {},
        });
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/p1/sync-commands') {
        const command = (body as { command?: string } | undefined)?.command;
        const payload = (body as { payload?: { expense_id?: string } } | undefined)?.payload;
        const expenseId = typeof payload?.expense_id === 'string' ? payload.expense_id : 'e1';
        if (command === 'expense.delete') {
          return jsonResponse({ expense_id: expenseId, deleted: true, deleted_at: NOW });
        }
        if (command === 'expense.restore') {
          return jsonResponse({ expense_id: expenseId, deleted: false, deleted_at: null });
        }
        return jsonResponse({ expense_id: expenseId, expense: revision });
      }
      if (method === 'GET' && parsed.pathname === '/api/plans/p1/expenses') {
        return jsonResponse([wireExpense]);
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/p1/expenses') {
        if (bindRace) {
          return jsonResponse(
            { error: { code: 'PLAN_BOUND_COMMAND_ONLY', message: '已绑定计划必须走命令层' } },
            409,
          );
        }
        return jsonResponse(wireExpense);
      }
      if (method === 'PATCH' && parsed.pathname === '/api/plans/p1/expenses/e1') {
        return jsonResponse(wireExpense);
      }
      if (method === 'DELETE' && parsed.pathname === '/api/plans/p1/expenses/e1') {
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/p1/expenses/e1/restore') {
        return jsonResponse(wireExpense);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: parsed.pathname } }, 404);
    }),
  );
  return recorded;
}

const expense: Expense = {
  id: 'e-local',
  occurred_on: '2026-05-01',
  phase_auto: true,
  category: '餐饮' as Expense['category'],
  payment_method: '微信' as Expense['payment_method'],
  payer_id: 'mem-1',
  amount: 12345,
  amount_cny: 12345,
  currency: 'CNY',
  fx_rate: 7.2,
  unit_basis: 'per_group' as Expense['unit_basis'],
  unit_price: 500,
  quantity: 2,
  split_mode: 'equal' as Expense['split_mode'],
  participants: ['mem-1'],
  shares: { 'mem-1': 12345 },
  note: '午餐',
  receipts: ['should-not-send'],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 账单同步命令写路径', () => {
  it.each([true, false])('reuses the supplied create key on retry (bound=%s)', async (bound) => {
    const calls = installFetch({ bound });
    await createExpense('p1', expense, 'mut-retry');
    await createExpense('p1', expense, 'mut-retry');
    const bodies = calls.filter((call) => call.method === 'POST').map((call) => call.body);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject(bound
        ? { idempotency_key: 'mut-retry' }
        : { client_mutation_id: 'mut-retry' });
    }
  });
  it('已绑定创建走 expense.create，字段白名单不含旧 ID/receipts/revision', async () => {
    const calls = installFetch();
    const created = await createExpense('p1', expense);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/sync-commands',
    ]);
    const body = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      idempotency_key?: string;
    };
    expect(body.command).toBe('expense.create');
    expect(body.base_revision_id).toBe('7');
    expect(typeof body.idempotency_key).toBe('string');
    expect(body.payload).toMatchObject({
      occurred_on: '2026-05-01',
      category: '餐饮',
      payment_method: '微信',
      payer_id: 'mem-1',
      amount: 12345,
      amount_cny: 12345,
      currency: 'CNY',
      fx_rate: 7.2,
      unit_basis: 'per_group',
      unit_price: 500,
      quantity: 2,
      split_mode: 'equal',
      participants: ['mem-1'],
      shares: { 'mem-1': 12345 },
      note: '午餐',
    });
    expect(body.payload).not.toHaveProperty('id');
    expect(body.payload).not.toHaveProperty('receipts');
    expect(body.payload).not.toHaveProperty('revision');
    expect(body.payload).not.toHaveProperty('client_mutation_id');
    expect(created).toMatchObject({
      id: 'e1',
      amount: 12345,
      amount_cny: 12345,
      fx_rate: 7.2,
      quantity: 2,
      unit_price: 500,
      created_at: NOW,
      receipts: ['att-1'],
    });
  });

  it('已绑定整修订携带 revision 令牌，不读当前行；删除与恢复携带 lifecycle 令牌', async () => {
    const calls = installFetch();
    const updated = await updateExpense('p1', 'e1', expense);
    expect(updated.id).toBe('e1');
    const updateBody = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(updateBody.command).toBe('expense.update');
    expect(updateBody.payload['expense_id']).toBe('e1');
    expect(updateBody.payload['amount']).toBe(12345);
    expect(updateBody.base_tokens).toEqual({ 'expense/e1/revision': 'tok-rev' });
    expect(calls.some((call) => call.method === 'GET' && call.path === '/api/plans/p1/expenses')).toBe(false);

    calls.length = 0;
    await deleteExpense('p1', 'e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/sync-commands',
    ]);
    const deleteBody = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(deleteBody.command).toBe('expense.delete');
    expect(deleteBody.payload).toEqual({ expense_id: 'e1' });
    expect(deleteBody.base_tokens).toEqual({ 'expense/e1/lifecycle': 'tok-life' });

    calls.length = 0;
    const restored = await restoreExpense('p1', 'e1');
    expect(restored.id).toBe('e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/sync-commands',
      'GET /api/plans/p1/expenses',
    ]);
    const restoreBody = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(restoreBody.command).toBe('expense.restore');
    expect(restoreBody.payload).toEqual({ expense_id: 'e1' });
    expect(restoreBody.base_tokens).toEqual({ 'expense/e1/lifecycle': 'tok-life' });
  });

  it('未绑定计划仍走旧账单路由，不提交同步命令', async () => {
    const calls = installFetch({ bound: false });
    const created = await createExpense('p1', expense);
    expect(created.id).toBe('e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/expenses',
    ]);
    calls.length = 0;
    await deleteExpense('p1', 'e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'DELETE /api/plans/p1/expenses/e1',
    ]);
    calls.length = 0;
    const restored = await restoreExpense('p1', 'e1');
    expect(restored.id).toBe('e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/expenses/e1/restore',
    ]);
  });

  it('旧写时并发进入绑定：重新读取基线改走命令，不再调用旧路由', async () => {
    const calls = installFetch({ bindRace: true });
    const created = await createExpense('p1', expense);
    expect(created.id).toBe('e1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/expenses',
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/sync-commands',
    ]);
    expect((calls[3]!.body as { command: string }).command).toBe('expense.create');
  });
});
