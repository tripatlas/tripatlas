/**
 * 计划详情页。
 * ---------------------------------------------------------------
 * 页级 Tab：行程 / 记账 / 团队。
 * 行程 Tab 的内容**完全由同源渲染器产出**（见 `ItineraryTab`）。
 *
 * 【导航层级（三层，三种形态，永不同形相撞）】
 * L0 全局导航 → 顶栏（桌面）/ 底部 Tab Bar（移动）
 * L1 计划分区 → 本页**下划线页签**（行程 / 记账 / 团队）
 * L2 行程视图 → 渲染器自带的**分段控件**（每日行程 / 预算 / 总览与提醒）
 * L3 筛选 → 渲染器自带的**胶囊 chip**（日期）
 *
 * 【为什么版本切换与导入/分享在页头】
 * 日期选择器只由渲染器自带 chip 提供；版本切换与导入/分享放在页头，
 * 行程外壳状态（`useTripShell`）也提升到页头，避免多套同状态 UI。
 * 窄屏（≤768px）页头只留标题与「更多」菜单，其余入口收进菜单，避免按钮换行挤占首屏。
 */

import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Snackbar from '@mui/material/Snackbar';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useTripShell } from '../hooks/useTripShell.js';
import { useTabSlide } from '../hooks/useTabSlide.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { copyText } from '../lib/clipboard.js';
import { omitRouteStateKey } from '../lib/navigation.js';
import { resolveShareUrl } from '../host.js';
import { Icon } from '../components/Icon.js';
import { AiDrawer } from '../components/AiDrawer.js';
import { DeletePlanDialog } from '../components/DeletePlanDialog.js';
import { ArchivesPanel } from '../components/ArchivesPanel.js';
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import { SyncConflictEntry } from '../components/SyncConflictEntry.js';
import { ItineraryTab } from './ItineraryTab.js';
import { ExpenseTab } from './ExpenseTab.js';
import { TeamTab } from './TeamTab.js';
import { DraftsTab } from './DraftsTab.js';
import type { Plan } from '../types/domain.js';
import type { DraftSummary } from '../types/drafts.js';

/** 页级 Tab 标识。 */
type DetailTab = 'itinerary' | 'expenses' | 'team' | 'drafts';

/** 计划详情页。 */
export function PlanDetailPage(): JSX.Element {
  const services = useOnlineServices();
  const publicShareEnabled = useAppFeature('publicShare');
  const aiEnabled = useAppFeature('externalAi');
  const { planId } = useParams<{ planId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  /** 「分享」下拉（只有「复制分享链接」）。 */
  const [shareMenuAnchor, setShareMenuAnchor] = useState<HTMLElement | null>(null);
  /** 复制结果的即时回显（成功 / 失败原因）。 */
  const [shareNotice, setShareNotice] = useState('');
  /** 「和 AI 改」抽屉开合（入口在页头「导入」旁；只读成员也能取材）。 */
  const [aiOpen, setAiOpen] = useState(false);
  /** 删除计划确认对话框。 */
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  /** 存档面板（命名存档 / 自动存档）。 */
  const [archivesOpen, setArchivesOpen] = useState(false);
  /** 存档面板「自动存档」分组是否展开（从预览返回时恢复）。 */
  const [archivesShowAuto, setArchivesShowAuto] = useState(false);
  /** 从草稿工作台应用成功后带回的提示（撤销应用 / 查看自动存档）。 */
  const [itineraryNotice, setItineraryNotice] = useState<{ text: string; undoAutoArchiveId?: string | null } | null>(() => {
    const state = location.state as { itineraryNotice?: { text?: string; undoAutoArchiveId?: string | null } } | null;
    const incoming = state?.itineraryNotice;
    return incoming?.text ? { text: incoming.text, undoAutoArchiveId: incoming.undoAutoArchiveId } : null;
  });
  const [undoingApply, setUndoingApply] = useState(false);

  useEffect(() => {
    const state = location.state as {
      itineraryNotice?: { text?: string; undoAutoArchiveId?: string | null };
      reopenArchives?: boolean;
      archivesShowAuto?: boolean;
    } | null;
    const incoming = state?.itineraryNotice;
    const reopenArchives = state?.reopenArchives === true;
    if (!incoming?.text && !reopenArchives) return;
    if (incoming?.text) {
      setItineraryNotice({ text: incoming.text, undoAutoArchiveId: incoming.undoAutoArchiveId });
    }
    if (reopenArchives) {
      setArchivesShowAuto(state?.archivesShowAuto === true);
      setArchivesOpen(true);
    }
    // 一次性标记已消费：只清用过的 key，保留 origin 来源栈，返回/刷新不重复弹出。
    let nextState: unknown = location.state;
    if (incoming?.text) nextState = omitRouteStateKey(nextState, 'itineraryNotice');
    if (reopenArchives) {
      nextState = omitRouteStateKey(nextState, 'reopenArchives');
      nextState = omitRouteStateKey(nextState, 'archivesShowAuto');
    }
    navigate(`${location.pathname}${location.search}`, { replace: true, state: nextState });
  }, [location.key, location.pathname, location.search, location.state, navigate]);

  const handleUndoApply = async (): Promise<void> => {
    const autoArchiveId = itineraryNotice?.undoAutoArchiveId;
    if (!planId || !autoArchiveId || undoingApply) return;
    setUndoingApply(true);
    try {
      await services.itinerary.restoreArchive(planId, autoArchiveId);
      setItineraryNotice({ text: '已撤销应用，当前行程已恢复到应用前内容' });
      await shell.reload();
      reloadPlan();
    } catch (cause) {
      setItineraryNotice({
        text: cause instanceof Error ? `撤销失败：${cause.message}` : '撤销失败，请重试',
        undoAutoArchiveId: autoArchiveId,
      });
    } finally {
      setUndoingApply(false);
    }
  };

  const { data: plan, loading, error: planError, reload: reloadPlan } = useAsyncData<Plan | undefined>(
    () => (planId ? services.plans.getPlanRecord(planId) : Promise.resolve(undefined)),
    [planId, services],
  );
  const shell = useTripShell(planId ?? null, null);
  const permissions = usePermissions(planId ?? null, plan?.owner_user_id);
  const version = shell.state.version;
  const activeVersion = shell.state.activeVersion;
  /** 窄屏：页头只留标题 +「更多」，其余入口进菜单（桌面端保持平铺按钮）。 */
  const isMobile = useMediaQuery('(max-width:768px)');
  const canWriteItinerary = permissions.can('itinerary:write');
  /** 待确认草稿角标（只统计未过期的 pending）。 */
  const { data: pendingDraftRows, reload: reloadPendingDrafts } = useAsyncData<DraftSummary[]>(
    () =>
      planId && canWriteItinerary
        ? services.drafts.listDrafts(planId, 'pending')
        : Promise.resolve([]),
    [planId, canWriteItinerary, services, version?.id],
  );
  const pendingDraftCount = (pendingDraftRows ?? []).filter(
    (draft) => draft.status === 'pending' && !draft.expired,
  ).length;

  const tab: DetailTab = useMemo(() => {
    if (location.pathname.endsWith('/expenses')) return 'expenses';
    if (location.pathname.endsWith('/team')) return 'team';
    if (location.pathname.endsWith('/drafts')) return 'drafts';
    // `/versions/:versionId` 也是行程视图（看历史版本），默认落点就是行程。
    return 'itinerary';
  }, [location.pathname]);
  const tabSlideClass = useTabSlide(tab, ['itinerary', 'expenses', 'team', 'drafts']);

  /**
   * 副标题：窄屏只留天数与日期（去掉出发地与地图标识这类占宽度的说明），
   * 桌面端保留「出发地出发 · 天数 · 日期」。
   */
  const metaText = useMemo(() => {
    const parts: string[] = [];
    if (!isMobile && plan?.origin) parts.push(`${plan.origin} 出发`);
    if (version) parts.push(`${version.data.meta.days} 天 ${version.data.meta.nights} 晚`);
    if (plan?.date_from) parts.push(`${plan.date_from}—${plan.date_to ?? ''}`);
    else parts.push('出发日期待定');
    return parts.join(' · ');
  }, [isMobile, plan, version]);

  if (!planId) return <div>缺少计划 id</div>;

  if (loading && !plan) {
    return (
      <div className="ta-page ta-page--pad">
        <div className="ta-skeleton" style={{ height: 26, width: 220, marginBottom: 12 }} />
        <div className="ta-skeleton" style={{ height: 14, width: 320 }} />
      </div>
    );
  }

  if (planError) {
    return (
      <div className="ta-page ta-page--pad" style={{ maxWidth: 520 }}>
        <div className="ta-notice ta-notice--danger" data-testid="plan-load-error">
          加载失败：{planError.message}
        </div>
        <Button variant="contained" style={{ marginTop: 14 }} onClick={() => reloadPlan()} data-testid="plan-load-retry">
          重试
        </Button>
      </div>
    );
  }

  if (!plan) {
    return (
      <div className="ta-page ta-page--pad">
        <p style={{ marginBottom: 12 }}>计划不存在或已被删除。</p>
        <Button component={Link} to="/plans" variant="contained">
          回到我的计划
        </Button>
      </div>
    );
  }

  /**
   * 复制分享链接（分享是**唯一**正式出口）。
   *
   * 【行为】已有可用链接就复制它（令牌对创建者一直可见），没有再创建一条，
   * 免得每次点「复制分享链接」都多出一条一次性链接。
   */
  const handleCopyShareLink = async (): Promise<void> => {
    setShareMenuAnchor(null);
    setShareNotice('');
    if (!publicShareEnabled || !services.share) return;
    try {
      // 同步门禁：本机还有待同步修改或未解决冲突时，不能创建分享（避免分享到旧内容）。
      if (services.sync) {
        const status = await services.sync.readStatus().catch(() => null);
        if (status && (status.pendingCount > 0 || status.openConflictCount > 0)) {
          const parts: string[] = [];
          if (status.pendingCount > 0) parts.push(`${status.pendingCount} 条修改待同步`);
          if (status.openConflictCount > 0) parts.push(`${status.openConflictCount} 个冲突待处理`);
          setShareNotice(
            `本机还有${parts.join('、')}（可能包含其他计划），请先完成同步后再创建分享链接`,
          );
          return;
        }
      }
      const links = await services.share.listShareLinks(planId);
      const reusable = links.find(
        (link) =>
          !link.revoked &&
          Boolean(link.token) &&
          link.mode === 'frozen' &&
          link.frozen_version_id === (activeVersion?.id ?? null),
      );
      if (reusable?.token) {
        const ok = await copyText(resolveShareUrl(`/s/${reusable.token}`));
        setShareNotice(ok ? '已复制分享链接' : '复制失败，请手动复制');
        return;
      }
      const created = await services.share.createShareLink(planId, {
        include_budget: true,
        show_members: false,
        include_notes: true,
        mode: 'frozen',
        show_map: true,
      });
      const url = resolveShareUrl(created.url);
      const ok = await copyText(url);
      setShareNotice(
        ok ? '已创建并复制分享链接 · 内容已固定为当前行程' : `已创建（内容固定为当前行程）：${url}`,
      );
    } catch (cause) {
      setShareNotice(cause instanceof Error ? cause.message : '复制分享链接失败');
    }
  };

  /** 删除计划（软删除；列表页接续 10 秒撤销提示）。 */
  const handleDelete = async (): Promise<void> => {
    setMenuAnchor(null);
    setDeleteConfirmOpen(false);
    try {
      await services.plans.deletePlan(planId);
      navigate('/plans', { state: { undoPlanId: planId } });
    } catch (cause) {
      setShareNotice(cause instanceof Error ? cause.message : '删除失败，请重试');
    }
  };

  const canDeletePlan = permissions.can('plan:delete');
  const showArchivesItem = tab === 'itinerary' && permissions.can('itinerary:read');
  const showAiItem =
    aiEnabled && tab === 'itinerary' && Boolean(version) && permissions.can('itinerary:read');
  const showShareItem =
    publicShareEnabled && permissions.can('itinerary:export') && Boolean(version);
  const mobileLeadingItems = showArchivesItem || showAiItem || showShareItem;
  const mobileHasMenu = mobileLeadingItems || canDeletePlan;
  const desktopHasMenu = canDeletePlan;

  const tabPath = (next: DetailTab): string => `/plans/${planId}/${next}`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="ta-detailhead">
        <div className="ta-detailhead__row">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="ta-detailhead__title">{plan.title}</div>
            <div className="ta-detailhead__meta" data-testid="detail-meta">
              {metaText}
            </div>
          </div>
          {isMobile ? (
            <>
              <SyncConflictEntry planId={planId} syncBound={plan.sync_bound === true} />
              {mobileHasMenu ? (
                <>
                  <IconButton
                    size="small"
                    aria-label="更多"
                    onClick={(event) => setMenuAnchor(event.currentTarget)}
                    data-testid="detail-more"
                  >
                    <Icon name="more" size={18} />
                  </IconButton>
                  {/*
                    窄屏「更多」菜单：版本切换、AI 改写、复制分享链接、删除计划
                    按权限动态出现；没有可用项时不渲染入口，避免空白菜单。
                  */}
                  <Menu
                    anchorEl={menuAnchor}
                    open={menuAnchor !== null}
                    onClose={() => setMenuAnchor(null)}
                    data-testid="detail-more-menu"
                    PaperProps={{ sx: { minWidth: 220, maxWidth: 'calc(100vw - 24px)' } }}
                  >
                    {showArchivesItem ? (
                      <MenuItem
                        onClick={() => {
                          setMenuAnchor(null);
                          setArchivesOpen(true);
                        }}
                        data-testid="menu-archives"
                        sx={{ fontSize: 13 }}
                      >
                        存档
                      </MenuItem>
                    ) : null}
                    {showAiItem ? (
                      <MenuItem
                        onClick={() => {
                          setMenuAnchor(null);
                          setAiOpen(true);
                        }}
                        data-testid="menu-ai-open"
                      >
                        和 AI 改
                      </MenuItem>
                    ) : null}
                    {showShareItem ? (
                      <MenuItem
                        onClick={() => void handleCopyShareLink()}
                        data-testid="menu-copy-share-link"
                      >
                        复制分享链接
                      </MenuItem>
                    ) : null}
                    {canDeletePlan && mobileLeadingItems ? <Divider /> : null}
                    {canDeletePlan ? (
                      <MenuItem
                        onClick={() => {
                          setMenuAnchor(null);
                          setDeleteConfirmOpen(true);
                        }}
                        data-testid="delete-plan"
                      >
                        删除计划
                      </MenuItem>
                    ) : null}
                  </Menu>
                </>
              ) : null}
            </>
          ) : (
            <>
              {showArchivesItem ? (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setArchivesOpen(true)}
                  data-testid="archives-open"
                >
                  存档
                </Button>
              ) : null}
              {aiEnabled && tab === 'itinerary' && version && permissions.can('itinerary:read') ? (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setAiOpen(true)}
                  data-testid="ai-drawer-open"
                >
                  和 AI 改
                </Button>
              ) : null}
              {/*
                「分享」菜单里**只有**「复制分享链接」一项。
                按钮对拥有 itinerary:export 的成员（owner/admin/participant）可见，
                可创建/复用一条自己的分享链接；服务端同样强制校验。
              */}
              {publicShareEnabled && permissions.can('itinerary:export') && version ? (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={(event) => setShareMenuAnchor(event.currentTarget)}
                  data-testid="export-button"
                >
                  分享
                </Button>
              ) : null}
              {publicShareEnabled ? (
                <Menu
                  anchorEl={shareMenuAnchor}
                  open={shareMenuAnchor !== null}
                  onClose={() => setShareMenuAnchor(null)}
                  data-testid="share-menu"
                >
                  <MenuItem
                    onClick={() => void handleCopyShareLink()}
                    data-testid="copy-share-link"
                  >
                    复制分享链接
                  </MenuItem>
                </Menu>
              ) : null}
              <SyncConflictEntry planId={planId} syncBound={plan.sync_bound === true} />
              {desktopHasMenu ? (
                <>
                  <IconButton
                    size="small"
                    aria-label="更多"
                    onClick={(event) => setMenuAnchor(event.currentTarget)}
                    data-testid="detail-more"
                  >
                    <Icon name="more" size={18} />
                  </IconButton>
                  <Menu
                    anchorEl={menuAnchor}
                    open={menuAnchor !== null}
                    onClose={() => setMenuAnchor(null)}
                    data-testid="detail-more-menu"
                  >
                    <MenuItem
                      onClick={() => {
                        setMenuAnchor(null);
                        setDeleteConfirmOpen(true);
                      }}
                      data-testid="delete-plan"
                    >
                      删除计划
                    </MenuItem>
                  </Menu>
                </>
              ) : null}
            </>
          )}
        </div>

        <Tabs
          value={tab}
          variant="scrollable"
          scrollButtons={false}
          onChange={(_event, next: DetailTab) => navigate(tabPath(next))}
          data-testid="detail-tabs"
        >
          {/* 「行程」视图既看当天怎么走，也能当场记一笔
              （节点上的「记一笔」写的是「记账」Tab 的同一份账单）。 */}
          <Tab label="行程" value="itinerary" />
          <Tab label="记账" value="expenses" />
          <Tab label="团队" value="team" />
          {canWriteItinerary ? (
            <Tab
              value="drafts"
              data-testid="detail-tab-drafts"
              label={
                <span className="ta-tab-label">
                  草稿
                  {pendingDraftCount > 0 ? (
                    <span className="ta-tab-count" data-testid="drafts-tab-count">
                      {pendingDraftCount}
                    </span>
                  ) : null}
                </span>
              }
            />
          ) : null}
        </Tabs>
      </div>

      <div className={tabSlideClass} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {tab === 'itinerary' ? (
          <ItineraryTab planId={planId} plan={plan} permissions={permissions} shell={shell} />
        ) : null}
        {tab === 'expenses' ? (
          <ExpenseTab planId={planId} plan={plan} permissions={permissions} />
        ) : null}
        {tab === 'team' ? <TeamTab planId={planId} permissions={permissions} syncBound={plan.sync_bound === true} /> : null}
        {tab === 'drafts' ? (
          canWriteItinerary ? (
            <DraftsTab
              planId={planId}
              onPendingCountChange={() => void reloadPendingDrafts()}
            />
          ) : (
            <div className="ta-page ta-page--pad" data-testid="drafts-no-permission">
              <div className="ta-notice ta-notice--info">只有拥有者或管理可以查看草稿。</div>
              <Button
                component={Link}
                to={`/plans/${planId}/itinerary`}
                variant="contained"
                style={{ marginTop: 12 }}
              >
                查看行程
              </Button>
            </div>
          )
        ) : null}
      </div>

      {aiEnabled && tab === 'itinerary' && version && permissions.can('itinerary:read') ? (
        <AiDrawer
          open={aiOpen}
          onClose={() => setAiOpen(false)}
          trip={version.data}
          baseTrip={version.trip}
          plan={plan}
          planId={planId}
          baseVersionId={version.id}
          baseVersionNo={version.version_no}
          permissions={permissions}
        />
      ) : null}

      <DeletePlanDialog
        open={deleteConfirmOpen}
        planTitle={plan.title}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={() => void handleDelete()}
      />

      <ArchivesPanel
        planId={planId}
        planTitle={plan.title}
        open={archivesOpen}
        onClose={() => setArchivesOpen(false)}
        permissions={permissions}
        onChanged={() => {
          void shell.reload();
          reloadPlan();
          void reloadPendingDrafts();
        }}
        showAuto={archivesShowAuto}
        onShowAutoChange={setArchivesShowAuto}
      />

      <FloatingNotices>
        <FloatingNotice
          open={itineraryNotice !== null}
          tone="success"
          autoHideMs={itineraryNotice?.undoAutoArchiveId ? 0 : 4000}
          onClose={() => setItineraryNotice(null)}
          closeTestId="itinerary-apply-notice-close"
          testId="itinerary-apply-notice"
          action={
            itineraryNotice?.undoAutoArchiveId ? (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => void handleUndoApply()}
                  disabled={undoingApply}
                  data-testid="itinerary-apply-undo"
                >
                  撤销
                </Button>
                <Button
                  size="small"
                  variant="text"
                  onClick={() => setArchivesOpen(true)}
                  data-testid="itinerary-apply-view-archives"
                >
                  查看存档
                </Button>
              </>
            ) : null
          }
        >
          {itineraryNotice?.text}
        </FloatingNotice>
      </FloatingNotices>

      {/* 复制/创建分享链接的结果用 Snackbar 回显，不再挤进页头按钮行。 */}
      <Snackbar
        open={shareNotice !== ''}
        autoHideDuration={3200}
        onClose={() => setShareNotice('')}
        message={<span data-testid="share-copy-notice">{shareNotice}</span>}
        sx={{ bottom: { xs: 76, sm: 24 } }}
      />
    </div>
  );
}

export default PlanDetailPage;
