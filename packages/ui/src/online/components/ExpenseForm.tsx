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

import { useEffect, useMemo, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import './expenseEntry.css';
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
import { computeTotal } from '@tripatlas/core/money';
import { parseYuanToCents } from '@tripatlas/core/format';
import { SplitSumMismatchError } from '@tripatlas/core/split';
import PlatformDatePicker from './PlatformDatePicker.js';
import { computeShares, sharesToRecord } from '../lib/expenseShares.js';
import { money, newId } from '../lib/format.js';
import { todayIso } from '../lib/date.js';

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
  onDirtyChange?: (dirty: boolean) => void;
  /** 提交中。 */
  busy?: boolean;
  /** 写入失败时保留表单，在操作区旁持续显示原因。 */
  saveError?: string | null;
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

/** 整数分转金额输入文本（去掉末尾多余的 0，便于编辑回填）。 */
function formatCentsText(cents: number): string {
  const abs = Math.abs(Math.trunc(cents));
  const yuan = Math.floor(abs / 100);
  const rest = abs % 100;
  const sign = cents < 0 ? '-' : '';
  if (rest === 0) return `${sign}${yuan}`;
  const decimals = rest % 10 === 0 ? String(rest / 10) : String(rest).padStart(2, '0');
  return `${sign}${yuan}.${decimals}`;
}

/** 份额 → 比例输入文本（百分比，最多 4 位小数）。 */
function formatRatioPercent(shareCents: number, totalCents: number): string {
  if (!Number.isFinite(shareCents) || !Number.isFinite(totalCents) || totalCents <= 0) return '';
  return String(Number(((shareCents / totalCents) * 100).toFixed(4)));
}

/** 比例输入（百分比，最多 4 位小数）解析为整数权重，避开浮点比例。 */
function parseRatioWeight(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return null;
  const [wholePart, fractionPart = ''] = trimmed.split('.');
  const whole = Number(wholePart);
  const fraction = Number(fractionPart.padEnd(4, '0'));
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(fraction)) return null;
  const weight = whole * 10_000 + fraction;
  return Number.isSafeInteger(weight) ? weight : null;
}

/** 当前有效成员。 */
function activeMembersOf(members: readonly Member[]): Member[] {
  return members.filter((member) => member.status === 'active');
}

/** 编辑回填：排除成员 id。 */
function initialExcludedIds(members: readonly Member[], initial: Expense | null): string[] {
  if (!initial || initial.split_mode !== 'equal') return [];
  const participants = new Set(initial.participants);
  return activeMembersOf(members)
    .filter((member) => !participants.has(member.id))
    .map((member) => member.id);
}

/** 编辑回填：指定金额输入文本。 */
function initialAmountTexts(members: readonly Member[], initial: Expense | null): Record<string, string> {
  if (!initial || initial.split_mode !== 'by_amount') return {};
  const texts: Record<string, string> = {};
  for (const member of activeMembersOf(members)) {
    const share = initial.shares[member.id];
    if (typeof share === 'number') texts[member.id] = formatCentsText(share);
  }
  return texts;
}

/** 编辑回填：比例输入文本。 */
function initialRatioTexts(members: readonly Member[], initial: Expense | null): Record<string, string> {
  if (!initial || initial.split_mode !== 'by_ratio') return {};
  const texts: Record<string, string> = {};
  for (const member of activeMembersOf(members)) {
    const share = initial.shares[member.id];
    if (typeof share === 'number') texts[member.id] = formatRatioPercent(share, initial.amount);
  }
  return texts;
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
  saveError,
  onCancel,
  onDirtyChange,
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
  const [unitPriceYuan, setUnitPriceYuan] = useState<string>(() =>
    initial ? formatCentsText(initial.unit_price ?? initial.amount) : '',
  );
  const [quantity, setQuantity] = useState<string>(
    initial?.quantity !== undefined ? String(initial.quantity) : '1',
  );
  const [splitMode, setSplitMode] = useState<SplitMode>(initial?.split_mode ?? 'equal');
  const [excluded, setExcluded] = useState<string[]>(() => initialExcludedIds(members, initial));
  const [amounts, setAmounts] = useState<Record<string, string>>(() => initialAmountTexts(members, initial));
  const [ratios, setRatios] = useState<Record<string, string>>(() => initialRatioTexts(members, initial));
  const [note, setNote] = useState(initial?.note ?? '');
  const [budgetItemId, setBudgetItemId] = useState<string>(initial?.budget_item_id ?? '');
  // 比较打开时的值，编辑已有账单或改回原值时不打扰。
  const draft = onDirtyChange && JSON.stringify([
    occurredOn, category, paymentMethod, payerId, basis, unitPriceYuan.trim(), quantity.trim(),
    splitMode, [...excluded].sort(), amounts, ratios, note.trim(), budgetItemId,
  ]);
  const [originalDraft] = useState(draft);
  const dirty = draft !== originalDraft;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  const [submitted, setSubmitted] = useState(false);
  /** 同步提交锁：在父组件 busy 重渲染前挡住同一事件循环内的重复提交。 */
  const submitLockRef = useRef(false);
  useEffect(() => {
    if (!busy) submitLockRef.current = false;
  }, [busy]);

  const activeMembers = useMemo(
    () => members.filter((member) => member.status === 'active'),
    [members],
  );
  const initialRatios = useMemo(() => initialRatioTexts(members, initial), [members, initial]);

  const priceInput = useMemo((): { cents: number; error: string | null } => {
    const trimmed = unitPriceYuan.trim();
    if (trimmed === '') return { cents: 0, error: '请输入金额' };
    const cents = parseYuanToCents(trimmed);
    if (cents === null) return { cents: 0, error: '请输入正确的金额（最多两位小数）' };
    return { cents, error: null };
  }, [unitPriceYuan]);
  const unitPriceCents = priceInput.cents;
  const unitPriceError = priceInput.error;
  const visibleUnitPriceError =
    unitPriceError && (submitted || unitPriceYuan.trim() !== '') ? unitPriceError : null;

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
    return activeMembers
      .map((member) => member.id)
      .filter((id) => splitMode !== 'equal' || !excluded.includes(id));
  }, [activeMembers, excluded, splitMode]);

  /**
   * 编辑原样保存：输入未改变分摊配置且总额与成员集合未变时，直接沿用已有 shares，
   * 避免比例百分比回填后的四舍五入造成 1 分钱漂移。
   */
  const pristineShares = useMemo((): Record<string, number> | null => {
    if (!initial || initial.split_mode !== splitMode || splitMode === 'exclude_all') return null;
    if (initial.amount !== totalCents) return null;
    if (activeMembers.length === 0) return null;
    const activeIdSet = new Set(activeMembers.map((member) => member.id));
    for (const key of Object.keys(initial.shares)) {
      if (!activeIdSet.has(key)) return null;
    }
    let shareSum = 0;
    for (const member of activeMembers) {
      const share = initial.shares[member.id] ?? 0;
      if (!Number.isSafeInteger(share) || share < 0) return null;
      shareSum += share;
    }
    if (shareSum !== totalCents) return null;
    if (splitMode === 'by_amount') {
      for (const member of activeMembers) {
        const text = (amounts[member.id] ?? '').trim();
        const cents = text === '' ? 0 : parseYuanToCents(text);
        if (cents !== (initial.shares[member.id] ?? 0)) return null;
      }
    } else if (splitMode === 'by_ratio') {
      for (const member of activeMembers) {
        const text = (ratios[member.id] ?? '').trim();
        const weight = text === '' ? 0 : parseRatioWeight(text);
        const initialWeight = parseRatioWeight(initialRatios[member.id] ?? '');
        if (weight === null || initialWeight === null || weight !== initialWeight) return null;
      }
    } else if (splitMode === 'equal') {
      const expected = [...initial.participants].sort();
      const current = [...participantIds].sort();
      if (expected.length !== current.length || expected.some((id, index) => id !== current[index])) {
        return null;
      }
    }
    return initial.shares;
  }, [activeMembers, amounts, initial, initialRatios, participantIds, ratios, splitMode, totalCents]);

  /**
   * 份额预览。
   *
   * 分摊算法（共享包）产出原生形状 `Share[]`，
   * 这里再投影成账单的 `shares` 存储形状（成员 id → 金额）。
   */
  const sharesResult = useMemo((): { shares: Record<string, number>; error: string | null } => {
    if (activeMembers.length === 0) return { shares: {}, error: '暂无可用成员' };
    if (splitMode === 'equal' && participantIds.length === 0) {
      return { shares: {}, error: '至少保留一位参与分摊的成员，或改为个人支出' };
    }
    if (pristineShares) return { shares: pristineShares, error: null };
    try {
      if (splitMode === 'by_amount') {
        const parsed: Record<string, number> = {};
        for (const member of activeMembers) {
          const text = (amounts[member.id] ?? '').trim();
          if (text === '') {
            parsed[member.id] = 0;
            continue;
          }
          const cents = parseYuanToCents(text);
          if (cents === null) {
            return { shares: {}, error: '指定金额格式不正确（最多两位小数）' };
          }
          parsed[member.id] = cents;
        }
        return {
          shares: sharesToRecord(
            computeShares(totalCents, 'by_amount', participantIds, { amounts: parsed }),
          ),
          error: null,
        };
      }
      if (splitMode === 'by_ratio') {
        const parsed: Record<string, number> = {};
        for (const member of activeMembers) {
          const text = (ratios[member.id] ?? '').trim();
          if (text === '') {
            parsed[member.id] = 0;
            continue;
          }
          const weight = parseRatioWeight(text);
          if (weight === null) {
            return { shares: {}, error: '比例格式不正确（最多四位小数）' };
          }
          parsed[member.id] = weight;
        }
        return {
          shares: sharesToRecord(
            computeShares(totalCents, 'by_ratio', participantIds, { ratios: parsed }),
          ),
          error: null,
        };
      }
      if (splitMode === 'exclude_all') {
        return {
          shares: sharesToRecord(computeShares(totalCents, 'exclude_all', participantIds)),
          error: null,
        };
      }
      return { shares: sharesToRecord(computeShares(totalCents, 'equal', participantIds)), error: null };
    } catch (error) {
      if (error instanceof SplitSumMismatchError) {
        return {
          shares: {},
          error: `指定金额之和 ${money(error.actual)} 与总额 ${money(error.expected)} 不一致`,
        };
      }
      return { shares: {}, error: error instanceof Error ? error.message : '分摊金额无效' };
    }
  }, [activeMembers, amounts, participantIds, pristineShares, ratios, splitMode, totalCents]);

  const shares = sharesResult.shares;
  const shareError = sharesResult.error;
  const hasShareInput =
    splitMode === 'by_amount'
      ? activeMembers.some((member) => (amounts[member.id] ?? '').trim() !== '')
      : splitMode === 'by_ratio'
        ? activeMembers.some((member) => (ratios[member.id] ?? '').trim() !== '')
          : splitMode === 'equal'
          ? excluded.length > 0
          : false;
  const visibleShareError = shareError && (submitted || hasShareInput) ? shareError : null;

  const dateMin = dayDates.length > 0 ? dayDates[0] : undefined;
  const dateMax = dayDates.length > 0 ? dayDates[dayDates.length - 1] : undefined;
  const dateOutOfRange =
    dateMin !== undefined && dateMax !== undefined && occurredOn !== ''
      ? occurredOn < dateMin || occurredOn > dateMax
      : false;

  /** 提交。 */
  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy || submitLockRef.current) return;
    submitLockRef.current = true;
    setSubmitted(true);
    if (!payerId || !occurredOn) {
      submitLockRef.current = false;
      return;
    }
    if (unitPriceError || shareError) {
      submitLockRef.current = false;
      return;
    }
    const effectiveParticipants =
      splitMode === 'exclude_all'
        ? activeMembers.map((member) => member.id)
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
    let result: void | Promise<void>;
    try {
      result = onSubmit(expense);
    } catch (cause) {
      submitLockRef.current = false;
      throw cause;
    }
    if (result && typeof result.then === 'function') {
      void result.then(
        () => {
          submitLockRef.current = false;
        },
        () => {
          submitLockRef.current = false;
        },
      );
    }
  };

  return (
    <form onSubmit={handleSubmit} data-testid="expense-form" className="ta-expense-form">
      <div className="ta-expense-form__body ta-entry">
        {/* 金额优先：先确认「多少钱 / 怎么计价」，再补日期、类别与分摊人 */}
        <section className="ta-expense-form__section">
          <TextField
            className="ta-expense-form__amount-field"
            label={basis === 'per_group' ? '金额（元）' : '单价（元）'}
            type="number"
            placeholder="0.00"
            InputLabelProps={{ shrink: true }}
            InputProps={{ startAdornment: <span className="ta-entry-yen" aria-hidden="true">¥</span> }}
            value={unitPriceYuan}
            onChange={(event) => setUnitPriceYuan(event.target.value)}
            inputProps={{ inputMode: 'decimal', min: 0, step: '0.01', 'data-testid': 'expense-unit-price' }}
            error={visibleUnitPriceError !== null}
            helperText={visibleUnitPriceError ?? undefined}
            required
          />
          <div className="ta-entry-rows">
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
          <div className="ta-expense-form__total" data-testid="expense-basis-hint">
            <span>{basisHint(category, basis).replace(/\*\*/g, '')}</span>
            <b>总额 {money(totalCents)}</b>
          </div>
        </section>

        <section className="ta-expense-form__section">
          <div className="ta-expense-form__section-title">基本信息</div>
          <div className="ta-entry-rows">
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
          <div className="ta-entry-rows">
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
            <div className="ta-expense-form__splits-title">
              {splitMode === 'equal' ? `参与分摊（${participantIds.length} 人）` : '分摊明细'}
            </div>
            {splitMode === 'exclude_all' ? (
              <div className="ta-muted ta-small" role="note">
                个人支出：不参与团队结算，也不会产生其他成员的应收应付。
              </div>
            ) : null}
            <div className="ta-expense-form__split-list">
              {activeMembers.map((member) => {
                const Row = splitMode === 'equal' ? 'label' : 'div';
                return (
                  <Row key={member.id} className="ta-expense-splitrow">
                    {splitMode === 'equal' ? (
                      <input
                        type="checkbox"
                        aria-label={`${member.display_name}参与分摊`}
                        checked={!excluded.includes(member.id)}
                        onChange={(event) => {
                          const participating = event.currentTarget.checked;
                          setExcluded(prev => participating
                            ? prev.filter(id => id !== member.id)
                            : [...prev, member.id]);
                        }}
                      />
                    ) : null}
                    <span className="ta-expense-splitrow__name">{member.display_name}</span>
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
                        inputProps={{ min: 0, step: 'any' }}
                      />
                    ) : null}
                    <span className="ta-expense-splitrow__share" data-testid={`expense-share-${member.id}`}>
                      {money(shares[member.id] ?? 0)}
                    </span>
                  </Row>
                );
              })}
            </div>
            {visibleShareError ? (
              <div
                className="ta-notice ta-notice--danger"
                role="alert"
                data-testid="expense-share-error"
              >
                {visibleShareError}
              </div>
            ) : null}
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

      {saveError ? <Alert severity="error" sx={{ overflowWrap: 'anywhere' }}>{saveError}</Alert> : null}
      <div className="ta-expense-form__actions">
        {onCancel ? (
          <Button type="button" variant="outlined" onClick={onCancel} data-testid="expense-cancel">
            取消
          </Button>
        ) : null}
        <Button type="submit" variant="contained" disabled={busy} data-testid="expense-submit">
          {saveError ? '重试保存' : '保存'}
        </Button>
      </div>
    </form>
  );
}

export default ExpenseForm;
