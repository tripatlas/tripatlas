import { expect, it } from 'vitest';
import { personalStats } from '@tripatlas/core/split';
import { expenseScenario } from '../fixtures/expenseScenario.mjs';
import { createFixtureServices } from './src/fixtureData.js';

it('matches the hand-calculated two-bill scenario in integer cents', async () => {
  const { expected } = expenseScenario;
  const services = createFixtureServices();
  const [plans, members, bills, settlement] = await Promise.all([
    services.plans.listPlans(),
    services.members.listMembers('p1'),
    services.expenses.listExpensesAll('p1'),
    services.expenses.getSettlementSnapshot('p1'),
  ]);
  expect(plans.map((plan) => plan.expense_total_cents)).toEqual([expected.totalCents]);
  expect(members.map((member) => member.role)).toEqual(['owner', 'admin', 'participant']);
  const roleById = new Map(members.map(({ id, role }) => [id, role]));
  expect(bills).toHaveLength(2);
  for (const [id, key] of [['e1', 'lunch'], ['e2', 'shuttle']]) {
    const bill = bills.find((item) => item.id === id);
    expect(bill).toMatchObject({
      amount: expected.bills[key].amountCents,
      amount_cny: expected.bills[key].amountCents,
      currency: 'CNY',
      unit_basis: 'per_group',
      quantity: 1,
      split_mode: 'equal',
    });
    expect(Object.fromEntries(Object.entries(bill.shares).map(([memberId, amount]) => [roleById.get(memberId), amount])))
      .toEqual(expected.bills[key].shares);
  }
  expect(personalStats(bills, members)).toMatchObject({
    team_total: expected.totalCents,
    team_per_capita: expected.averageCents,
    share_total: expected.totalCents,
    share_per_capita: expected.averageCents,
  });
  expect(settlement).toMatchObject({ complete: true, balanced: true });
  for (const field of ['due', 'paid', 'net']) {
    expect(Object.fromEntries(settlement.balances.map((row) => [roleById.get(row.member_id), row[field]])))
      .toEqual(expected[field]);
  }
  expect(settlement.transfers.map(({ from, to, amount }) => ({ from: roleById.get(from), to: roleById.get(to), amount })))
    .toEqual(expected.transfers);
});
