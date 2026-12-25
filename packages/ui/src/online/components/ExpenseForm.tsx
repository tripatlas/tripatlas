/**
 * 账单表单（记一笔）。
 * ---------------------------------------------------------------
 * 【口径口径】金额计算**全部**来自 `@tripatlas/core`：
 * - 总额：`computeTotal(basis, unitPrice, quantity)` —— 全系统唯一做
 * 「单价 × 人数」的地方，**只在录入时发生一次**；
 * - 份额：`splitEqual` / `splitByAmount` / `splitByRatio` / `splitExcludeAll`；
 * - `per_group`（住宿整间、整桌）**不随人数翻倍**。
 *
 * 【提示行】住宿 / 城际交通等类别的口径差异必须显式提示。
 */

import { useMemo, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import {
  EXPENSE_CATEGORIES,
  PAYMENT_METHODS,
  SPLIT_MODES,
  SPLIT_MODE_LABELS,
} from '@tripatlas/core/constants';
import type {
  BudgetItem,
  Expense,
  ExpenseCategory,
  Member,
  PaymentMethod,
  SplitMode,
  UnitBasis,
} from '@tripatlas/core/types';
import { computeTotal, yuanToCents } from '@tripatlas/core/money';
import PlatformDatePicker from './PlatformDatePicker.js';
import { computeShares, sharesToRecord } from '../lib/expenseShares.js';
import { money } from '../lib/format.js';
import { todayIso } from '../lib/date.js';
import { newId } from '../lib/format.js';

/** 账单表单属性。 */
export interface ExpenseFormProps {
  /** 团队成员。 */
  members: readonly Member[];
  /** 初始值（编辑场景）。 */
  initial?: Expense | null;
  /** 默认付款人。 */
  defaultPayerId?: string;
  /** 当前行程版本的预算项（用于可选关联；缺省时不显示关联选择）。 */
  budgetItems?: readonly BudgetItem[];
  /** 新建账单时的默认日期（计划内记账默认落在行程日；缺省回退今天）。 */
  defaultDate?: string;
  /** 行程日期区间（升序；用于日期输入的限制与提示）。 */
  dayDates?: readonly string[];
  /** 提交回调。 */
  onSubmit: (expense: Expense) => void | Promise<void>;
  /** 取消回调。 */
  onCancel?: () => void;
  /** 提交中。 */
  busy?: boolean;
}

/** 口径说明文案。 */
function basisHint(category: ExpenseCategory, basis: UnitBasis): string {
  if (basis === 'per_group') {
    return '整组计价：总额**不随人数翻倍**（如住宿按间、餐饮按桌）。';
  }
  if (basis === 'per_item') {
    return '按件计价：总额 = 单价 × 件数。';
  }
  if (category === '城际交通' || category === '当地交通' || category === '门票') {
    return '按人计价：总额 = 单价 × 人数（与整组录入 ¥3600 完全等价）。';
  }
  return '按人计价：总额 = 单价 × 人数。';
}

/** 账单表单。 */
export function ExpenseForm({
  members,
  initial = null,
  defaultPayerId,
  budgetItems = [],
  defaultDate,
  dayDates = [],
  onSubmit,
  onCancel,
  busy = false,
}: ExpenseFormProps): JSX.Element {
  const [occurredOn, setOccurredOn] = useState(
    initial?.occurred_on ?? defaultDate ?? todayIso(),
  );
  const [category, setCategory] = useState<ExpenseCategory>(initial?.category ?? '餐饮');
  // 默认「未指定」：路上随手记一笔时不该被迫先选渠道
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    initial?.payment_method ?? '未指定',
  );
  const [payerId, setPayerId] = useState<string>(
    initial?.payer_id ?? defaultPayerId ?? members[0]?.id ?? '',
  );
  const [basis, setBasis] = useState<UnitBasis>(initial?.unit_basis ?? 'per_group');
  const [unitPriceYuan, setUnitPriceYuan] = useState<string>(
    initial?.unit_price !== undefined ? String(initial.unit_price / 100) : '',
  );
  const [quantity, setQuantity] = useState<string>(
    initial?.quantity !== undefined ? String(initial.quantity) : '1',
  );
  const [splitMode, setSplitMode] = useState<SplitMode>(initial?.split_mode ?? 'equal');
  const [excluded, setExcluded] = useState<string[]>([]);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [ratios, setRatios] = useState<Record<string, string>>({});
  const [note, setNote] = useState(initial?.note ?? '');
  const [budgetItemId, setBudgetItemId] = useState<string>(initial?.budget_item_id ?? '');

  const activeMembers = useMemo(
    () => members.filter((member) => member.status === 'active'),
    [members],
  );

  const unitPriceCents = useMemo(() => {
    const value = Number.parseFloat(unitPriceYuan);
    if (!Number.isFinite(value) || value < 0) return 0;
    return yuanToCents(Math.round(value));
  }, [unitPriceYuan]);

  const quantityNumber = useMemo(() => {
    const value = Number.parseInt(quantity, 10);
    return Number.isFinite(value) && value > 0 ? value : 1;
  }, [quantity]);

  const totalCents = useMemo(
    () => computeTotal(basis, unitPriceCents, quantityNumber),
    [basis, unitPriceCents, quantityNumber],
  );

  /** 参与分摊的成员 id。 */
  const participantIds = useMemo(() => {
    if (splitMode === 'exclude_all') {
      return activeMembers.map((member) => member.id);
    }
    return activeMembers.map((member) => member.id);
  }, [activeMembers, splitMode]);

  /**
   * 份额预览。
   *
   * 分摊算法（共享包）产出原生形状 `Share[]`，
   * 这里再投影成账单的 `shares` 存储形状（成员 id → 金额）。
   */
  const shares = useMemo(() => {
    try {
      if (splitMode === 'by_amount') {
        const parsed: Record<string, number> = {};
        for (const member of activeMembers) {
          const value = Number.parseFloat(amounts[member.id] ?? '0');
          parsed[member.id] = yuanToCents(Math.round(Number.isFinite(value) ? value : 0));
        }
        return sharesToRecord(
          computeShares(totalCents, 'by_amount', participantIds, { amounts: parsed }),
        );
      }
      if (splitMode === 'by_ratio') {
        const parsed: Record<string, number> = {};
        for (const member of activeMembers) {
          const value = Number.parseFloat(ratios[member.id] ?? '0');
          parsed[member.id] = Number.isFinite(value) ? value : 0;
        }
        return sharesToRecord(
          computeShares(totalCents, 'by_ratio', participantIds, { ratios: parsed }),
        );
      }
      if (splitMode === 'exclude_all') {
        return sharesToRecord(
          computeShares(totalCents, 'exclude_all', participantIds, { excluded }),
        );
      }
      return sharesToRecord(computeShares(totalCents, 'equal', participantIds));
    } catch {
      return {} as Record<string, number>;
    }
  }, [activeMembers, amounts, excluded, participantIds, ratios, splitMode, totalCents]);

  const dateMin = dayDates.length > 0 ? dayDates[0] : undefined;
  const dateMax = dayDates.length > 0 ? dayDates[dayDates.length - 1] : undefined;
  const dateOutOfRange =
    dateMin !== undefined && dateMax !== undefined && occurredOn !== ''
      ? occurredOn < dateMin || occurredOn > dateMax
      : false;

  /** 提交。 */
  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!payerId || !occurredOn) return;
    const effectiveParticipants =
      splitMode === 'exclude_all'
        ? participantIds.filter((id) => !excluded.includes(id))
        : participantIds;
    const expense: Expense = {
      id: initial?.id ?? newId('exp'),
      occurred_on: occurredOn,
      phase_auto: initial?.phase_auto ?? true,
      category,
      payment_method: paymentMethod,
      payer_id: payerId,
      amount: totalCents,
      currency: 'CNY',
      unit_basis: basis,
      ...(basis !== 'per_group'
        ? { unit_price: unitPriceCents, quantity: quantityNumber }
        : {}),
      split_mode: splitMode,
      participants: effectiveParticipants,
      shares,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(initial?.phase_id ? { phase_id: initial.phase_id } : {}),
      budget_item_id: budgetItemId === '' ? null : budgetItemId,
      ...(initial?.node_key ? { node_key: initial.node_key } : {}),
    } as Expense;
    void onSubmit(expense);
  };

  return (
    <form onSubmit={handleSubmit} data-testid="expense-form" className="ta-expense-form">
      <div className="ta-expense-form__body">
        {/* 金额优先：先确认「多少钱 / 怎么计价」，再补日期、类别与分摊人 */}
        <section className="ta-expense-form__section">
          <div className="ta-expense-form__section-title">金额</div>
          <div className="ta-grid-auto">
            <TextField
              label="计价口径"
              select
              value={basis}
              onChange={(event) => setBasis(event.target.value as UnitBasis)}
              SelectProps={{ inputProps: { 'data-testid': 'expense-basis' } }}
            >
              <MenuItem value="per_group">整组 / 整间（不随人数翻倍）</MenuItem>
              <MenuItem value="per_person">按人（单价 × 人数）</MenuItem>
              <MenuItem value="per_item">按件（单价 × 件数）</MenuItem>
            </TextField>
            <TextField
              className="ta-expense-form__amount-field"
              label={basis === 'per_group' ? '金额（元）' : '单价（元）'}
              type="number"
              value={unitPriceYuan}
              onChange={(event) => setUnitPriceYuan(event.target.value)}
              inputProps={{ min: 0, step: '0.01', 'data-testid': 'expense-unit-price' }}
              required
            />
            {basis !== 'per_group' ? (
              <TextField
                label={basis === 'per_person' ? '人数' : '件数'}
                type="number"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                inputProps={{ min: 1, step: 1, 'data-testid': 'expense-quantity' }}
              />
            ) : null}
          </div>
          <div className="ta-notice ta-notice--info ta-expense-form__total" data-testid="expense-basis-hint">
            <span>{basisHint(category, basis).replace(/\*\*/g, '')}</span>
            <b>总额 {money(totalCents)}</b>
          </div>
        </section>

        <section className="ta-expense-form__section">
          <div className="ta-expense-form__section-title">基本信息</div>
          <div className="ta-grid-auto">
            <PlatformDatePicker
              label="日期"
              value={occurredOn}
              onChange={setOccurredOn}
              min={dateMin}
              max={dateMax}
              required
              error={dateOutOfRange}
              helperText={
                dateOutOfRange ? '不在本次行程日期内，将计入「其他日期记账」' : undefined
              }
              testId="expense-date"
            />
            <TextField
              label="类别"
              select
              value={category}
              onChange={(event) => {
                const next = event.target.value as ExpenseCategory;
                setCategory(next);
                // 类别与预算项联动：原关联预算项不属于新类别时清空，避免「类别城际交通、预算挂住宿」。
                setBudgetItemId((prev) => {
                  if (prev === '') return '';
                  const hit = budgetItems.find((item) => item.id === prev);
                  return hit && hit.category === next ? prev : '';
                });
              }}
            >
              {EXPENSE_CATEGORIES.map((item) => (
                <MenuItem key={item} value={item}>
                  {item}
                </MenuItem>
              ))}
            </TextField>
            {budgetItems.length > 0 ? (
              <TextField
                label="关联预算项（可选）"
                select
                InputLabelProps={{ shrink: true }}
                value={budgetItemId}
                onChange={(event) => {
                  const next = event.target.value;
                  setBudgetItemId(next);
                  const hit = budgetItems.find((item) => item.id === next);
                  if (hit) setCategory(hit.category as ExpenseCategory);
                }}
                SelectProps={{
                  displayEmpty: true,
                  inputProps: { 'data-testid': 'expense-budget-item' },
                }}
              >
                <MenuItem value="">不关联</MenuItem>
                {budgetItems
                  .filter((item) => item.category === category || (item.id && item.id === budgetItemId))
                  .map((item, index) => (
                    <MenuItem key={item.id ?? `item-${index}`} value={item.id ?? ''} disabled={!item.id}>
                      D{item.day_no} · {item.category} · {item.item} · ¥{item.low}
                      {item.high !== item.low ? `–${item.high}` : ''}
                    </MenuItem>
                  ))}
              </TextField>
            ) : null}
          </div>
        </section>

        <section className="ta-expense-form__section">
          <div className="ta-expense-form__section-title">付款与分摊</div>
          <div className="ta-grid-auto">
            <TextField
              label="付款人"
              select
              value={payerId}
              onChange={(event) => setPayerId(event.target.value)}
            >
              {activeMembers.map((member) => (
                <MenuItem key={member.id} value={member.id}>
                  {member.display_name}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              label="支付方式"
              select
              value={paymentMethod}
              onChange={(event) => setPaymentMethod(event.target.value as PaymentMethod)}
            >
              {PAYMENT_METHODS.map((item) => (
                <MenuItem key={item} value={item}>
                  {item}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              label="分摊方式"
              select
              value={splitMode}
              onChange={(event) => setSplitMode(event.target.value as SplitMode)}
              SelectProps={{ inputProps: { 'data-testid': 'expense-split-mode' } }}
            >
              {SPLIT_MODES.map((item) => (
                <MenuItem key={item} value={item}>
                  {SPLIT_MODE_LABELS[item]}
                </MenuItem>
              ))}
            </TextField>
          </div>
          <div className="ta-expense-form__splits">
            <div className="ta-muted ta-small ta-expense-form__splits-title">分摊明细</div>
            <div className="ta-expense-form__split-list">
              {activeMembers.map((member) => {
                const excludedHere = excluded.includes(member.id);
                return (
                  <div key={member.id} className="ta-expense-splitrow">
                    <span className="ta-expense-splitrow__name">{member.display_name}</span>
                    {splitMode === 'exclude_all' ? (
                      <label className="ta-expense-splitrow__exclude">
                        <input
                          type="checkbox"
                          checked={excludedHere}
                          onChange={(event) =>
                            setExcluded((prev) =>
                              event.target.checked
                                ? [...prev, member.id]
                                : prev.filter((id) => id !== member.id),
                            )
                          }
                        />
                        排除
                      </label>
                    ) : null}
                    {splitMode === 'by_amount' ? (
                      <TextField
                        label="指定金额（元）"
                        type="number"
                        size="small"
                        value={amounts[member.id] ?? ''}
                        onChange={(event) =>
                          setAmounts((prev) => ({ ...prev, [member.id]: event.target.value }))
                        }
                        inputProps={{ min: 0, step: '0.01' }}
                      />
                    ) : null}
                    {splitMode === 'by_ratio' ? (
                      <TextField
                        label="比例（%）"
                        type="number"
                        size="small"
                        value={ratios[member.id] ?? ''}
                        onChange={(event) =>
                          setRatios((prev) => ({ ...prev, [member.id]: event.target.value }))
                        }
                        inputProps={{ min: 0, step: '1' }}
                      />
                    ) : null}
                    <span className="ta-expense-splitrow__share" data-testid={`expense-share-${member.id}`}>
                      {money(shares[member.id] ?? 0)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <section className="ta-expense-form__section">
          <div className="ta-expense-form__section-title">备注</div>
          <TextField
            label="备注"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            multiline
            minRows={2}
            fullWidth
          />
        </section>
      </div>

      <div className="ta-expense-form__actions">
        {onCancel ? (
          <Button type="button" variant="outlined" onClick={onCancel} data-testid="expense-cancel">
            取消
          </Button>
        ) : null}
        <Button type="submit" variant="contained" disabled={busy} data-testid="expense-submit">
          保存
        </Button>
      </div>
    </form>
  );
}

export default ExpenseForm;
