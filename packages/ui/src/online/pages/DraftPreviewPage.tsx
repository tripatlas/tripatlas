/**
 * 草稿完整预览页（`/plans/:planId/drafts/:draftId/preview`）。
 * ---------------------------------------------------------------
 * 从草稿评审页「完整预览」进入的只读页面，每次进入都读取草稿最新内容，
 * 由共享渲染器以交互模式直接渲染草稿的 `payload`（行程 / 费用 / 总览切换、
 * 日期与费用筛选、地图），与草稿评审页的轻量静态视图互不影响。
 *
 * 不加载版本列表与「改前」内容，不注入实际记账 / 成员数据，
 * 也不挂载编辑、记一笔、采纳或打回操作。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import type { DraftView } from '../types/drafts.js';
import { useOnlineServices } from '../services.js';
import { PageHeader } from '../components/PageHeader.js';
import { Icon } from '../components/Icon.js';
import { TripSurface } from '../components/TripSurface.js';
import { navigateBack } from '../lib/navigation.js';
import '../styles/draftPreview.css';

/** 草稿完整预览页。 */
export function DraftPreviewPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId, draftId } = useParams<{ planId: string; draftId: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  const hostRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<DraftView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);

  /** 返回草稿评审页；从评审页进入时按来源退回，直接打开或刷新时回到该草稿页。 */
  const handleBack = useCallback((): void => {
    if (!planId) return;
    const fallback = draftId
      ? `/plans/${planId}/drafts/${draftId}`
      : `/plans/${planId}/drafts`;
    navigateBack(location, navigate, fallback);
  }, [draftId, location, navigate, planId]);

  /** 读取草稿最新内容；不请求版本列表 / 改前内容 / 实际记账。 */
  const load = useCallback(async (): Promise<void> => {
    if (!draftId) return;
    setLoading(true);
    setLoadError(null);
    setMapOpen(false);
    try {
      const next = await services.drafts.getDraft(draftId);
      setDraft(next);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [draftId, services]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * 渲染器重挂后 `#trip-actions` 槽位仍在同一个宿主内；
   * 每次提交后重新取一次，保证「地图」按钮 Portal 到当前槽位。
   */
  useEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  if (!planId || !draftId) return <div>缺少必要的地址参数</div>;

  if (loading) {
    return (
      <div data-testid="draft-preview-page" className="ta-draft-preview-page">
        <div className="ta-draft-preview__head">
          <PageHeader title="完整预览" onBack={handleBack} backTestId="draft-preview-back" />
        </div>
        <div className="ta-draft-preview__state ta-draft-preview__state--center">
          <CircularProgress size={28} />
        </div>
      </div>
    );
  }

  if (loadError || !draft) {
    return (
      <div data-testid="draft-preview-page" className="ta-draft-preview-page">
        <div className="ta-draft-preview__head">
          <PageHeader title="完整预览" onBack={handleBack} backTestId="draft-preview-back" />
        </div>
        <div className="ta-draft-preview__state">
          <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="draft-preview-load-error">
            <div className="ta-notice__body">读取失败：{loadError ?? '草稿不存在'}</div>
            <div className="ta-notice__actions">
              <Button
                type="button"
                size="small"
                variant="outlined"
                onClick={() => void load()}
                data-testid="draft-preview-reload"
              >
                重新加载
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const tripTitle =
    (draft.payload && typeof draft.payload.title === 'string' && draft.payload.title.trim()) ||
    '我的行程';

  return (
    <div data-testid="draft-preview-page" className="ta-draft-preview-page">
      <div className="ta-draft-preview__head">
        <PageHeader
          title={tripTitle}
          subtitle="只读预览 · 仅展示草稿最新内容，不含实际记账"
          onBack={handleBack}
          backTestId="draft-preview-back"
        />
      </div>

      <div className="ta-draft-preview__body">
        {actionSlot
          ? createPortal(
              <span className="ta-editbar" data-testid="draft-preview-edit-bar">
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<Icon name="map-pin" size={15} />}
                  data-testid="draft-preview-map-toggle"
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
          data={draft.payload}
          hostRef={hostRef}
          height="100%"
          layout="embedded"
          mapOpen={mapOpen}
          onMapClose={() => setMapOpen(false)}
        />
      </div>
    </div>
  );
}

export default DraftPreviewPage;
