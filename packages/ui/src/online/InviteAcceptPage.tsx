/**
 * 成员邀请接受页。
 *
 * 邀请链接需要登录后访问；`RequireAuth` 会把完整地址写入登录回跳状态。
 * 接受动作由用户显式确认，避免打开链接即入组。
 */
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import { PageHeader } from './components/PageHeader.js';
import { OnlineApiError, useOnlineServices, type OnlineMember } from './services.js';

/** 把接受邀请失败翻译成用户可理解的提示。 */
function describeError(cause: unknown): string {
  if (cause instanceof OnlineApiError) {
    if (cause.code === 'LINK_EXPIRED') return '邀请链接已过期或已失效，请联系计划成员重新生成。';
    if (cause.code === 'CONFLICT') return cause.message || '你已经是该计划成员，或邀请次数已用完。';
    return cause.message;
  }
  return cause instanceof Error ? cause.message : '接受邀请失败，请稍后重试';
}

/** 邀请接受页。 */
export function InviteAcceptPage(): JSX.Element {
  const { token = '' } = useParams();
  // 路由令牌变化时丢弃当前确认状态；旧请求只能更新已卸载的实例。
  return <InviteAcceptance key={token} token={token} />;
}

function InviteAcceptance({ token }: { token: string }): JSX.Element {
  const services = useOnlineServices();
  const [pending, setPending] = useState(false);
  const [joined, setJoined] = useState<OnlineMember | null>(null);
  const [error, setError] = useState<string | null>(null);

  const accept = async (): Promise<void> => {
    if (!token || pending) return;
    setPending(true);
    setError(null);
    try {
      setJoined(await services.members.acceptInvitation(token));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <div style={{ maxWidth: 520, margin: '40px auto', padding: '0 16px' }}>
      <Paper variant="outlined" sx={{ p: 3 }}>
        <PageHeader title="接受旅行邀请" backTo="/plans" backTestId="invite-back" />
        {joined ? (
          <div data-testid="invite-accepted">
            <div className="ta-notice ta-notice--info" style={{ marginBottom: 16 }}>
              已加入计划，你的身份是「{joined.display_name}」。
            </div>
            <Button
              component={Link}
              to={`/plans/${encodeURIComponent(joined.plan_id)}`}
              variant="contained"
              data-testid="invite-open-plan"
            >
              打开旅行计划
            </Button>
          </div>
        ) : (
          <>
            <p className="ta-small ta-muted" style={{ lineHeight: 1.8 }}>
              接受后将加入对方的旅行计划，可以一起查看行程、记账与分摊费用。
            </p>
            {error ? (
              <div
                className="ta-notice ta-notice--danger"
                style={{ marginBottom: 12 }}
                data-testid="invite-error"
              >
                {error}
              </div>
            ) : null}
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                variant="contained"
                disabled={!token || pending}
                onClick={() => void accept()}
                data-testid="invite-accept"
              >
                {pending ? '正在加入…' : '接受邀请'}
              </Button>
            </div>
          </>
        )}
      </Paper>
    </div>
  );
}

export default InviteAcceptPage;
