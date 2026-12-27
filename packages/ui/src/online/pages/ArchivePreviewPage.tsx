/**
 * 存档只读预览页（专注子页 · flush 滚动壳）。
 * ---------------------------------------------------------------
 * - 使用共享同源渲染器 `TripSurface` 挂载原生 DOM；
 * - 返回来源（行程页或草稿工作台）时重新打开存档面板并恢复自动存档分组；
 * - 无权限（非成员/已移除/非成员超管）统一显示 plan-no-access + 回到我的计划；
 *   加载中与普通网络错误仍保留可返回的头部；
 * - 恢复为当前走完成跳转（不留下旧存档条目），恢复提示写入工作区通知 store（重挂不丢）。
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import { useOnlineServices } from '../services.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { completeTo, navigateBackSafe, sanitizeReturnTo } from '../lib/navigation.js';
import { classifyPlanAccessError } from '../lib/planAccess.js';
import { pushPlanNotice } from '../lib/planUiStore.js';
import { useSessionUserId } from '../session.js';
import { Icon } from '../components/Icon.js';
import { MapToggleButton } from '../components/MapToggleButton.js';
import { TripSurface } from '../components/TripSurface.js';
import type { Member } from '@tripatlas/core/types';
import type { ItineraryVersionDetail, Plan } from '../types/domain.js';

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function archiveTitle(detail: ItineraryVersionDetail): string {
  const name = detail.archive_name?.trim();
  if (name) return name;
  return '存档';
}

/** 存档只读预览页属性：宿主可注入已加载的计划/成员/版本详情，首帧即完整渲染。 */
export interface ArchivePreviewPageProps {
  initialPlan?: Plan;
  initialMembers?: Member[];
  initialDetail?: ItineraryVersionDetail;
}

/** 存档只读预览页。 */
export function ArchivePreviewPage({
  initialPlan,
  initialMembers,
  initialDetail,
}: ArchivePreviewPageProps = {}): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const userId = useSessionUserId();
  const { planId = '', versionId = '' } = useParams<{ planId: string; versionId: string }>();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState('');

  const { data, loading, error, reload } = useAsyncData<{ plan: Plan | undefined; detail: ItineraryVersionDetail }>(
    async () => {
      const [plan, detail] = await Promise.all([
        services.plans.getPlanRecord(planId),
        services.itinerary.getVersionDetail(planId, versionId),
      ]);
      return { plan, detail };
    },
    [planId, versionId, services],
    true,
    initialPlan && initialDetail ? { plan: initialPlan, detail: initialDetail } : undefined,
  );
  const permissions = usePermissions(planId || null, data?.plan?.owner_user_id, undefined, initialMembers);
  const canWrite = permissions.ready && !permissions.error && permissions.can('itinerary:write');

  const stateRecord =
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown; archivesShowAuto?: unknown })
      : null;
  const returnTo = sanitizeReturnTo(stateRecord?.returnTo);
  const showAuto = stateRecord?.archivesShowAuto === true;
  const fallback = `/plans/${encodeURIComponent(planId)}/itinerary`;
  const backLabel = returnTo && /\/plans\/[^/]+\/drafts\/[^/]+/.test(returnTo) ? '返回草稿工作台' : '返回行程';

  const errorKind = error ? classifyPlanAccessError(error) : null;
  const hardErrorKind =
    !error ? null : errorKind;
  const noAccess =
    hardErrorKind === 'forbidden' ||
    permissions.forbidden ||
    (permissions.ready &&
      !permissions.error &&
      permissions.role === null &&
      data?.plan !== undefined);
  const notFound = hardErrorKind === 'notFound' || (!loading && !error && !data);

  const handleBack = useCallback((): void => {
    if (!planId) return;
    navigateBackSafe(navigate, location, {
      fallback,
      intent: {
        reopenArchives: true,
        ...(showAuto ? { archivesShowAuto: true } : {}),
      },
    });
  }, [fallback, location, navigate, planId, showAuto]);
  useBackRoute(handleBack, Boolean(planId));

  // 渲染器在布局阶段写入宿主；同步解析 `#trip-actions` 槽位，让地图入口按钮
  // 在首帧绘制前就位（与窄屏隐藏地图列同一帧生效，不能晚一帧造成布局跳动）。
  useLayoutEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  const handleRestore = async (): Promise<void> => {
    if (!data || restoring) return;
    setRestoring(true);
    setRestoreError('');
    try {
      const result = await services.itinerary.restoreArchive(planId, versionId);
      pushPlanNotice(userId, planId, {
        id: `archive-restore-${versionId}`,
        tone: 'success',
        text: `已恢复为存档「${archiveTitle(data.detail)}」· 恢复前的当前行程已自动存档`,
        autoHideMs: 0,
        undoAutoArchiveId: result.auto_archive_id,
        testId: 'itinerary-apply-notice',
        closeTestId: 'itinerary-apply-notice-close',
      });
      completeTo(navigate, location, `/plans/${encodeURIComponent(planId)}/itinerary`);
    } catch (cause) {
      setRestoreError(cause instanceof Error ? cause.message : '恢复存档失败，请重试');
    } finally {
      setRestoring(false);
    }
  };

  const head = (title: string, actions?: JSX.Element): JSX.Element => (
    <div className="ta-share-head ta-archive-head">
      <IconButton
        size="small"
        className="ta-back-button"
        aria-label={backLabel}
        title={backLabel}
        onClick={handleBack}
        data-testid="archive-preview-back"
      >
        <Icon name="arrow-left" size={20} />
      </IconButton>
      <div className="ta-archive-head__titles">
        <div className="ta-archive-head__titlerow">
          <h1 className="ta-share-head__title" data-testid="archive-preview-title">
            {title}
          </h1>
        </div>
      </div>
      {actions ?? null}
    </div>
  );

  if (noAccess) {
    return (
      <div className="ta-page ta-page--pad" data-testid="archive-preview-no-access">
        <div className="ta-notice ta-notice--danger" data-testid="plan-no-access">
          当前账号不是该计划的有效成员，无法查看该存档。
        </div>
        <Button component={Link} to="/plans" variant="contained" style={{ marginTop: 14 }} data-testid="plan-no-access-back">
          回到我的计划
        </Button>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        {head('正在读取存档…')}
        <CircularProgress size={26} />
        <span className="ta-muted ta-small">正在读取存档…</span>
      </div>
    );
  }

  if (notFound || (!permissions.ready && !permissions.error && !error)) {
    if (notFound) {
      return (
        <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
          {head('存档不存在')}
          <div className="ta-notice ta-notice--info">存档不存在或已被删除。</div>
          <Button variant="outlined" size="small" onClick={handleBack} data-testid="archive-preview-back-error">
            返回
          </Button>
        </div>
      );
    }
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        {head('正在读取存档…')}
        <CircularProgress size={26} />
      </div>
    );
  }

  if ((error && !data) || (permissions.error && !permissions.forbidden && !permissions.ready)) {
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        {head('存档预览')}
        <div className="ta-notice ta-notice--danger ta-notice--stack" role="alert" data-testid="archive-preview-error">
          <div className="ta-notice__body">
            {error ? `读取存档失败：${error.message}` : `读取计划权限失败：${permissions.error?.message ?? ''}`}
          </div>
          <div className="ta-notice__actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <Button
              variant="contained"
              size="small"
              onClick={() => {
                if (error) reload();
                else void permissions.refresh();
              }}
              data-testid="archive-preview-retry"
            >
              重试
            </Button>
            <Button variant="outlined" size="small" onClick={handleBack} data-testid="archive-preview-back-error">
              返回
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        {head('存档预览')}
        <div className="ta-notice ta-notice--info">存档不存在或已被删除。</div>
      </div>
    );
  }

  const { detail } = data;
  const title = archiveTitle(detail);

  return (
    <div className="ta-share-shell ta-archive-view" data-testid="archive-preview-page">
      <div className="ta-share-head ta-archive-head">
        <IconButton
          size="small"
          className="ta-back-button"
          aria-label={backLabel}
          title={backLabel}
          onClick={handleBack}
          data-testid="archive-preview-back"
        >
          <Icon name="arrow-left" size={20} />
        </IconButton>
        <div className="ta-archive-head__titles">
          <div className="ta-archive-head__titlerow">
            <h1 className="ta-share-head__title" data-testid="archive-preview-title">
              {title}
            </h1>
            <span className="ta-share-badge">只读存档</span>
          </div>
          <div className="ta-share-meta" data-testid="archive-preview-meta">
            {formatTime(detail.created_at)} · 只读快照，不影响当前行程
            {detail.note?.trim() ? ` · ${detail.note.trim()}` : ''}
          </div>
        </div>
        {canWrite ? (
          <Button
            size="small"
            variant="contained"
            className="ta-archive-head__restore ta-touch-target"
            onClick={() => {
              setRestoreError('');
              setRestoreOpen(true);
            }}
            data-testid="archive-preview-restore"
          >
            恢复为当前
          </Button>
        ) : null}
      </div>

      <div className="ta-share-trip">
        {actionSlot
          ? createPortal(
              <span className="ta-editbar" data-testid="archive-preview-edit-bar">
                <MapToggleButton
                  testId="archive-preview-map-toggle"
                  onClick={() => setMapOpen(true)}
                />
              </span>,
              actionSlot,
            )
          : null}
        <TripSurface
          data={detail.data}
          enableMap
          showMapArea
          inlineMapHidden
          hostRef={hostRef}
          height="100%"
          layout="embedded"
          mapOpen={mapOpen}
          onMapClose={() => setMapOpen(false)}
        />
      </div>

      <Dialog
        open={restoreOpen}
        onClose={() => (restoring ? undefined : setRestoreOpen(false))}
        fullWidth
        maxWidth="xs"
        className="ta-archive-subdialog"
        data-testid="archive-preview-restore-dialog"
      >
        <DialogTitle>恢复为当前行程？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>将用存档「{title}」替换当前行程。</p>
          <p className="ta-muted ta-small" style={{ marginBottom: 0 }}>
            当前行程会先自动存档，恢复后可在「存档 → 自动存档」中找回，也可立即撤销。
          </p>
          {restoreError ? (
            <div className="ta-notice ta-notice--danger" role="alert" data-testid="archive-preview-restore-error" style={{ marginTop: 10 }}>
              {restoreError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions className="ta-archive-subdialog__actions">
          <Button onClick={() => setRestoreOpen(false)} disabled={restoring} data-testid="archive-preview-restore-cancel">
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleRestore()}
            disabled={restoring}
            data-testid="archive-preview-restore-confirm"
          >
            {restoring ? '恢复中…' : '恢复为当前'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default ArchivePreviewPage;
