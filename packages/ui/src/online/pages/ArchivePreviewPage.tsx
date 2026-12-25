/**
 * 存档只读预览页（与草稿完整预览 / 分享页同构）。
 * ---------------------------------------------------------------
 * - 使用共享同源渲染器 `TripSurface` 直接挂载原生 DOM，不再使用弹层内嵌 iframe；
 * - 紧凑头部 + 行程视口吃掉剩余高度，支持「每日行程 / 预算 / 总览与提醒」切换与全屏地图；
 * - 只读查看不影响当前行程；有写权限时可「恢复为当前」，恢复前自动存档并带撤销提示返回行程页。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import { useOnlineServices } from '../services.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { navigateBack } from '../lib/navigation.js';
import { Icon } from '../components/Icon.js';
import { TripSurface } from '../components/TripSurface.js';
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

/** 存档只读预览页。 */
export function ArchivePreviewPage(): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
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
  );
  const permissions = usePermissions(planId || null, data?.plan?.owner_user_id);
  const canWrite = permissions.can('itinerary:write');

  const handleBack = useCallback((): void => {
    if (!planId) return;
    navigateBack(location, navigate, `/plans/${planId}/itinerary`);
  }, [location, navigate, planId]);

  // 渲染器写入宿主后重新解析 `#trip-actions` 槽位，保证地图按钮 Portal 到当前节点。
  useEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  const handleRestore = async (): Promise<void> => {
    if (!data || restoring) return;
    setRestoring(true);
    setRestoreError('');
    try {
      const result = await services.itinerary.restoreArchive(planId, versionId);
      navigate(`/plans/${planId}/itinerary`, {
        replace: true,
        state: {
          itineraryNotice: {
            text: `已恢复为存档「${archiveTitle(data.detail)}」· 恢复前的当前行程已自动存档`,
            undoAutoArchiveId: result.auto_archive_id,
          },
        },
      });
    } catch (cause) {
      setRestoreError(cause instanceof Error ? cause.message : '恢复存档失败，请重试');
    } finally {
      setRestoring(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        <CircularProgress size={26} />
        <span className="ta-muted ta-small">正在读取存档…</span>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="ta-archive-view ta-archive-view--state" data-testid="archive-preview-page">
        <div className="ta-notice ta-notice--danger ta-notice--stack" role="alert" data-testid="archive-preview-error">
          <div className="ta-notice__body">
            {error ? `读取存档失败：${error.message}` : '存档不存在或已被删除'}
          </div>
          <div className="ta-notice__actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <Button variant="contained" size="small" onClick={reload} data-testid="archive-preview-retry">
              重试
            </Button>
            <Button variant="outlined" size="small" onClick={handleBack} data-testid="archive-preview-back-error">
              返回行程
            </Button>
          </div>
        </div>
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
          aria-label="返回"
          title="返回"
          onClick={handleBack}
          data-testid="archive-preview-back"
        >
          <Icon name="arrow-left" size={18} />
        </IconButton>
        <h1 className="ta-share-head__title" data-testid="archive-preview-title">
          {title}
        </h1>
        <span className="ta-share-badge">只读存档</span>
        <div className="ta-share-meta" data-testid="archive-preview-meta">
          {formatTime(detail.created_at)} · 只读快照，不影响当前行程
          {detail.note?.trim() ? ` · ${detail.note.trim()}` : ''}
        </div>
        {canWrite ? (
          <Button
            size="small"
            variant="contained"
            className="ta-archive-head__restore"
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
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<Icon name="map-pin" size={15} />}
                  className="ta-trip-map-toggle"
                  data-testid="archive-preview-map-toggle"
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
        <TripSurface
          data={detail.data}
          enableMap
          showMapArea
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
