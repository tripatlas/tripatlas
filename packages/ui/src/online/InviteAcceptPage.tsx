/**
 * 成员邀请接受页。
 *
 * 邀请链接需要登录后访问；`RequireAuth` 会把完整地址写入登录回跳状态。
 * 接受动作由用户显式确认，避免打开链接即入组。
 */
import { useEffect, useRef, useState } from 'react';
import type { InvitationPreview } from '@tripatlas/core/contracts';
import { Link, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import { PageHeader } from './components/PageHeader.js';
import { MEMBER_ROLE_LABELS } from './lib/capabilities.js';
import { useSessionUserId } from './session.js';
import { OnlineApiError, useOnlineServices, type OnlineMember } from './services.js';

type InvitationState =
  | { phase: 'loading' }
  | { phase: 'ready' | 'accepting'; preview: InvitationPreview }
  | { phase: 'joined'; member: OnlineMember; plan: 'syncing' | 'unavailable' | 'ready' }
  | { phase: 'error'; message: string; retry?: boolean };

const unsupported = '当前服务端不支持邀请预览，请联系管理员升级服务端';
const expired = '邀请链接已过期或已失效，请联系邀请发起人重新发送。';

function failure(cause: unknown, accepting = false): InvitationState {
  if (cause instanceof OnlineApiError) {
    const { code, status } = cause;
    if (code === 'LINK_EXPIRED' || code === 'LINK_NOT_FOUND' || status === 410 ||
        (accepting && (code === 'NOT_FOUND' || status === 404))) {
      return { phase: 'error', message: expired };
    }
    if (code === 'INVITATION_PREVIEW_UNSUPPORTED' || status === 404) {
      return { phase: 'error', message: unsupported };
    }
    if (code === 'CONFLICT' || status === 409) {
      return { phase: 'error', message: '你可能已加入计划，或邀请名额已用完。请联系邀请发起人确认。' };
    }
    if (status === 0 || code === 'OFFLINE') {
      return { phase: 'error', message: '网络不可用，请联网后重试。', retry: true };
    }
  }
  return { phase: 'error', retry: true, message: accepting
    ? '暂时无法确认是否已加入，请重新查看邀请。'
    : '暂时无法加载邀请，请稍后重试。' };
}

/** 邀请接受页。 */
export function InviteAcceptPage(): JSX.Element {
  const { token = '' } = useParams();
  const userId = useSessionUserId();
  // RequireAuth 负责登录回跳；换账号或链接后旧请求只能更新已卸载的实例。
  return <InviteAcceptance key={JSON.stringify([userId, token])} token={token} />;
}

function InviteAcceptance({ token }: { token: string }): JSX.Element {
  const { members } = useOnlineServices();
  const [state, setState] = useState<InvitationState>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const operation = useRef<symbol | null>(null);

  useEffect(() => {
    let active = true;
    async function load(): Promise<void> {
      if (!token) return setState({ phase: 'error', message: expired });
      if (typeof members.previewInvitation !== 'function') {
        return setState({ phase: 'error', message: unsupported });
      }
      setState({ phase: 'loading' });
      try {
        const preview = await members.previewInvitation(token);
        if (!active) return;
        if (typeof preview?.plan_title !== 'string' || !preview.plan_title.trim() ||
            (preview.role !== 'admin' && preview.role !== 'participant')) {
          setState({ phase: 'error', message: '邀请信息不完整，请联系邀请发起人确认。' });
          return;
        }
        setState({ phase: 'ready', preview });
      } catch (cause) {
        if (active) setState(failure(cause));
      }
    }
    void load();
    return () => {
      active = false;
      operation.current = null;
    };
  }, [attempt, members, token]);

  const prepareJoinedPlan = async (member: OnlineMember): Promise<void> => {
    if (operation.current !== null) return;
    if (!members.prepareInvitedPlan) {
      setState({ phase: 'joined', member, plan: 'ready' });
      return;
    }
    const request = Symbol();
    operation.current = request;
    setState({ phase: 'joined', member, plan: 'syncing' });
    let ready = false;
    try {
      ready = await members.prepareInvitedPlan(member.plan_id);
    } catch {
      // 同步出错不改变服务端已经确认的加入结果。
    }
    if (operation.current === request) {
      operation.current = null;
      setState({ phase: 'joined', member, plan: ready ? 'ready' : 'unavailable' });
    }
  };

  const accept = async (): Promise<void> => {
    if (state.phase !== 'ready' || operation.current !== null) return;
    const request = Symbol();
    operation.current = request;
    setState({ phase: 'accepting', preview: state.preview });
    let member: OnlineMember;
    try {
      member = await members.acceptInvitation(token);
    } catch (cause) {
      if (operation.current === request) {
        operation.current = null;
        setState(failure(cause, true));
      }
      return;
    }
    if (operation.current !== request) return;
    operation.current = null;
    await prepareJoinedPlan(member);
  };

  return (
    <div style={{ maxWidth: 520, margin: '0 auto', padding: '24px 16px', overflowWrap: 'anywhere' }}>
      <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
        <PageHeader title="接受旅行邀请" backTo="/plans" backTestId="invite-back" />
        {state.phase === 'loading' && <p role="status" className="ta-muted">正在加载邀请…</p>}
        {state.phase === 'error' && (
          <>
            <div role="alert" className="ta-notice ta-notice--danger" data-testid="invite-error">
              {state.message}
            </div>
            {state.retry && (
              <Button variant="outlined" sx={{ mt: 2 }} onClick={() => setAttempt(n => n + 1)}>
                重试预览
              </Button>
            )}
          </>
        )}
        {state.phase === 'joined' && (
          <div data-testid="invite-accepted">
            <div role="status" className="ta-notice ta-notice--info" style={{ marginBottom: 16 }}>
              已加入计划，你的身份是「{state.member.display_name}」。
              {state.plan === 'syncing' && '正在同步计划到此设备…'}
            </div>
            {state.plan === 'unavailable' && (
              <>
                <div role="alert" className="ta-notice ta-notice--danger">
                  计划尚未同步到此设备，请检查连接后重试同步，无需再次接受邀请。
                </div>
                <Button variant="outlined" sx={{ mt: 2 }} onClick={() => void prepareJoinedPlan(state.member)}>
                  重试同步
                </Button>
              </>
            )}
            {state.plan === 'ready' && (
              <Button
                component={Link}
                to={`/plans/${encodeURIComponent(state.member.plan_id)}`}
                variant="contained"
                data-testid="invite-open-plan"
              >
                打开旅行计划
              </Button>
            )}
          </div>
        )}
        {(state.phase === 'ready' || state.phase === 'accepting') && (
          <>
            <dl data-testid="invite-preview">
              <dt className="ta-small ta-muted">计划名称</dt>
              <Typography component="dd" variant="h6" sx={{ m: 0, mb: 2 }}>
                {state.preview.plan_title}
              </Typography>
              <dt className="ta-small ta-muted">加入后的计划角色</dt>
              <Typography component="dd" variant="subtitle1" sx={{ m: 0 }}>
                {MEMBER_ROLE_LABELS[state.preview.role]}
              </Typography>
            </dl>
            <Button
              variant="contained"
              disabled={state.phase === 'accepting'}
              onClick={() => void accept()}
              data-testid="invite-accept"
            >
              {state.phase === 'accepting' ? '正在加入…' : '接受邀请'}
            </Button>
          </>
        )}
      </Paper>
    </div>
  );
}

export default InviteAcceptPage;
