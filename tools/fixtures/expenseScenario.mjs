/**
 * 固定顺序用于分配余数；各宿主用实际成员 ID 替换角色，不共享业务实现。
 * @satisfies {import('./expenseScenario.d.mts').ExpenseScenario}
 */
export const expenseScenario = {
  members: [
    { role: 'owner', display_name: '小林' },
    { role: 'admin', display_name: '阿青' },
    { role: 'participant', display_name: '小周' },
  ],
  bills: [
    {
      key: 'lunch',
      payerRole: 'owner',
      input: {
        occurred_on: '2031-05-01',
        phase_auto: true,
        category: '餐饮',
        payment_method: '微信',
        amount: 26800,
        currency: 'CNY',
        unit_basis: 'per_group',
        unit_price: 26800,
        quantity: 1,
        split_mode: 'equal',
        note: '青川老街午餐',
      },
    },
    {
      key: 'shuttle',
      payerRole: 'admin',
      input: {
        occurred_on: '2031-05-02',
        phase_auto: true,
        category: '当地交通',
        payment_method: '支付宝',
        amount: 16400,
        currency: 'CNY',
        unit_basis: 'per_group',
        unit_price: 16400,
        quantity: 1,
        split_mode: 'equal',
        note: '云岭景区接驳',
      },
    },
  ],
  // 独立手算（分）：午餐 3 × 8933 + 1，接驳 3 × 5466 + 2；余数给靠前成员。
  expected: {
    bills: {
      lunch: { amountCents: 26800, shares: { owner: 8934, admin: 8933, participant: 8933 } },
      shuttle: { amountCents: 16400, shares: { owner: 5467, admin: 5467, participant: 5466 } },
    },
    totalCents: 43200,
    averageCents: 14400,
    due: { owner: 14401, admin: 14400, participant: 14399 },
    paid: { owner: 26800, admin: 16400, participant: 0 },
    net: { owner: 12399, admin: 2000, participant: -14399 },
    transfers: [
      { from: 'participant', to: 'owner', amount: 12399 },
      { from: 'participant', to: 'admin', amount: 2000 },
    ],
  },
};
