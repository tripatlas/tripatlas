/**
 * 结算面板（净额表 + 转账建议）。
 * ---------------------------------------------------------------
 * 【口径来源】全部数值来自 `@tripatlas/core/split` 的逐笔结算入口，
 * 本组件**不做任何金额计算**，只负责展示。
 *
 * 【角色可见性】participant 只有「查看自己的应付/已付/净额」这一条能力，
 * **看不到全局结算清单** —— 组件据此只渲染自己那一行。
 */

import type { Member, Settlement } from '@tripatlas/core/types';
import { money } from '../lib/format.js';

/** 结算面板属性。 */
export interface SettlementPanelProps {
  /** 结算结果（核心逐笔结算入口的产物）。 */
  settlement: Settlement;
  /** 成员列表（用于显示昵称）。 */
  members: readonly Member[];
  /** 只显示自己（participant 视角）。 */
  selfOnly?: boolean;
  /** 「我」的成员 id（`selfOnly` 时使用）。 */
  currentMemberId?: string;
  /** 结算所依赖的数据读取状态。 */
  status?: 'loading' | 'unavailable' | 'conflicted' | 'incomplete' | 'ready';
  /** 是否存在至少一笔共同支出。 */
  hasSharedExpenses?: boolean;
}

/** 结算面板。 */
export function SettlementPanel({
  settlement,
  members,
  selfOnly = false,
  currentMemberId,
  status = 'ready',
  hasSharedExpenses = true,
}: SettlementPanelProps): JSX.Element {
  const nameOf = (memberId: string): string =>
    members.find((member) => member.id === memberId)?.display_name ?? '未知成员';

  const visibleIds = Object.keys(settlement.net).filter((id) =>
    (!selfOnly || id === currentMemberId) &&
    (hasSharedExpenses || settlement.net[id] !== 0 || settlement.due[id] || settlement.paid[id]),
  );

  if (status === 'loading') {
    return <div data-testid="settlement-panel">正在核对账单。</div>;
  }
  if (status === 'unavailable') {
    return <div data-testid="settlement-panel">暂时无法确认结算结果，请重试。</div>;
  }
  if (!settlement.balanced) {
    return <div data-testid="settlement-panel">账单金额未对平，请核对分摊。</div>;
  }
  if (status === 'conflicted' && visibleIds.length === 0) {
    return <div data-testid="settlement-panel">有账单待处理，暂时无法确认结算结果。</div>;
  }
  if (status === 'incomplete' && visibleIds.length === 0) {
    return <div data-testid="settlement-panel">结算尚未包含全部账单，暂时无法确认结算结果。</div>;
  }
  if (selfOnly && visibleIds.length === 0) {
    return <div data-testid="settlement-panel">{hasSharedExpenses ? '暂无本人结算余额。' : '本人可见账单中没有共同支出。'}</div>;
  }
  const provisional = status === 'conflicted' || status === 'incomplete';
  const allSettled =
    visibleIds.length > 0 &&
    visibleIds.every((id) => settlement.net[id] === 0) &&
    settlement.transfers.length === 0;

  return (
    <div data-testid="settlement-panel">
      {status === 'incomplete' && selfOnly ? (
        <div
          className="ta-muted ta-small"
          data-testid="settlement-incomplete-notice"
          style={{ marginBottom: 8 }}
        >
          结算尚未包含全部账单，以下为暂计金额，暂不提供最终结清结论。
        </div>
      ) : null}
      {selfOnly && !hasSharedExpenses && status === 'ready' ? (
        <div className="ta-muted ta-small">本人可见账单中没有共同支出。</div>
      ) : null}
      <div className="ta-settle-grid">
        <div className="ta-muted ta-small">成员</div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          {selfOnly ? '我承担' : '应付'}
        </div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          {selfOnly ? '我已付' : '已付'}
        </div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          净额
        </div>

        {visibleIds.map((memberId) => {
          const net = settlement.net[memberId];
          const netForColor = net ?? 0;
          return (
            <div key={memberId} style={{ display: 'contents' }}>
              <div>{nameOf(memberId)}</div>
              <div style={{ textAlign: 'right' }}>
                {provisional && !settlement.due[memberId]
                  ? '—'
                  : money(settlement.due[memberId] ?? 0)}
              </div>
              <div style={{ textAlign: 'right' }}>
                {provisional && !settlement.paid[memberId]
                  ? '—'
                  : money(settlement.paid[memberId] ?? 0)}
              </div>
              <div
                style={{
                  textAlign: 'right',
                  fontWeight: 700,
                  color: netForColor > 0 ? 'var(--accent)' : netForColor < 0 ? 'var(--warn-ink)' : 'var(--muted)',
                }}
              >
                {provisional
                  ? net === undefined || net === 0
                    ? '暂无法确认净额'
                    : net > 0 ? `暂计应收 ${money(net)}` : `暂计应付 ${money(-net)}`
                  : net === undefined
                    ? '暂无法确认净额'
                    : net > 0 ? `应收 ${money(net)}` : net < 0 ? `应付 ${money(-net)}` : hasSharedExpenses ? '已结清' : money(net)}
              </div>
            </div>
          );
        })}
      </div>

      {!selfOnly ? (
        <div style={{ marginTop: 14 }}>
          <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>结算建议</div>
          {provisional ? (
            <div className="ta-muted ta-small">
              {status === 'conflicted'
                ? '有账单待处理，以下为暂计金额，暂不提供最终转账建议。'
                : '结算尚未包含全部账单，以下为暂计金额，暂不提供最终转账建议。'}
            </div>
          ) : !hasSharedExpenses ? (
            <div className="ta-muted ta-small">还没有共同支出。</div>
          ) : visibleIds.length === 0 || (!allSettled && settlement.transfers.length === 0) ? (
            <div className="ta-muted ta-small">暂时无法确认结算结果，请核对账单。</div>
          ) : allSettled ? (
            <div className="ta-muted ta-small">所有人已结清，无需转账。</div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.9 }}>
              {settlement.transfers.map((transfer, index) => (
                <li key={`${transfer.from}-${transfer.to}-${index}`}>
                  {nameOf(transfer.from)} → {nameOf(transfer.to)}{' '}
                  <b style={{ color: 'var(--accent)' }}>{money(transfer.amount)}</b>
                </li>
              ))}
            </ul>
          )}
          {status === 'ready' && hasSharedExpenses && !allSettled && settlement.transfers.length > 0 ? (
            <div className="ta-muted ta-small" style={{ marginTop: 6 }}>
              共 {settlement.transfers.length} 笔结清。
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default SettlementPanel;
