/**
 * 平台管理 · 计划只读详情页（仅超级管理员）。
 *
 * 页面只展示注入服务返回的只读快照与治理标记，不提供任何写操作。
 */
import { Link, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Paper from '@mui/material/Paper';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { formatDateTime } from '../lib/date.js';
import { useOnlineServices } from '../services.js';

/** 计划状态文案。 */
const STATUS_LABELS: Record<string, string> = {
  active: '正常',
  archived: '已归档',
  banned_owner: '归属用户已封禁',
};

/** 超管只读计划详情页。 */
export function AdminPlanDetailPage(): JSX.Element {
  const { planId = '' } = useParams();
  const services = useOnlineServices();
  const detail = useAsyncData(() => services.admin.planDetail(planId), [planId, services]);

  return (
    <div style={{ maxWidth: 960, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <h1 style={{ fontSize: 20, margin: 0, flex: 1 }}>计划只读详情</h1>
        <Button component={Link} to="/admin" size="small">
          返回平台管理
        </Button>
      </div>

      {detail.loading ? <div className="ta-small ta-muted">正在加载…</div> : null}
      {detail.error ? (
        <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="admin-plan-error">
          <div className="ta-notice__body">加载失败：{detail.error.message}</div>
          <div className="ta-notice__actions">
            <Button size="small" variant="outlined" onClick={detail.reload}>
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {detail.data ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <Paper variant="outlined" sx={{ p: 2 }} data-testid="admin-plan-detail">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <strong style={{ fontSize: 16 }}>{detail.data.title}</strong>
              <Chip
                size="small"
                label={STATUS_LABELS[detail.data.status] ?? detail.data.status}
                color={detail.data.status === 'active' ? 'success' : 'default'}
                variant="outlined"
              />
            </div>
            <dl className="ta-detail-list">
              <dt>出发地</dt>
              <dd>{detail.data.origin || '—'}</dd>
              <dt>目的地</dt>
              <dd>{detail.data.destinations.length > 0 ? detail.data.destinations.join('、') : '—'}</dd>
              <dt>日期</dt>
              <dd>
                {detail.data.start_date || '—'} 至 {detail.data.end_date || '—'}
              </dd>
              <dt>归属用户</dt>
              <dd>
                {detail.data.owner_display_name}（{detail.data.owner_email_masked || '邮箱不可用'}）
              </dd>
              <dt>成员数</dt>
              <dd>{detail.data.member_count}</dd>
              <dt>行程版本数</dt>
              <dd>{detail.data.itinerary_version_count}</dd>
              <dt>是否已有账单</dt>
              <dd>{detail.data.has_expenses ? '是' : '否'}</dd>
              <dt>创建时间</dt>
              <dd>{formatDateTime(detail.data.created_at)}</dd>
              <dt>更新时间</dt>
              <dd>{formatDateTime(detail.data.updated_at)}</dd>
              {detail.data.notes ? (
                <>
                  <dt>备注</dt>
                  <dd>{detail.data.notes}</dd>
                </>
              ) : null}
            </dl>
          </Paper>

          <Paper variant="outlined" sx={{ p: 2 }}>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>治理标记</div>
            {detail.data.flags.length === 0 ? (
              <div className="ta-small ta-muted">暂无治理标记。</div>
            ) : (
              <div className="ta-tablewrap">
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ background: 'var(--bg)' }}>
                      <th style={{ textAlign: 'left', padding: 6 }}>标记</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>原因</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>操作者</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.data.flags.map((flag, index) => (
                      <tr key={`${flag.created_at}-${index}`} style={{ borderTop: '1px solid var(--line)' }}>
                        <td style={{ padding: 6 }}>{flag.flag}</td>
                        <td style={{ padding: 6 }}>{flag.reason}</td>
                        <td style={{ padding: 6 }}>{flag.created_by}</td>
                        <td style={{ padding: 6 }}>{formatDateTime(flag.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Paper>

          <div className="ta-notice ta-notice--info">
            此页面为只读视图，查看行为已写入平台审计日志。
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default AdminPlanDetailPage;
