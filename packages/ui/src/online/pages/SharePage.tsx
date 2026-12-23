/**
 * 分享页（匿名只读）。
 * ---------------------------------------------------------------
 * 【红线】
 * - **只读**：只有浏览，不提供任何写入或二次分发入口；
 * - **只行程**：内容只含行程域，账务相关实体不进入本页（物理隔离）；
 * - 行程内容**完全由同源渲染器产出**，与 App 内所见一致；
 * - 地图：宿主注入凭证时启用真实在线地图；未配置仍降级为示意图，不会白屏。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { OnlineApiError, useOnlineServices } from '../services.js';
import { publicDtoToTrip } from '../lib/publicDto.js';
import type { TabKey } from '@tripatlas/core/renderer';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { Icon } from '../components/Icon.js';
import { TripSurface } from '../components/TripSurface.js';

/** 分享链接不含预算时只渲染行程与总览，不出现空的「预算」页签。 */
const SHARE_TABS_WITHOUT_BUDGET: readonly TabKey[] = ['trip', 'stay'];

/** 分享页。 */
export function SharePage(): JSX.Element {
  const services = useOnlineServices();
  const { token = '' } = useParams<{ token: string }>();
  const [searchParams] = useSearchParams();
  const [data, setData] = useState<OnlinePublicPlanDTO | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'locked'>('loading');
  const [message, setMessage] = useState('');
  const [password, setPassword] = useState('');
  /** 窄屏全屏地图浮层（与行程页 / 草稿完整预览同一套入口）。 */
  const [mapOpen, setMapOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);

  /** 渲染器写入宿主后重新取一次 `#trip-actions` 槽位，保证「地图」按钮 Portal 到当前节点。 */
  useEffect(() => {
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
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<Icon name="map-pin" size={15} />}
                  className="ta-trip-map-toggle"
                  data-testid="share-map-toggle"
                  aria-label="地图"
                  title="地图"
                  onClick={() => setMapOpen(true)}
                  onMouseDown={(event) => event.preventDefault()}
                  sx={{
                    minHeight: 27,
                    minWidth: 76,
                    py: 0.125,
                    px: 1,
                    fontSize: 12,
                    justifyContent: 'center',
                  }}
                >
                  地图
                </Button>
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
