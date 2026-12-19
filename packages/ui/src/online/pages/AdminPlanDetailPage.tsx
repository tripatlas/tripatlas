/**
 * 平台管理 · 计划只读详情页（仅超级管理员）。
 *
 * 默认只展示注入服务返回的只读元数据与治理标记；计划正文必须经
 * break-glass 二次确认、填写原因并取得限时授权后才能读取，查看与撤销全程审计。
 */
import { useState, type InputHTMLAttributes } from 'react';
import { Link, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import type {
  OnlineAdminBreakGlassGrant,
  OnlineAdminPlanContent,
} from '@tripatlas/core/contracts/services';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { formatDateTime } from '../lib/date.js';
import { useOnlineServices } from '../services.js';

/** 计划状态文案。 */
const STATUS_LABELS: Record<string, string> = {
  active: '正常',
  archived: '已归档',
  banned_owner: '归属用户已封禁',
};

/** 任意值转展示文本（对象/数组使用 JSON）。 */
function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 错误消息提取。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 超管只读计划详情页。 */
export function AdminPlanDetailPage(): JSX.Element {
  const { planId = '' } = useParams();
  const services = useOnlineServices();
  const detail = useAsyncData(() => services.admin.planDetail(planId), [planId, services]);

  const [grant, setGrant] = useState<OnlineAdminBreakGlassGrant | null>(null);
  const [content, setContent] = useState<OnlineAdminPlanContent | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [contentLoading, setContentLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const resetDialog = (): void => {
    setDialogOpen(false);
    setReason('');
    setConfirmed(false);
  };

  const loadContent = async (activeGrant: OnlineAdminBreakGlassGrant): Promise<void> => {
    setContentLoading(true);
    setActionError(null);
    try {
      const loaded = await services.admin.planContent(planId, activeGrant.grant_id);
      setContent(loaded);
      setNotice('已获取计划正文；本次查看已写入平台审计日志。');
    } catch (error) {
      setContent(null);
      setActionError(errorMessage(error));
    } finally {
      setContentLoading(false);
    }
  };

  const submitGrant = async (): Promise<void> => {
    if (!reason.trim() || !confirmed) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const created = await services.admin.grantPlanBreakGlass(planId, {
        reason: reason.trim(),
        confirm: true,
      });
      setGrant(created);
      resetDialog();
      setContent(null);
      await loadContent(created);
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const reloadContent = async (): Promise<void> => {
    if (!grant) return;
    await loadContent(grant);
  };

  const revokeGrant = async (): Promise<void> => {
    if (!grant) return;
    setBusy(true);
    setActionError(null);
    try {
      await services.admin.revokePlanBreakGlass(grant.grant_id);
      setGrant(null);
      setContent(null);
      setNotice('已结束查看并撤销本次限时授权。');
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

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

      {notice ? (
        <div className="ta-notice ta-notice--info" data-testid="break-glass-notice" style={{ marginBottom: 12 }}>
          {notice}
        </div>
      ) : null}
      {actionError ? (
        <div className="ta-notice ta-notice--danger" data-testid="break-glass-error" style={{ marginBottom: 12 }}>
          {actionError}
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

          <Paper variant="outlined" sx={{ p: 2 }} data-testid="break-glass-panel">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <strong style={{ flex: 1 }}>计划正文（break-glass）</strong>
              {grant ? (
                <>
                  <span className="ta-small ta-muted" data-testid="break-glass-expires">
                    限时授权有效期至 {formatDateTime(grant.expires_at)}
                  </span>
                  <Button size="small" variant="outlined" disabled={busy || contentLoading} onClick={reloadContent}>
                    重新加载正文
                  </Button>
                  <Button size="small" variant="outlined" disabled={busy} onClick={revokeGrant} data-testid="break-glass-revoke">
                    结束查看
                  </Button>
                </>
              ) : (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => {
                    setActionError(null);
                    setNotice(null);
                    setDialogOpen(true);
                  }}
                  data-testid="break-glass-request"
                >
                  申请查看计划正文
                </Button>
              )}
            </div>
            <div className="ta-small ta-muted" style={{ marginBottom: 8 }}>
              默认仅展示元数据；查看计划正文需要二次确认、填写原因并取得限时授权，所有查看与撤销均写入平台审计日志。
            </div>
            {contentLoading ? <div className="ta-small ta-muted">正在读取计划正文…</div> : null}
            {content ? (
              <div data-testid="admin-plan-content" style={{ display: 'grid', gap: 12 }}>
                <dl className="ta-detail-list">
                  <dt>正文备注</dt>
                  <dd>{displayValue(content.plan['notes'])}</dd>
                  <dt>特殊需求</dt>
                  <dd>{displayValue(content.plan['special_needs'])}</dd>
                  <dt>偏好</dt>
                  <dd>{displayValue(content.plan['preferences'])}</dd>
                  <dt>必去</dt>
                  <dd>{displayValue(content.plan['must_visit'])}</dd>
                  <dt>避开</dt>
                  <dd>{displayValue(content.plan['avoid'])}</dd>
                  <dt>住宿标准</dt>
                  <dd>{displayValue(content.plan['accommodation_standard'])}</dd>
                  <dt>授权原因</dt>
                  <dd>{content.grant.reason}</dd>
                  <dt>授权有效期至</dt>
                  <dd>{formatDateTime(content.grant.expires_at)}</dd>
                </dl>
                <div>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>
                    行程版本（{content.itinerary_versions.length}）
                  </div>
                  {content.itinerary_versions.length === 0 ? (
                    <div className="ta-small ta-muted">暂无行程版本。</div>
                  ) : (
                    <div className="ta-tablewrap">
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                        <thead>
                          <tr style={{ background: 'var(--bg)' }}>
                            <th style={{ textAlign: 'left', padding: 6 }}>版本 ID</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>版本号</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>来源</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>导入级别</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>备注</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>创建时间</th>
                          </tr>
                        </thead>
                        <tbody>
                          {content.itinerary_versions.map((version) => (
                            <tr key={displayValue(version['id'])} style={{ borderTop: '1px solid var(--line)' }}>
                              <td style={{ padding: 6 }}>{displayValue(version['id'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(version['version_no'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(version['source'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(version['import_level'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(version['note'])}</td>
                              <td style={{ padding: 6 }}>{formatDateTime(displayValue(version['created_at']))}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
                <div>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>账单（{content.expenses.length}）</div>
                  {content.expenses.length === 0 ? (
                    <div className="ta-small ta-muted">暂无账单。</div>
                  ) : (
                    <div className="ta-tablewrap">
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                        <thead>
                          <tr style={{ background: 'var(--bg)' }}>
                            <th style={{ textAlign: 'left', padding: 6 }}>账单 ID</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>发生日期</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>金额</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>币种</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>备注</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>已删除</th>
                          </tr>
                        </thead>
                        <tbody>
                          {content.expenses.map((expense) => (
                            <tr key={displayValue(expense['id'])} style={{ borderTop: '1px solid var(--line)' }}>
                              <td style={{ padding: 6 }}>{displayValue(expense['id'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(expense['occurred_on'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(expense['amount'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(expense['currency'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(expense['note'])}</td>
                              <td style={{ padding: 6 }}>{expense['deleted_at'] ? '是' : '否'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
                <div>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>附件（{content.attachments.length}）</div>
                  {content.attachments.length === 0 ? (
                    <div className="ta-small ta-muted">暂无附件。</div>
                  ) : (
                    <div className="ta-tablewrap">
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                        <thead>
                          <tr style={{ background: 'var(--bg)' }}>
                            <th style={{ textAlign: 'left', padding: 6 }}>附件 ID</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>账单 ID</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>文件名</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>大小（字节）</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>SHA-256</th>
                            <th style={{ textAlign: 'left', padding: 6 }}>已删除</th>
                          </tr>
                        </thead>
                        <tbody>
                          {content.attachments.map((attachment) => (
                            <tr key={displayValue(attachment['id'])} style={{ borderTop: '1px solid var(--line)' }}>
                              <td style={{ padding: 6 }}>{displayValue(attachment['id'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(attachment['expense_id'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(attachment['file_name'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(attachment['size_bytes'])}</td>
                              <td style={{ padding: 6 }}>{displayValue(attachment['sha256'])}</td>
                              <td style={{ padding: 6 }}>{attachment['deleted_at'] ? '是' : '否'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            ) : null}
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
            此页面为只读视图，元数据查看、break-glass 授权与正文读取行为均已写入平台审计日志。
          </div>
        </div>
      ) : null}

      <Dialog open={dialogOpen} onClose={busy ? undefined : resetDialog} data-testid="break-glass-dialog">
        <DialogTitle>申请查看计划正文</DialogTitle>
        <DialogContent>
          <div className="ta-small ta-muted" style={{ marginBottom: 12 }}>
            授权默认限时有效，仅当前超管可查看本计划正文；请填写查看原因并勾选二次确认。授权、查看与撤销都会写入平台审计日志。
          </div>
          <TextField
            autoFocus
            fullWidth
            multiline
            minRows={3}
            label="查看原因（必填）"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            inputProps={{ 'data-testid': 'break-glass-reason', maxLength: 500 }}
          />
          <FormControlLabel
            sx={{ mt: 1 }}
            control={
              <Checkbox
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                inputProps={{ 'data-testid': 'break-glass-confirm-check' } as InputHTMLAttributes<HTMLInputElement>}
              />
            }
            label="我已确认需要二次查看该计划正文，并知晓本次操作会被完整审计"
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={resetDialog} disabled={busy}>
            取消
          </Button>
          <Button
            variant="contained"
            disabled={busy || !confirmed || !reason.trim()}
            onClick={submitGrant}
            data-testid="break-glass-confirm-submit"
          >
            {busy ? '处理中…' : '确认查看'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default AdminPlanDetailPage;
