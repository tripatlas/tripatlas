import type { ReactNode } from 'react';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import { SPLIT_MODE_LABELS } from '@tripatlas/core/constants';
import { settleExpenses } from '@tripatlas/core/split';
import type { Expense } from '@tripatlas/core/types';
import { ExpenseSheet } from '../components/ExpenseSheet.js';
import Icon from '../components/Icon.js';
import { billMoney } from '../lib/format.js';

interface ExpenseDetailProps {
  expense: Expense;
  mobile: boolean;
  myId?: string;
  memberName: (id: string) => string;
  showOthers: boolean;
  onClose: () => void;
  actions: ReactNode;
}

/** 单笔对账只解释保存时的快照，不用现有成员名单推算份额或全程转账。 */
export function ExpenseDetail({ expense, mobile, myId, memberName, showOthers, onClose, actions }: ExpenseDetailProps): JSX.Element {
  const { shares, payer_id: payer, split_mode: mode } = expense;
  const participants = [...new Set([...expense.participants, ...Object.keys(shares)])];
  const settlement = settleExpenses([expense]);
  const values = Object.values(shares);
  const lowest = Math.min(...values);
  const hasRemainder = mode === 'equal' && settlement.balanced && Math.max(...values) - lowest === 1;
  const content = (
    <>
      {!mobile && <div className="ta-sheet-head">
        <IconButton className="ta-sheet-head__close" aria-label="返回账单" onClick={onClose}>
          <Icon name="arrow-left" size={20} />
        </IconButton>
        <strong>账单详情</strong>
      </div>}
      <div className="ta-bill-detail__body" data-testid="expense-detail">
        <div className="ta-bill-detail__receipt">
          <strong className="ta-bill-detail__note">{expense.note?.trim() || expense.category}</strong>
          <span className="ta-muted ta-small">{expense.occurred_on}{expense.note?.trim() && ` · ${expense.category}`}</span>
          <span className="ta-sr-only">整笔金额</span>
          <b className="ta-bill-detail__total">{billMoney(expense.amount_cny ?? expense.amount)}</b>
        </div>
        <div className="ta-bill-pair">付款人<b>{payer === myId ? '我' : memberName(payer)}</b></div>
        {mode === 'exclude_all' ? <p>个人支出，不参与结算。</p> : (
          <>
            <div className="ta-bill-pair ta-bill-detail__share">我承担<b>{billMoney(shares[myId ?? ''] ?? 0)}</b></div>
            {settlement.balanced ? (
              <div className="ta-bill-pair">付款人本笔净垫付<b>{billMoney(settlement.net[payer] ?? 0)}</b></div>
            ) : <div role="alert">账单金额未对平，请核对分摊。</div>}
            <p className="ta-small ta-muted">本笔净垫付是付款金额扣除付款人份额后的差额，不是全程转账建议。</p>
            <strong>{SPLIT_MODE_LABELS[mode]} · {participants.length} 人</strong>
            {showOthers && participants.map((id) => (
              <div className="ta-bill-pair" key={id}>
                <span>{memberName(id)}{id === myId ? '（我）' : ''}{hasRemainder && shares[id] === lowest + 1 ? ' · 含尾差 1 分' : ''}</span>
                <b>{shares[id] === undefined ? '份额缺失' : billMoney(shares[id])}</b>
              </div>
            ))}
          </>
        )}
      </div>
      {mobile && <div className="ta-bill-detail__actions">{actions}</div>}
    </>
  );
  return mobile ? (
    <ExpenseSheet open busy={false} detail title="账单详情" backLabel="返回账单" onBack={onClose}>
      {content}
    </ExpenseSheet>
  ) : (
    <Paper variant="outlined" className="ta-bill-detail" component="section" aria-label="账单详情">
      {content}
    </Paper>
  );
}
