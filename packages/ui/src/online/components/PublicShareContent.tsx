import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { publicDtoToTrip } from '../lib/publicDto.js';
import type { TabKey } from '@tripatlas/core/renderer';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { MapToggleButton } from '../components/MapToggleButton.js';
import { TripSurface } from '../components/TripSurface.js';

/** 分享链接不含预算时只渲染行程与总览，不出现空的「预算」页签。 */
const SHARE_TABS_WITHOUT_BUDGET: readonly TabKey[] = ['trip', 'stay'];

export function PublicShareContent({ data, locked }: {
  data: OnlinePublicPlanDTO;
  locked: boolean;
}): JSX.Element {
  /** 窄屏全屏地图浮层（与行程页 / 草稿完整预览同一套入口）。 */
  const [mapOpen, setMapOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  /** 渲染器在布局阶段写入宿主后同步取一次 `#trip-actions` 槽位，保证「地图」按钮首帧就位。 */
  useLayoutEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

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
          {locked ? ' · 需要密码' : ''}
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
