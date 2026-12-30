/**
 * 计划列表页。
 * ---------------------------------------------------------------
 * - 卡片网格（桌面 2–3 列 / 移动 1 列）：封面渐变 + 路线 + 关键数字 + 主操作；
 * - **实际支出与预算估算并列展示**（两者永不合并）；
 * - 空态有主行动（新建计划）；
 * - 删除为软删除：可在悬浮提示中撤销，也可从回收站恢复。
 */

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';
import { BackMenu as Menu } from './components/BackOverlays.js';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { useAsyncData } from './hooks/useAsyncData.js';
import { useSyncPortRefresh } from './hooks/useRefreshOnFocus.js';
import { useAppFeature } from './appCapabilities.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanSummary } from './services.js';
import type { Member } from '@tripatlas/core/types';
import { DeletePlanDialog } from './components/DeletePlanDialog.js';
import { EmptyState } from './components/EmptyState.js';
import { FloatingNotice, FloatingNotices } from './components/FloatingNotice.js';
import { RecycleBinDialog } from './components/RecycleBinDialog.js';
import { Icon } from './components/Icon.js';
import { hasCapability, MEMBER_ROLE_LABELS } from './lib/capabilities.js';
import { planEntry, useCalendarDate } from './lib/planEntry.js';
import { usePlanUiState } from './lib/planUiStore.js';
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

const LOADING_SKELETON_DELAY_MS = 180;

/** 计划列表页。 */
export function PlanListPage(): JSX.Element {
  const services = useOnlineServices();
  const today = useCalendarDate();
  const aiEnabled = useAppFeature('externalAi');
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
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (confirmPlan || profilePlanId) return;
    const trigger = dialogTriggerRef.current;
    dialogTriggerRef.current = null;
    if (!trigger) return;
    // BackDialog 随关闭卸载；等本轮键盘事件与模态焦点清理结束，绘制前仅补回丢失的焦点。
    const frame = requestAnimationFrame(() => {
      const doc = trigger.ownerDocument;
      if (trigger.isConnected && doc.activeElement === doc.body && !trigger.closest('[aria-hidden="true"], [inert]')) {
        trigger.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [confirmPlan, profilePlanId]);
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
  const openProfile = (id: string, trigger: HTMLElement | null): void => {
    const request = profileRequestRef.current + 1;
    profileRequestRef.current = request;
    const showProfile = (plan: OnlinePlanDetail | undefined, members: Member[]): void => {
      if (request !== profileRequestRef.current) return;
      const active = document.activeElement;
      // 预取期间用户可能已移到其他控件，优先保留该位置。
      dialogTriggerRef.current =
        active instanceof HTMLElement && active !== document.body && !active.closest('[role="menu"]')
          ? active
          : trigger;
      setProfileSeed(plan ? { planId: id, plan, members } : null);
      setProfilePlanId(id);
    };
    // 等计划详情 + 成员权限都就绪后再开弹窗，首帧直接是完整表单（不再先闪骨架）。
    void Promise.all([
      services.plans.getPlan(id),
      services.members.listMembers(id),
    ])
      .then(([plan, members]) => showProfile(plan, members))
      .catch(() => showProfile(undefined, []));
  };

  const closeProfile = (): void => {
    profileRequestRef.current += 1;
    setProfilePlanId(null);
    setProfileSeed(null);
  };

  /** 从详情页删除后回到列表（replace state 或一次性 intent）时，接续撤销提示。 */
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

  /** 软删除计划（可撤销或从回收站恢复）。 */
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
      setUndoId((current) => current === undoId ? null : current);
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
          {loading && !data ? (
            <p className="ta-pagehead__sub">正在读取…</p>
          ) : count > 0 ? (
            <p className="ta-pagehead__sub">{count} 个计划 · 行程、记账、成员都在这里</p>
          ) : null}
        </div>
        <div className="ta-pagehead__actions ta-planlist__actions">
          {count >= 2 && (
            <TextField
              select
              label="排序"
              size="small"
              value={sort}
              onChange={(event) => setSort(event.target.value as 'created_at' | 'start_date')}
              sx={{ flex: { xs: '1 1 108px', sm: 'none' }, width: { xs: 'auto', sm: 132 } }}
              SelectProps={{ inputProps: { 'data-testid': 'plan-sort' } }}
            >
              <MenuItem value="created_at">最新创建</MenuItem>
              <MenuItem value="start_date">出发日期</MenuItem>
            </TextField>
          )}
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
          description={aiEnabled
            ? '点击「新建计划」，先起个名字，接下来可粘贴行程，也可让 AI 帮你起草。'
            : '点击「新建计划」，先起个名字，接下来可粘贴行程。'}
          icon={<Icon name="compass" size={40} />}
        />
      ) : null}

      <div className="ta-plangrid">
        {(data ?? []).map((plan) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            today={today}
            onPrefetch={() => {
              prefetchPlanWorkspaceData(plan.id, services);
            }}
            onEditProfile={(trigger) => openProfile(plan.id, trigger)}
            onDelete={(trigger) => {
              profileRequestRef.current += 1;
              dialogTriggerRef.current = trigger;
              setConfirmPlan({ id: plan.id, title: plan.title });
            }}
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

      {confirmPlan ? (
        <DeletePlanDialog
          open
          planTitle={confirmPlan.title}
          onClose={() => setConfirmPlan(null)}
          onConfirm={() => {
            dialogTriggerRef.current = null;
            setConfirmPlan(null);
            void handleDelete(confirmPlan.id);
          }}
        />
      ) : null}

      <RecycleBinDialog
        open={recycleOpen}
        onClose={() => setRecycleOpen(false)}
        onRestored={() => {
          void reload();
        }}
      />

      <FloatingNotices>
        <FloatingNotice
          open={undoId !== null}
          tone="success"
          autoHideMs={0}
          onClose={() => setUndoId(null)}
          closeLabel="关闭撤销提示"
          action={
            <Button color="inherit" size="small" onClick={() => void handleUndo()}>
              撤销
            </Button>
          }
        >
          计划已删除
        </FloatingNotice>
        <FloatingNotice
          open={deleteError !== null}
          tone="danger"
          autoHideMs={0}
          onClose={() => setDeleteError(null)}
          closeLabel="关闭删除或恢复错误提示"
        >
          {deleteError}
        </FloatingNotice>
      </FloatingNotices>
    </div>
  );
}

/** 卡片底部主按钮是唯一的行程入口，更多菜单只提供补充资料与删除确认。 */
function PlanCard({
  plan,
  today,
  onPrefetch,
  onEditProfile,
  onDelete,
  onOpenWorkspace,
}: {
  plan: OnlinePlanSummary;
  today: string | null;
  onPrefetch: () => void;
  onEditProfile: (trigger: HTMLElement | null) => void;
  onDelete: (trigger: HTMLElement | null) => void;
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
  const publicShare = useAppFeature('publicShare');
  const collaboration = useAppFeature('collaboration');
  const hasShare = publicShare || collaboration;
  const saved = usePlanUiState(plan.id);
  const { dateLabel, action, todayDay } = planEntry(plan, today, saved);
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
        <div className="ta-plancard__title">{plan.title}</div>
        <div className="ta-plancard__date">{dateLabel}</div>
        {todayDay === null || (plan.origin && plan.destinations.length > 0) ? (
          <div className="ta-plancard__route">
            {plan.origin || '出发地待定'} → {plan.destinations.join(' · ') || '目的地待定'}
          </div>
        ) : null}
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
          <span>{plan.travelers} 人</span>
          <span>{hasItinerary ? `行程 v${plan.latest_version_no}` : '暂无行程'}</span>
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
            {action}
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
                onEditProfile(anchor);
              }}
              data-testid="plan-edit-profile"
            >
              补充资料
            </MenuItem>
            <MenuItem
              onClick={() => {
                setAnchor(null);
                onDelete(anchor);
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
