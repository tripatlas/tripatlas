/**
 * 平台管理页（**仅超级管理员可见**）。
 * ---------------------------------------------------------------
 * 【红线】
 * - 入口**仅超管可见**；普通用户直接输入 URL 也会被路由守卫挡回
 * （服务端同样返回 403）；
 * - 打开任意计划均为**只读**：无编辑行程、无改账单、无改成员、无删链接；
 * - 禁用 / 授予 / 回收超管**必须填写理由**；最后一个超管不可被回收；
 * - 审计日志**只增不改、不可删除**（没有删除按钮，也没有删除接口）。
 */

import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Paper from '@mui/material/Paper';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useTabSlide } from '../hooks/useTabSlide.js';
import { useOnlineServices } from '../services.js';
import { formatDateTime } from '../lib/date.js';
import { useSession } from '../session.js';
import { AdminAiSettings } from '../components/AdminAiSettings.js';
import { AdminMcpSettings } from '../components/AdminMcpSettings.js';
import { AdminAccessSettings } from '../components/AdminAccessSettings.js';
import { RouteLeaveGuard } from '../components/RouteLeaveGuard.js';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  AuditLog,
  PagedResponse,
} from '../types/domain.js';

/** 需要填写理由的操作。 */
type ReasonAction = 'ban' | 'grant' | 'revoke';

/** 管理页 Tab。 */
type AdminTab = 'plans' | 'users' | 'audit' | 'ai' | 'mcp' | 'access';

/** 平台管理页。 */
const ADMIN_TABS: readonly AdminTab[] = ['plans', 'users', 'audit', 'ai', 'mcp', 'access'];

export function AdminPage(): JSX.Element {
  const services = useOnlineServices();
  const { session } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = searchParams.get('tab');
  const [tab, setTab] = useState<AdminTab>(
    initialTab && (ADMIN_TABS as readonly string[]).includes(initialTab) ? (initialTab as AdminTab) : 'plans',
  );
  const [page, setPage] = useState(1);
  const [reasonAction, setReasonAction] = useState<ReasonAction | null>(null);
  const [reasonTarget, setReasonTarget] = useState<AdminUserListItem | null>(null);
  const [reason, setReason] = useState('');
  const [reasonMissing, setReasonMissing] = useState(false);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [reasonSaving, setReasonSaving] = useState(false);
  const reasonSavingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [unbanningUserId, setUnbanningUserId] = useState<string | null>(null);
  const [unbanError, setUnbanError] = useState<{ target: AdminUserListItem; message: string } | null>(null);
  const unbanBusyRef = useRef(false);
  const tabSlideClass = useTabSlide(tab, ADMIN_TABS);

  const plans = useAsyncData<PagedResponse<AdminPlanListItem>>(
    () => services.admin.listPlans({ page, pageSize: 20 }),
    [page, services],
  );
  const users = useAsyncData<PagedResponse<AdminUserListItem>>(
    () => services.admin.listUsers({ page, pageSize: 20 }),
    [page, services],
  );
  const audits = useAsyncData<PagedResponse<AuditLog>>(
    () => services.admin.listAuditLogs({ page, pageSize: 20 }),
    [page, services],
  );

  /** 打开「填写理由」对话框。 */
  const openReason = (action: ReasonAction, target: AdminUserListItem): void => {
    if (reasonSavingRef.current) return;
    setReasonAction(action);
    setReasonTarget(target);
    setReason('');
    setReasonMissing(false);
    setReasonError(null);
  };

  const closeReason = (): void => {
    if (!reasonSavingRef.current) setReasonAction(null);
  };

  /** 提交需要理由的操作。 */
  const submitReason = async (): Promise<void> => {
    if (!reasonAction || !reasonTarget || reasonSavingRef.current) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonMissing(true);
      return;
    }
    reasonSavingRef.current = true;
    setReasonSaving(true);
    setReasonError(null);
    try {
      if (reasonAction === 'ban') {
        await services.admin.banUser(reasonTarget.id, trimmed);
        setNotice(`已封禁 ${reasonTarget.display_name}。`);
      } else if (reasonAction === 'grant') {
        await services.admin.grantSuperadmin(reasonTarget.id, trimmed);
        setNotice(`已授予 ${reasonTarget.display_name} 超级管理员。`);
      } else {
        await services.admin.revokeSuperadmin(reasonTarget.id, trimmed);
        setNotice(`已回收 ${reasonTarget.display_name} 的超级管理员资格。`);
      }
      setReasonAction(null);
      setReasonTarget(null);
      void users.reload();
    } catch (cause) {
      setReasonError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      reasonSavingRef.current = false;
      setReasonSaving(false);
    }
  };

  /** 解除封禁：按用户展示进行中状态，失败时保留目标与原因供重试。 */
  const handleUnban = async (target: AdminUserListItem): Promise<void> => {
    if (unbanBusyRef.current) return;
    unbanBusyRef.current = true;
    setUnbanningUserId(target.id);
    setUnbanError(null);
    try {
      await services.admin.unbanUser(target.id);
      setNotice(`已解除 ${target.display_name} 的封禁。`);
      await users.reload();
    } catch (cause) {
      setUnbanError({
        target,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      unbanBusyRef.current = false;
      setUnbanningUserId(null);
    }
  };

  return (
    <div style={{ maxWidth: 1180, margin: '0 auto' }}>
      <RouteLeaveGuard shouldBlock={() => reasonSavingRef.current} onBlocked={async () => false} />
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBottom: 12,
          flexWrap: 'wrap',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 20 }}>平台管理</h1>
        <div style={{ flex: 1 }} />
        <Chip
          size="small"
          label="当前身份：超级管理员"
          color="warning"
          variant="outlined"
          data-testid="admin-identity"
        />
      </div>

      <Tabs
        value={tab}
        variant="scrollable"
        scrollButtons={false}
        onChange={(_e, next: AdminTab) => {
          setTab(next);
          setPage(1);
          setSearchParams(
            (prev) => {
              const params = new URLSearchParams(prev);
              if (next === 'plans') params.delete('tab');
              else params.set('tab', next);
              return params;
            },
            { replace: true },
          );
        }}
        sx={{ mb: 2 }}
      >
        <Tab label="全平台计划" value="plans" />
        <Tab label="用户管理" value="users" />
        <Tab label="审计日志" value="audit" />
        <Tab label="AI 配置" value="ai" />
        <Tab label="MCP 接入" value="mcp" />
        <Tab label="访问控制" value="access" />
      </Tabs>

      {notice ? (
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 12 }}>
          {notice}
        </div>
      ) : null}

      <div className={tabSlideClass}>
      {tab === 'ai' ? <AdminAiSettings /> : null}
      {tab === 'mcp' ? <AdminMcpSettings /> : null}
      {tab === 'access' ? <AdminAccessSettings /> : null}

      {tab === 'plans' ? (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>全平台旅行计划（只读）</div>
          {plans.error ? (
            <div
              className="ta-notice ta-notice--danger"
              style={{ marginBottom: 8 }}
              data-testid="admin-plans-error"
            >
              加载失败：{plans.error.message}
            </div>
          ) : null}
          <div className="ta-tablewrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: 'var(--bg)' }}>
                <th style={{ textAlign: 'left', padding: 6 }}>计划名</th>
                <th style={{ textAlign: 'left', padding: 6 }}>归属用户</th>
                <th style={{ textAlign: 'left', padding: 6 }}>创建时间</th>
                <th style={{ textAlign: 'right', padding: 6 }}>成员数</th>
                <th style={{ textAlign: 'right', padding: 6 }}>行程版本</th>
                <th style={{ textAlign: 'left', padding: 6 }}>状态</th>
                <th style={{ textAlign: 'right', padding: 6 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {(plans.data?.items ?? []).map((item) => (
                <tr key={item.id} style={{ borderTop: '1px solid var(--line)' }}>
                  <td style={{ padding: 6 }}>{item.title}</td>
                  <td style={{ padding: 6 }}>{item.owner_display_name}</td>
                  <td style={{ padding: 6 }}>{formatDateTime(item.created_at)}</td>
                  <td style={{ padding: 6, textAlign: 'right' }}>{item.member_count}</td>
                  <td style={{ padding: 6, textAlign: 'right' }}>{item.itinerary_version_count}</td>
                  <td style={{ padding: 6 }}>
                    <Chip
                      size="small"
                      label={item.status}
                      variant="outlined"
                      color={item.status === 'active' ? 'success' : 'default'}
                    />
                  </td>
                  <td style={{ padding: 6, textAlign: 'right' }}>
                    <Button
                      component={Link}
                      to={`/admin/plans/${encodeURIComponent(item.id)}`}
                      size="small"
                      data-testid={`admin-plan-view-${item.id}`}
                    >
                      查看
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {plans.data && plans.data.items.length === 0 ? (
            <div className="ta-small ta-muted" style={{ marginTop: 10 }}>
              暂无数据。
            </div>
          ) : null}
          <div className="ta-notice ta-notice--warn" style={{ marginTop: 12 }}>
            ⚠ 打开任意计划均为【只读】：无编辑行程、无改账单、无改成员、无删链接。
          </div>
          <Pager page={page} total={plans.data?.total ?? 0} onChange={setPage} />
        </Paper>
      ) : null}

      {tab === 'users' ? (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>用户管理</div>
          {users.error ? (
            <div
              className="ta-notice ta-notice--danger"
              style={{ marginBottom: 8 }}
              data-testid="admin-users-error"
            >
              加载失败：{users.error.message}
            </div>
          ) : null}
          {unbanError ? (
            <div
              className="ta-notice ta-notice--danger"
              style={{ marginBottom: 8 }}
              data-testid="admin-unban-error"
              role="alert"
            >
              解除封禁失败：{unbanError.message}
              <Button
                size="small"
                sx={{ ml: 1 }}
                disabled={unbanningUserId !== null}
                onClick={() => void handleUnban(unbanError.target)}
                data-testid="admin-unban-retry"
              >
                重试
              </Button>
            </div>
          ) : null}
          <div className="ta-tablewrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: 'var(--bg)' }}>
                <th style={{ textAlign: 'left', padding: 6 }}>昵称</th>
                <th style={{ textAlign: 'left', padding: 6 }}>邮箱</th>
                <th style={{ textAlign: 'left', padding: 6 }}>状态</th>
                <th style={{ textAlign: 'left', padding: 6 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {(users.data?.items ?? []).map((item) => {
                const isSelf = item.id === session?.user.id;
                const isSuper = item.platform_role === 'super_admin';
                return (
                  <tr key={item.id} style={{ borderTop: '1px solid var(--line)' }}>
                    <td style={{ padding: 6 }}>
                      {item.display_name}
                      {isSuper ? (
                        <Chip size="small" label="超管" color="warning" sx={{ ml: 1 }} />
                      ) : null}
                    </td>
                    <td style={{ padding: 6 }}>{item.email_masked}</td>
                    <td style={{ padding: 6 }}>
                      {item.status === 'banned'
                        ? `已封禁至 ${item.banned_until ?? '永久'}`
                        : '正常'}
                    </td>
                    <td style={{ padding: 6 }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {item.status === 'banned' ? (
                          <Button
                            size="small"
                            disabled={unbanningUserId !== null}
                            onClick={() => void handleUnban(item)}
                            data-testid={`unban-${item.id}`}
                          >
                            {unbanningUserId === item.id ? '解除中…' : '解除封禁'}
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            color="error"
                            disabled={isSelf}
                            onClick={() => openReason('ban', item)}
                            data-testid={`ban-${item.id}`}
                          >
                            禁用
                          </Button>
                        )}
                        {isSuper ? (
                          <Button
                            size="small"
                            color="warning"
                            disabled={isSelf}
                            onClick={() => openReason('revoke', item)}
                            data-testid={`revoke-${item.id}`}
                          >
                            回收超管
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            disabled={isSelf}
                            onClick={() => openReason('grant', item)}
                            data-testid={`grant-${item.id}`}
                          >
                            授予超管
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <div className="ta-notice ta-notice--warn" style={{ marginTop: 12 }}>
            ⚠ 禁用 / 授予 / 回收超管必须填写理由；最后一个超级管理员不可被回收。
          </div>
          <Pager page={page} total={users.data?.total ?? 0} onChange={setPage} />
        </Paper>
      ) : null}

      {tab === 'audit' ? (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>审计日志</div>
          {audits.error ? (
            <div
              className="ta-notice ta-notice--danger"
              style={{ marginBottom: 8 }}
              data-testid="admin-audit-error"
            >
              加载失败：{audits.error.message}
            </div>
          ) : null}
          <div className="ta-tablewrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: 'var(--bg)' }}>
                <th style={{ textAlign: 'left', padding: 6 }}>时间</th>
                <th style={{ textAlign: 'left', padding: 6 }}>操作者</th>
                <th style={{ textAlign: 'left', padding: 6 }}>动作</th>
                <th style={{ textAlign: 'left', padding: 6 }}>对象</th>
                <th style={{ textAlign: 'left', padding: 6 }}>结果</th>
                <th style={{ textAlign: 'left', padding: 6 }}>IP</th>
              </tr>
            </thead>
            <tbody>
              {(audits.data?.items ?? []).map((item) => (
                <tr key={item.id} style={{ borderTop: '1px solid var(--line)' }}>
                  <td style={{ padding: 6 }}>{formatDateTime(item.created_at)}</td>
                  <td style={{ padding: 6 }}>{item.actor_display_name}</td>
                  <td style={{ padding: 6 }}>{item.action}</td>
                  <td style={{ padding: 6 }}>
                    {item.target_type}#{item.target_id}
                  </td>
                  <td style={{ padding: 6 }}>
                    <Chip
                      size="small"
                      label={item.result}
                      color={item.result === 'success' ? 'success' : 'warning'}
                      variant="outlined"
                    />
                  </td>
                  <td style={{ padding: 6 }}>{item.ip ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div className="ta-notice ta-notice--info" style={{ marginTop: 12 }}>
            ⓘ 日志只增不改、不可删除；被拒绝的尝试同样记录。
          </div>
          <Pager page={page} total={audits.data?.total ?? 0} onChange={setPage} />
        </Paper>
      ) : null}
      </div>

      <Dialog open={reasonAction !== null} onClose={closeReason} maxWidth="xs" fullWidth>
        <DialogTitle>
          {reasonAction === 'ban' ? '禁用用户' : reasonAction === 'grant' ? '授予超管' : '回收超管'}
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            目标账号：{reasonTarget?.display_name}（{reasonTarget?.email_masked}，账号 ID：{reasonTarget?.id}）
          </DialogContentText>
          <TextField
            id="admin-reason"
            label="理由（必填）"
            value={reason}
            onChange={(event) => {
              const next = event.target.value;
              setReason(next);
              if (next.trim()) setReasonMissing(false);
            }}
            disabled={reasonSaving}
            error={reasonMissing}
            helperText={reasonMissing ? '必须填写理由。' : undefined}
            multiline
            minRows={3}
            fullWidth
            style={{ marginTop: 8 }}
            inputProps={{ 'data-testid': 'reason-input' }}
          />
          {reasonError ? <Alert severity="error">{reasonError}</Alert> : null}
        </DialogContent>
        <DialogActions>
          <Button autoFocus disabled={reasonSaving} onClick={closeReason}>取消</Button>
          <Button variant="contained" disabled={reasonSaving} onClick={() => void submitReason()} data-testid="reason-submit">
            {reasonSaving ? '提交中…' : '确认'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

/** 分页条。 */
function Pager({
  page,
  total,
  onChange,
}: {
  page: number;
  total: number;
  onChange: (page: number) => void;
}): JSX.Element {
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        justifyContent: 'flex-end',
        marginTop: 10,
        fontSize: 12.5,
      }}
    >
      <Button size="small" disabled={page <= 1} onClick={() => onChange(page - 1)}>
        上一页
      </Button>
      <span className="ta-muted">
        第 {page} / {pages} 页 · 共 {total} 条
      </span>
      <Button size="small" disabled={page >= pages} onClick={() => onChange(page + 1)}>
        下一页
      </Button>
    </div>
  );
}

export default AdminPage;
