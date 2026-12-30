import type { Expense, MemberRole } from '@tripatlas/core/contracts';

type BillKey = 'lunch' | 'shuttle';
type BillInput = Required<Pick<Expense,
  'occurred_on' | 'phase_auto' | 'category' | 'payment_method' | 'amount' | 'currency' |
  'unit_basis' | 'unit_price' | 'quantity' | 'split_mode' | 'note'
>>;
type RoleAmounts = Readonly<Record<MemberRole, number>>;

export interface ExpenseScenario {
  readonly members: readonly { readonly role: MemberRole; readonly display_name: string }[];
  readonly bills: readonly {
    readonly key: BillKey;
    readonly payerRole: MemberRole;
    readonly input: Readonly<BillInput>;
  }[];
  readonly expected: {
    readonly bills: Readonly<Record<BillKey, { readonly amountCents: number; readonly shares: RoleAmounts }>>;
    readonly totalCents: number;
    readonly averageCents: number;
    readonly due: RoleAmounts;
    readonly paid: RoleAmounts;
    readonly net: RoleAmounts;
    readonly transfers: readonly { readonly from: MemberRole; readonly to: MemberRole; readonly amount: number }[];
  };
}

export const expenseScenario: ExpenseScenario;
