/**
 * 分享页（匿名只读）。
 * ---------------------------------------------------------------
 * 【红线】
 * - **只读**：只有浏览，不提供任何写入或二次分发入口；
 * - **只行程**：内容只含行程域，账务相关实体不进入本页（物理隔离）；
 * - 行程内容**完全由同源渲染器产出**，与 App 内所见一致；
 * - 地图：宿主注入凭证时启用真实在线地图；未配置仍降级为示意图，不会白屏。
 */

import { useCallback, useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { OnlineApiError, useOnlineServices } from '../services.js';
import { publicDtoToTrip } from '../lib/publicDto.js';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { TripSurface } from '../components/TripSurface.js';

/** 分享页。 */
export function SharePage(): JSX.Element {
  const services = useOnlineServices();
  const { token = '' } = useParams<{ token: string }>();
  const [searchParams] = useSearchParams();
  const [data, setData] = useState<OnlinePublicPlanDTO | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'locked'>('loading');
  const [message, setMessage] = useState('');
  const [password, setPassword] = useState('');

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
    async (pwd?: string): Promise<void> => {
      setStatus('loading');
      if (pwd !== undefined) applySharePassword(pwd);
      try {
        const result = await services.share.getPublicPlan(token);
        if (!result) {
          setStatus('error');
          setMessage('链接不存在、已撤销或已过期。');
          return;
        }
        setData(result);
        setStatus('ready');
      } catch (cause) {
        if (cause instanceof OnlineApiError && (cause.status === 401 || cause.status === 423)) {
          setStatus('locked');
          setMessage('该链接需要访问密码。');
          return;
        }
        setStatus('error');
        setMessage(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [applySharePassword, services, token],
  );

  // 首次加载（URL 上带 `locked=1` 表示需要口令）。
  useEffect(() => {
    void load();
  }, []);

  // 离开分享页时尽力清除口令；宿主未提供口令设置时忽略。
  useEffect(() => () => applySharePassword(undefined), [applySharePassword]);

  if (status === 'loading') {
    return <div className="ta-share-page ta-muted ta-small">加载中…</div>;
  }

  if (status === 'error') {
    return (
      <div className="ta-share-page" style={{ maxWidth: 520, margin: '0 auto' }}>
        <div className="ta-notice ta-notice--danger">{message}</div>
      </div>
    );
  }

  if (status === 'locked') {
    return (
      <div className="ta-share-page" style={{ maxWidth: 420, margin: '0 auto' }}>
        <div className="ta-notice ta-notice--warn" style={{ marginBottom: 14 }}>
          {message}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <TextField
            size="small"
            label="访问密码"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            type="password"
            data-testid="share-password"
          />
          <Button variant="contained" onClick={() => void load(password)}>
            查看
          </Button>
        </div>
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
    /* 顶栏与标题是定高块，行程容器吃掉剩余高度；提示条换行或多一行同行人也不会裁掉地图。 */
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg)',
      }}
    >
      <div
        style={{
          flex: 'none',
          padding: '10px 18px',
          background: 'var(--card)',
          borderBottom: '1px solid var(--line)',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <b style={{ fontSize: 13 }}>你正在查看只读分享视图</b>
        <span className="ta-notice ta-notice--info ta-small" style={{ padding: '2px 8px' }}>
          ⓘ 账单不包含在分享内容中
        </span>
        {searchParams.get('locked') === '1' ? (
          <span className="ta-small ta-muted">（需要密码）</span>
        ) : null}
      </div>

      <div className="ta-share-head" style={{ flex: 'none', padding: '14px 18px' }}>
        <h1 style={{ margin: 0, fontSize: 19 }}>{data.plan_public.title}</h1>
        <div className="ta-muted ta-small" style={{ marginTop: 2 }} data-testid="share-meta">
          {metaText}
        </div>
        {data.public_meta.show_members && data.plan_public.members?.length ? (
          <div className="ta-small ta-muted" style={{ marginTop: 4 }}>
            同行人：{data.plan_public.members.map((member) => member.display_name).join('、')}
          </div>
        ) : null}
      </div>

      <div style={{ flex: 1, minHeight: 420, display: 'flex', flexDirection: 'column' }}>
        {/* ★ 同源渲染：与 App 内、导出 HTML 完全一致。
            「在地图上看」是**链接级开关**（创建者决定）：关掉时分享页不渲染地图区域，
            只留行程文字；开启时加载真实在线地图。
            分享页只展示行程，费用口径由行程 Tab 内的费用面板负责。 */}
        <TripSurface data={trip} enableMap={showMap} height="100%" showMapArea={showMap} />
      </div>
    </div>
  );
}

export default SharePage;
