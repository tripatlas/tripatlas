import { useEffect, useId, useRef, type Ref } from 'react';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormGroup from '@mui/material/FormGroup';
import TextField from '@mui/material/TextField';
import type { Member } from '@tripatlas/core/types';
import { computeShares } from '../lib/expenseShares.js';
import { billMoney } from '../lib/format.js';

interface PaymentSummaryProps {
  payer: Member | undefined;
  myMemberId: string;
  memberCount: number;
  participantIds: readonly string[];
  totalCents: number | null;
  disabled: boolean;
  modifyRef: Ref<HTMLButtonElement>;
  onModify: () => void;
}

export function RecordPaymentSummary({
  payer, myMemberId, memberCount, participantIds, totalCents, disabled, modifyRef, onModify,
}: PaymentSummaryProps): JSX.Element {
  const shares = totalCents && totalCents > 0 ? computeShares(totalCents, 'equal', participantIds) : [];
  const firstShare = shares[0]?.amount;
  return (
    <div className="ta-rec__actions">
      <span className="ta-rec__hint" data-testid="record-payment-summary">
        {payer ? (payer.id === myMemberId ? '我付款' : `${payer.display_name}付款`) : '付款人未确认'}
        {' · '}{participantIds.length > 0 && participantIds.length === memberCount ? '全员参与' : `${participantIds.length} 人参与`}
        {firstShare !== undefined && (shares.every((share) => share.amount === firstShare)
          ? ` · 每人 ${billMoney(firstShare)}` : ' · 按分均摊（含尾差）')}
      </span>
      <Button ref={modifyRef} size="small" disabled={disabled} onClick={onModify}>修改</Button>
    </div>
  );
}

interface PaymentDetailsProps {
  members: readonly Member[];
  payerId: string;
  participantIds: readonly string[];
  onPayerChange: (id: string) => void;
  onParticipantsChange: (ids: string[]) => void;
  disabled: boolean;
}

/** 在同一记账面板内编辑付款人与均分范围，不创建或提交另一份表单。 */
export function RecordPaymentDetails({
  members, payerId, participantIds, onPayerChange, onParticipantsChange, disabled,
}: PaymentDetailsProps): JSX.Element {
  const payerRef = useRef<HTMLSelectElement>(null);
  const heading = useId();
  useEffect(() => { payerRef.current?.focus(); }, []);

  return (
    <section className="ta-expense-form__section" aria-labelledby={heading}>
      <h3 id={heading} className="ta-expense-form__section-title">付款与分摊</h3>
      <TextField
        select fullWidth size="small" label="付款人" value={payerId} disabled={disabled}
        id={`${heading}-payer`} inputRef={payerRef}
        SelectProps={{ native: true }}
        onChange={(event) => onPayerChange(event.target.value)}
      >
        <option value="" disabled>请选择付款人</option>
        {members.map((member) => <option key={member.id} value={member.id}>{member.display_name}</option>)}
      </TextField>
      <FormGroup role="group" aria-label="参与者（均分）">
        <span className="ta-expense-form__section-title">参与者（均分）</span>
        {members.map((member) => (
          <FormControlLabel
            key={member.id}
            label={member.display_name}
            control={
              <Checkbox
                size="small" disabled={disabled} checked={participantIds.includes(member.id)}
                onChange={(_, checked) => onParticipantsChange(members
                  .filter(({ id }) => id === member.id ? checked : participantIds.includes(id))
                  .map(({ id }) => id))}
              />
            }
          />
        ))}
      </FormGroup>
    </section>
  );
}
