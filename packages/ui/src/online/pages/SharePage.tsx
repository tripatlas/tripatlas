/**
 * 分享页（匿名只读）。
 * ---------------------------------------------------------------
 * 【红线】
 * - **只读**：只有浏览，不提供任何写入或二次分发入口；
 * - **只行程**：内容只含行程域，账务相关实体不进入本页（物理隔离）；
 * - 行程内容**完全由同源渲染器产出**，与 App 内所见一致；
 * - 地图：宿主注入凭证时启用真实在线地图；未配置仍降级为示意图，不会白屏。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import CircularProgress from '@mui/material/CircularProgress';
import { OnlineApiError, useOnlineServices } from '../services.js';
import { publicDtoToTrip } from '../lib/publicDto.js';
import type { TabKey } from '@tripatlas/core/renderer';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { MapToggleButton } from '../components/MapToggleButton.js';
import { TripSurface } from '../components/TripSurface.js';

/** 分享链接不含预算时只渲染行程与总览，不出现空的「预算」页签。 */
const SHARE_TABS_WITHOUT_BUDGET: readonly TabKey[] = ['trip', 'stay'];

type PasswordGate = 'required' | 'wrong' | 'cooldown';

interface PasswordFailure {
  gate: PasswordGate;
  retryAfterMinutes?: number;
  message: string;
  passwordError: string;
}

function detailRecord(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  return details as Record<string, unknown>;
}

function classifyPasswordFailure(cause: OnlineApiError): PasswordFailure | null {
  if (
    cause.status !== 401 &&
    cause.status !== 423 &&
    cause.code !== 'PASSWORD_REQUIRED' &&
    cause.code !== 'PASSWORD_LOCKED'
  ) {
    return null;
  }
  const details = detailRecord(cause.details);
  if (cause.code === 'PASSWORD_LOCKED') {
    const rawMinutes = details?.['retry_after_minutes'];
    const minutes =
      typeof rawMinutes === 'number' && Number.isFinite(rawMinutes)
        ? Math.max(1, Math.round(rawMinutes))
        : null;
    return {
      gate: 'cooldown',
      ...(minutes !== null ? { retryAfterMinutes: minutes } : {}),
      message:
        minutes !== null
          ? `密码错误次数过多，请 ${minutes} 分钟后再试。`
          : cause.message || '密码错误次数过多，请稍后再试。',
      passwordError: '',
    };
  }
  if (details?.['wrong_password'] === true) {
    return {
      gate: 'wrong',
      message: '',
      passwordError: cause.message || '访问密码不正确',
    };
  }
  return {
    gate: 'required',
    message: '该链接需要访问密码。',
    passwordError: '',
  };
}

/** 到时只开放手动检查；未返回等待时长时也由访客主动检查。 */
function PasswordCooldown({ message, minutes, retry }: {
  message: string; minutes: number | undefined; retry: () => void;
}): JSX.Element {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (minutes === undefined) return;
    const timer = setTimeout(() => setElapsed(true), minutes * 60_000);
    return () => clearTimeout(timer);
  }, [minutes]);
  return (
    <div role="status">
      <div className="ta-notice ta-notice--warn" style={{ marginBottom: 14 }}>
        {elapsed ? '等待时间已到，请重新验证。' : message}
      </div>
      {elapsed || minutes === undefined ? (
        <Button variant="contained" onClick={retry}>重新验证</Button>
      ) : null}
    </div>
  );
}

/** 分享页。 */
export function SharePage(): JSX.Element {
  const services = useOnlineServices();
  const { token = '' } = useParams<{ token: string }>();
  const [searchParams] = useSearchParams();
  const [data, setData] = useState<OnlinePublicPlanDTO | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'unavailable' | 'locked'>('loading');
  const [cooldown, setCooldown] = useState<{ requestId: number; minutes: number | undefined } | null>(null);
  const [message, setMessage] = useState('');
  const [password, setPassword] = useState('');
  /** 窄屏全屏地图浮层（与行程页 / 草稿完整预览同一套入口）。 */
  const [mapOpen, setMapOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const [passwordError, setPasswordError] = useState('');
  const [submittingPassword, setSubmittingPassword] = useState(false);
  const requestSeqRef = useRef(0);

  /** 渲染器在布局阶段写入宿主后同步取一次 `#trip-actions` 槽位，保证「地图」按钮首帧就位。 */
  useLayoutEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  const applySharePassword = useCallback(
    (password: string | undefined): void => {
      try {
        const pending = services.share.setSharePassword(password) as unknown;
        if (pending && typeof (pending as PromiseLike<void>).then === 'function') {
          void Promise.resolve(pending).catch(() => undefined);
        }
      } catch {
        // 宿主未实现分享口令时忽略
      }
    },
    [services],
  );

  /** 拉取分享数据。 */
  const load = useCallback(
    async (pwd: string | undefined, mode: 'initial' | 'submit'): Promise<void> => {
      const requestId = ++requestSeqRef.current;
      if (mode === 'initial') {
        setStatus('loading');
        setPassword('');
      } else {
        setSubmittingPassword(true);
        setPasswordError('');
      }
      // 重试和重新验证只检查链接状态，不沿用上次提交的口令。
      applySharePassword(pwd);
      try {
        const result = await services.share.getPublicPlan(token);
        if (requestSeqRef.current !== requestId) return;
        if (!result) {
          setData(null);
          setStatus('unavailable');
          setMessage('链接不存在、已撤销或已过期。');
          setSubmittingPassword(false);
          return;
        }
        setData(result);
        setStatus('ready');
        setMessage('');
        setPasswordError('');
        setSubmittingPassword(false);
      } catch (cause) {
        if (requestSeqRef.current !== requestId) return;
        setSubmittingPassword(false);
        if (cause instanceof OnlineApiError) {
          const failure = classifyPasswordFailure(cause);
          if (failure) {
            setData(null);
            setStatus('locked');
            setCooldown(failure.gate === 'cooldown' ? { requestId, minutes: failure.retryAfterMinutes } : null);
            setMessage(failure.message);
            setPasswordError(failure.passwordError);
            return;
          }
        }
        setData(null);
        setStatus(cause instanceof OnlineApiError && cause.status === 410 ? 'unavailable' : 'error');
        setMessage(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [applySharePassword, services, token],
  );

  // 路由 token 变化或离开时清除旧内容与口令，并让旧请求结果失效。
  useLayoutEffect(() => {
    requestSeqRef.current += 1;
    setData(null);
    setMessage('');
    setPasswordError('');
    setCooldown(null);
    setSubmittingPassword(false);
    void load(undefined, 'initial');
    return () => {
      requestSeqRef.current += 1;
      applySharePassword(undefined);
    };
  }, [applySharePassword, load, token]);

  const submitPassword = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (submittingPassword || cooldown) return;
    void load(password, 'submit');
  };

  if (status === 'loading') {
    return <div className="ta-share-page ta-muted ta-small">加载中…</div>;
  }

  const retry = (): void => { void load(undefined, 'initial'); };
  if (status === 'error' || status === 'unavailable') {
    return (
      <div className="ta-share-page" style={{ maxWidth: 520, margin: '0 auto' }}>
        <div className="ta-notice ta-notice--danger" role="alert">{message}</div>
        {status === 'error' ? <Button sx={{ mt: 2 }} variant="outlined" onClick={retry}>重试</Button> : null}
      </div>
    );
  }

  if (status === 'locked') {
    return (
      <div className="ta-share-page" style={{ maxWidth: 420, margin: '0 auto' }}>
        {cooldown ? (
          <PasswordCooldown key={cooldown.requestId} message={message} minutes={cooldown.minutes} retry={retry} />
        ) : message ? (
          <div className="ta-notice ta-notice--warn" style={{ marginBottom: 14 }}>
            {message}
          </div>
        ) : null}
        {!cooldown ? (
          <form
            onSubmit={submitPassword}
            data-testid="share-password-form"
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}
          >
            <TextField
              size="small"
              label="访问密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              type="password"
              error={Boolean(passwordError)}
              helperText={passwordError || undefined}
              disabled={submittingPassword}
              autoComplete="current-password"
              data-testid="share-password"
            />
            <Button
              type="submit"
              variant="contained"
              disabled={submittingPassword}
              startIcon={
                submittingPassword ? (
                  <CircularProgress size={14} color="inherit" aria-hidden="true" />
                ) : undefined
              }
            >
              {submittingPassword ? '验证中…' : '查看'}
            </Button>
          </form>
        ) : null}
      </div>
    );
  }

  if (!data) return <div className="ta-share-page">暂无内容</div>;

  const trip = publicDtoToTrip(data);
  // 链接级地图开关；老链接 / 老服务端不带该字段时按「显示地图」处理。
  const showMap = data.public_meta.show_map !== false;
  const meta = data.plan_public.meta;
  const metaText = [
    meta.origin ? `${meta.origin} 出发` : '',
    `${meta.days} 天 ${meta.nights} 晚`,
    meta.start_date ? `${meta.start_date}—${meta.end_date ?? ''}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    /* 顶栏与标题是紧凑头部，行程容器吃掉剩余高度；与完整预览共用同一套内容区结构。 */
    <div className="ta-share-shell">
      <div className="ta-share-head">
        <span className="ta-sr-only">你正在查看只读分享视图</span>
        <span className="ta-sr-only">账单不包含在分享内容中</span>
        <h1 className="ta-share-head__title">{data.plan_public.title}</h1>
        <span className="ta-share-badge">只读分享</span>
        <div className="ta-share-meta" data-testid="share-meta">
          {metaText} · 不含账单
          {searchParams.get('locked') === '1' ? ' · 需要密码' : ''}
        </div>
        {data.public_meta.show_members && data.plan_public.members?.length ? (
          <div className="ta-share-members">
            同行人：{data.plan_public.members.map((member) => member.display_name).join('、')}
          </div>
        ) : null}
      </div>

      <div className="ta-share-trip">
        {showMap && actionSlot
          ? createPortal(
              <span className="ta-editbar" data-testid="share-edit-bar">
                <MapToggleButton testId="share-map-toggle" onClick={() => setMapOpen(true)} />
              </span>,
              actionSlot,
            )
          : null}
        {/* ★ 同源渲染：与 App 内完全一致。
            「在地图上看」是**链接级开关**（创建者决定）：关掉时分享页不渲染地图区域，
            只留行程文字；开启时加载真实在线地图。
            分享页只展示行程，费用口径由行程 Tab 内的费用面板负责。 */}
        <TripSurface
          data={trip}
          enableMap={showMap}
          showMapArea={showMap}
          inlineMapHidden={showMap}
          hostRef={hostRef}
          height="100%"
          layout="embedded"
          tabs={data.public_meta.includes_budget === false ? SHARE_TABS_WITHOUT_BUDGET : undefined}
          mapOpen={mapOpen}
          onMapClose={() => setMapOpen(false)}
        />
      </div>
    </div>
  );
}

export default SharePage;
