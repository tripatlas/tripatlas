/**
 * 结算面板（净额表 + 最少转账清单）。
 * ---------------------------------------------------------------
 * 【口径来源】全部数值来自 `@tripatlas/shared/split` 的 `settle`，
 * 本组件**不做任何金额计算**，只负责展示。
 *
 * 【角色可见性】participant 只有「查看自己的应付/已付/净额」这一条能力，
 * **看不到全局结算清单** —— 组件据此只渲染自己那一行。
 */

import type { Member, Settlement } from '@tripatlas/shared/types';
import { money } from '../lib/format.js';

/** 结算面板属性。 */
export interface SettlementPanelProps {
  /** 结算结果（`settle` 的产物）。 */
  settlement: Settlement;
  /** 成员列表（用于显示昵称）。 */
  members: readonly Member[];
  /** 只显示自己（participant 视角）。 */
  selfOnly?: boolean;
  /** 「我」的成员 id（`selfOnly` 时使用）。 */
  currentMemberId?: string;
}

/** 结算面板。 */
export function SettlementPanel({
  settlement,
  members,
  selfOnly = false,
  currentMemberId,
}: SettlementPanelProps): JSX.Element {
  const nameOf = (memberId: string): string =>
    members.find((member) => member.id === memberId)?.display_name ?? '未知成员';

  const visibleIds = selfOnly
    ? Object.keys(settlement.net).filter((id) => id === currentMemberId)
    : Object.keys(settlement.net);

  return (
    <div data-testid="settlement-panel">
      <div className="ta-settle-grid">
        <div className="ta-muted ta-small">成员</div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          应付
        </div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          已付
        </div>
        <div className="ta-muted ta-small" style={{ textAlign: 'right' }}>
          净额
        </div>

        {visibleIds.map((memberId) => {
          const net = settlement.net[memberId] ?? 0;
          return (
            <div key={memberId} style={{ display: 'contents' }}>
              <div>{nameOf(memberId)}</div>
              <div style={{ textAlign: 'right' }}>{money(settlement.due[memberId] ?? 0)}</div>
              <div style={{ textAlign: 'right' }}>{money(settlement.paid[memberId] ?? 0)}</div>
              <div
                style={{
                  textAlign: 'right',
                  fontWeight: 700,
                  color: net > 0 ? 'var(--accent)' : net < 0 ? 'var(--warn-ink)' : 'var(--muted)',
                }}
              >
                {net > 0 ? `应收 ${money(net)}` : net < 0 ? `应付 ${money(-net)}` : '已结清'}
              </div>
            </div>
          );
        })}
      </div>

      {!selfOnly ? (
        <div style={{ marginTop: 14 }}>
          <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>结算建议</div>
          {settlement.transfers.length === 0 ? (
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
          <div className="ta-muted ta-small" style={{ marginTop: 6 }}>
            共 {settlement.transfers.length} 笔结清。
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default SettlementPanel;
