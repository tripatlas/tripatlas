/**
 * 计划列表页。
 * ---------------------------------------------------------------
 * - 卡片网格（桌面 2–3 列 / 移动 1 列）：封面渐变 + 路线 + 关键数字 + 主操作；
 * - **实际支出与预算估算并列展示**（两者永不合并）；
 * - 空态有主行动（新建计划）；
 * - 删除为软删除：10 秒内可撤销提示条，之后仍可从回收站恢复。
 */

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import { BackMenu as Menu } from './components/BackOverlays.js';
import MenuItem from '@mui/material/MenuItem';
import Snackbar from '@mui/material/Snackbar';
import TextField from '@mui/material/TextField';
import { useAsyncData } from './hooks/useAsyncData.js';
import { useSyncPortRefresh } from './hooks/useRefreshOnFocus.js';
import { useAppFeature } from './appCapabilities.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanSummary } from './services.js';
import type { Member } from '@tripatlas/core/types';
import { DeletePlanDialog } from './components/DeletePlanDialog.js';
import { EmptyState } from './components/EmptyState.js';
import { RecycleBinDialog } from './components/RecycleBinDialog.js';
import { Icon } from './components/Icon.js';
import { hasCapability, MEMBER_ROLE_LABELS } from './lib/capabilities.js';
import { daysBetween } from './lib/date.js';
import { money, yuan } from './lib/format.js';
import {
  consumePendingReturnIntent,
} from './lib/navigation.js';
import {
  ensurePlanWorkspaceData,
  prefetchPlanWorkspaceData,
} from './lib/prefetchWorkspace.js';
import { PlanProfilePage } from './PlanProfilePage.js';

/** 封面渐变（按计划 id 稳定取色，同一个计划每次进来颜色不变）。 */
const COVERS: ReadonlyArray<readonly [string, string]> = [
  // 双端皆深：白字在两端的最小对比度 ≥ 5.0；全部来自共享 token
  ['var(--accent)', 'color-mix(in srgb, var(--accent) 72%, var(--ink))'],
  ['var(--air)', 'color-mix(in srgb, var(--air) 72%, var(--ink))'],
  ['var(--city)', 'color-mix(in srgb, var(--city) 72%, var(--ink))'],
  ['var(--within)', 'color-mix(in srgb, var(--within) 72%, var(--ink))'],
  ['var(--warn-ink)', 'color-mix(in srgb, var(--warn-ink) 72%, var(--ink))'],
  ['var(--sub)', 'color-mix(in srgb, var(--sub) 72%, var(--ink))'],
];

/** 取封面渐变。 */
function coverOf(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) % 100000;
  const [from, to] = COVERS[hash % COVERS.length] ?? COVERS[0]!;
  return `linear-gradient(135deg, ${from} 0%, ${to} 100%)`;
}

/** 撤销提示条的真实可见时限。 */
const UNDO_HIDE_MS = 10_000;
const LOADING_SKELETON_DELAY_MS = 180;

/** 计划列表页。 */
export function PlanListPage(): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [sort, setSort] = useState<'created_at' | 'start_date'>('created_at');
  const { data, loading, reload, error } = useAsyncData<OnlinePlanSummary[]>(
    () => services.plans.listPlans(sort),
    [sort, services],
  );
  useSyncPortRefresh(reload);
  const [showLoadingSkeleton, setShowLoadingSkeleton] = useState(false);
  const [undoId, setUndoId] = useState<string | null>(null);
  const [recycleOpen, setRecycleOpen] = useState(false);
  const [confirmPlan, setConfirmPlan] = useState<{ id: string; title: string } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [profilePlanId, setProfilePlanId] = useState<string | null>(null);
  const [profileSeed, setProfileSeed] = useState<{
    planId: string;
    plan: OnlinePlanDetail;
    members: Member[];
  } | null>(null);
  const profileRequestRef = useRef(0);
  const openingWorkspaceRef = useRef<{ to: string } | null>(null);
  useEffect(() => {
    return () => {
      openingWorkspaceRef.current = null;
      profileRequestRef.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!loading || data) {
      setShowLoadingSkeleton(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowLoadingSkeleton(true), LOADING_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [data, loading]);

  /**
   * 从列表进入工作区统一入口：先等当前计划的预取（已在视口/悬停/触摸时发起）落定再切 URL，
   * 避免点得快或移动端点按瞬间进入时先闪一帧「加载计划中…」整页骨架。
   * 修饰键/新标签页仍由链接原生行为处理；等待期间改点其他入口以最后一次为准。
   */
  const openWorkspace = (to: string, planId: string): void => {
    if (openingWorkspaceRef.current?.to === to) return;
    const request = { to };
    openingWorkspaceRef.current = request;
    void ensurePlanWorkspaceData(planId, services)
      .catch(() => undefined)
      .then(() => {
        if (openingWorkspaceRef.current !== request) return;
        openingWorkspaceRef.current = null;
        navigate(to);
      });
  };

  /** 打开「补充资料」弹窗（就地在列表之上，不离开我的计划）。 */
  const openProfile = (id: string): void => {
    const request = profileRequestRef.current + 1;
    profileRequestRef.current = request;
    // 等计划详情 + 成员权限都就绪后再开弹窗，首帧直接是完整表单（不再先闪骨架）。
    void Promise.all([
      services.plans.getPlan(id),
      services.members.listMembers(id),
    ])
      .then(([plan, members]) => {
        if (request !== profileRequestRef.current) return;
        setProfileSeed(plan ? { planId: id, plan, members } : null);
        setProfilePlanId(id);
      })
      .catch(() => {
        if (request !== profileRequestRef.current) return;
        setProfileSeed(null);
        setProfilePlanId(id);
      });
  };

  const closeProfile = (): void => {
    profileRequestRef.current += 1;
    setProfilePlanId(null);
    setProfileSeed(null);
  };

  /** 从详情页删除后回到列表（replace state 或一次性 intent）时，接续 10 秒撤销提示。 */
  const appliedUndoKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (appliedUndoKeyRef.current === location.key) return;
    const state = location.state as { undoPlanId?: string } | null;
    const pending = consumePendingReturnIntent(location);
    const undoPlanId = pending?.intent.undoPlanId ?? state?.undoPlanId;
    if (!undoPlanId) return;
    appliedUndoKeyRef.current = location.key;
    setUndoId(undoPlanId);
    if (state?.undoPlanId) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.key, location.pathname, location.state, navigate]);

  /** 软删除计划（10 秒内可撤销，之后可从回收站恢复）。 */
  const handleDelete = async (planId: string): Promise<void> => {
    try {
      await services.plans.deletePlan(planId);
      setUndoId(planId);
      const refresh = await reload();
      if (refresh.status === 'error') {
        setDeleteError(`计划已删除，但列表更新失败：${refresh.error.message}`);
      }
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : '删除计划失败');
    }
  };

  /** 撤销删除。 */
  const handleUndo = async (): Promise<void> => {
    if (!undoId) return;
    try {
      await services.plans.restorePlan(undoId);
      setUndoId(null);
      const refresh = await reload();
      if (refresh.status === 'error') {
        setDeleteError(`已撤销删除，但列表更新失败：${refresh.error.message}`);
      }
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : '撤销删除失败');
    }
  };

  const count = data?.length ?? 0;

  return (
    <div className="ta-page">
      <div className="ta-pagehead">
        <div>
          <h1 className="ta-pagehead__title">我的旅行计划</h1>
          <p className="ta-pagehead__sub">
            {loading && !data
              ? '正在读取…'
              : error && !data
                ? '暂时无法读取计划，请重试'
              : count > 0
                ? `${count} 个计划 · 行程、记账、成员都在这里`
                : '创建一个计划，开始规划旅程'}
          </p>
        </div>
        <div className="ta-pagehead__actions ta-planlist__actions">
          <TextField
            select
            label="排序"
            size="small"
            value={sort}
            onChange={(event) => setSort(event.target.value as 'created_at' | 'start_date')}
            sx={{
              flex: { xs: '1 1 0', sm: 'none' },
              width: { xs: 'auto', sm: 132 },
              minWidth: 0,
            }}
            SelectProps={{ inputProps: { 'data-testid': 'plan-sort' } }}
          >
            <MenuItem value="created_at">最新创建</MenuItem>
            <MenuItem value="start_date">出发日期</MenuItem>
          </TextField>
          <Button
            variant="outlined"
            onClick={() => setRecycleOpen(true)}
            data-testid="plan-recycle-bin"
            sx={{ flex: 'none', whiteSpace: 'nowrap' }}
          >
            回收站
          </Button>
          <Button
            variant="contained"
            startIcon={<Icon name="plus" size={18} />}
            onClick={() => navigate('/plans/new')}
            data-testid="create-plan-button"
            sx={{ flex: 'none', whiteSpace: 'nowrap' }}
          >
            新建计划
          </Button>
        </div>
      </div>

      {error && !data ? (
        <div
          className="ta-notice ta-notice--danger ta-notice--stack"
          data-testid="plan-list-error"
        >
          <div className="ta-notice__body">加载失败：{error.message}</div>
          <div className="ta-notice__actions">
            <Button size="small" variant="outlined" onClick={() => reload()} data-testid="plan-list-retry">
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {error && data ? (
        <div
          className="ta-notice ta-notice--danger ta-notice--stack"
          data-testid="plan-list-refresh-error"
        >
          <div className="ta-notice__body">更新失败，正在显示上次结果：{error.message}</div>
          <div className="ta-notice__actions">
            <Button size="small" variant="outlined" onClick={() => void reload()} data-testid="plan-list-refresh-retry">
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {loading && !data && showLoadingSkeleton ? (
        <div className="ta-plangrid" data-testid="plan-list-loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="ta-card" style={{ height: 190 }}>
              <div className="ta-skeleton" style={{ height: 70, marginBottom: 14 }} />
              <div className="ta-skeleton" style={{ height: 12, width: '70%', marginBottom: 8 }} />
              <div className="ta-skeleton" style={{ height: 12, width: '45%' }} />
            </div>
          ))}
        </div>
      ) : null}

      {data && data.length === 0 ? (
        <EmptyState
          title="还没有旅行计划"
          description="创建一个计划，填写出发地、目的地与日期，随后导入或生成行程。"
          actionLabel="新建计划"
          onAction={() => navigate('/plans/new')}
          icon={<Icon name="compass" size={40} />}
        />
      ) : null}

      <div className="ta-plangrid">
        {(data ?? []).map((plan) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            onPrefetch={() => {
              prefetchPlanWorkspaceData(plan.id, services);
            }}
            onEditProfile={() => openProfile(plan.id)}
            onDelete={() => setConfirmPlan({ id: plan.id, title: plan.title })}
            onOpenWorkspace={(to) => openWorkspace(to, plan.id)}
          />
        ))}
      </div>

      {profilePlanId ? (
        <PlanProfilePage
          key={profilePlanId}
          planId={profilePlanId}
          embedded
          initialPlan={profileSeed?.planId === profilePlanId ? profileSeed.plan : undefined}
          initialMembers={profileSeed?.planId === profilePlanId ? profileSeed.members : undefined}
          onClose={closeProfile}
          onSaved={() => {
            void reload();
          }}
        />
      ) : null}

      <DeletePlanDialog
        open={confirmPlan !== null}
        planTitle={confirmPlan?.title ?? ''}
        onClose={() => setConfirmPlan(null)}
        onConfirm={() => {
          const target = confirmPlan;
          setConfirmPlan(null);
          if (target) void handleDelete(target.id);
        }}
      />

      <RecycleBinDialog
        open={recycleOpen}
        onClose={() => setRecycleOpen(false)}
        onRestored={() => {
          void reload();
        }}
      />

      <Snackbar
        open={undoId !== null}
        autoHideDuration={UNDO_HIDE_MS}
        onClose={() => setUndoId(null)}
        message="计划已删除"
        action={
          <>
            <Button color="inherit" size="small" onClick={() => void handleUndo()}>
              撤销
            </Button>
            <Button color="inherit" size="small" onClick={() => setUndoId(null)}>
              关闭
            </Button>
          </>
        }
      />

      <Snackbar
        open={deleteError !== null}
        autoHideDuration={null}
        onClose={() => setDeleteError(null)}
        message={deleteError ?? ''}
        action={
          <Button color="inherit" size="small" onClick={() => setDeleteError(null)}>
            关闭
          </Button>
        }
      />
    </div>
  );
}

/**
 * 计划卡片。
 *
 * 【右上角「⋯」是菜单，不是删除按钮】
 * 早期版本点「⋯」直接软删除计划 —— 一个误触就删掉整趟行程。
 * 现在「⋯」只负责展开菜单（补充资料 / 删除），
 * 删除还要再过一道确认对话框；打开行程保留卡片底部主按钮作为唯一入口。
 */
function PlanCard({
  plan,
  onPrefetch,
  onEditProfile,
  onDelete,
  onOpenWorkspace,
}: {
  plan: OnlinePlanSummary;
  onPrefetch: () => void;
  onEditProfile: () => void;
  onDelete: () => void;
  onOpenWorkspace: (to: string) => void;
}): JSX.Element {
  const cardRef = useRef<HTMLElement | null>(null);
  const prefetchRef = useRef(onPrefetch);
  prefetchRef.current = onPrefetch;
  // 卡片进入视口即预取（不等悬停/触摸）：移动端首屏卡片在用户决定点哪张之前就开始加载。
  useEffect(() => {
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          prefetchRef.current();
          observer.disconnect();
        }
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const hasShare = useAppFeature('publicShare') || useAppFeature('collaboration');
  const days = plan.date_from && plan.date_to ? daysBetween(plan.date_from, plan.date_to) : null;
  const hasItinerary = plan.latest_version_no > 0;
  const hasExpense = plan.expense_total_cents > 0;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const itineraryTo = `/plans/${plan.id}/itinerary`;
  const expensesTo = `/plans/${plan.id}/expenses`;
  const teamTo = `/plans/${plan.id}/team`;
  const handleWorkspaceLink = (event: ReactMouseEvent<HTMLAnchorElement>, to: string): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpenWorkspace(to);
  };

  return (
    <article
      ref={cardRef}
      className={anchor !== null ? 'ta-plancard ta-plancard--menu-open' : 'ta-plancard'}
      data-testid={`plan-card-${plan.id}`}
      onPointerEnter={onPrefetch}
      onTouchStart={onPrefetch}
      onFocus={onPrefetch}
    >
      <div className="ta-plancard__cover" style={{ background: coverOf(plan.id) }}>
        <div>
          <div className="ta-plancard__title">{plan.title}</div>
          <div className="ta-plancard__route">
            {plan.origin || '出发地待定'} → {plan.destinations.join(' · ') || '目的地待定'}
          </div>
        </div>
        <div className="ta-plancard__chips">
          <span className="ta-plancard__chip">
            <Icon name="route" size={12} />
            {hasItinerary ? `行程 v${plan.latest_version_no}` : '暂无行程'}
          </span>
          {days ? (
            <span className="ta-plancard__chip">
              {days} 天 {Math.max(0, days - 1)} 晚
            </span>
          ) : null}
          <span className="ta-plancard__chip">{plan.travelers} 人</span>
        </div>
      </div>

      <div className="ta-plancard__body">
        <div className="ta-plancard__meta">
          <span>
            {hasCapability(plan.my_role, 'expense:team_summary') ? '团队支出' : '我付款或参与的账单总额'}{' '}
            <b>{money(plan.expense_total_cents)}</b>
            {hasExpense ? '' : '（暂无账单）'}
          </span>
          <span>
            预算估算 <b>{yuan(plan.budget_estimate_yuan)}</b>
          </span>
        </div>

        <div className="ta-plancard__meta">
          <Chip size="small" label={MEMBER_ROLE_LABELS[plan.my_role]} variant="outlined" />
          <span className="ta-muted ta-small">
            {plan.date_from && plan.date_to ? `${plan.date_from} → ${plan.date_to}` : '出发日期待定'}
          </span>
        </div>

        <div className="ta-plancard__foot">
          <Button
            size="small"
            variant="contained"
            component={Link}
            to={itineraryTo}
            onClick={(event) => handleWorkspaceLink(event, itineraryTo)}
            data-testid="open-itinerary"
          >
            打开行程
          </Button>
          <Button
            size="small"
            variant="outlined"
            component={Link}
            to={expensesTo}
            onClick={(event) => handleWorkspaceLink(event, expensesTo)}
          >
            记账
          </Button>
          <Button
            size="small"
            variant="outlined"
            component={Link}
            to={teamTo}
            onClick={(event) => handleWorkspaceLink(event, teamTo)}
          >
            {hasShare ? '分享' : '团队'}
          </Button>
          <span className="ta-grow" />
          <IconButton
            size="small"
            onClick={(event) => setAnchor(event.currentTarget)}
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={anchor !== null}
            data-testid="plan-more"
          >
            <Icon name="more" size={18} />
          </IconButton>
          <Menu anchorEl={anchor} open={anchor !== null} onClose={() => setAnchor(null)}>
            <MenuItem
              onClick={() => {
                setAnchor(null);
                onEditProfile();
              }}
              data-testid="plan-edit-profile"
            >
              补充资料
            </MenuItem>
            <MenuItem
              onClick={() => {
                setAnchor(null);
                onDelete();
              }}
              sx={{ color: 'var(--warn-ink)' }}
              data-testid="plan-delete"
            >
              删除计划…
            </MenuItem>
          </Menu>
        </div>
      </div>
    </article>
  );
}

export default PlanListPage;
