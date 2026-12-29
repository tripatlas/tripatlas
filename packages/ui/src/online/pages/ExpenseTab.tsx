/**
 * 计划详情页 · 记账 Tab。
 * ---------------------------------------------------------------
 * 【口径来源】所有金额与汇总**全部**来自 `@tripatlas/core`：
 * - 份额：`splitEqual` / `splitByAmount` / `splitByRatio` / `splitExcludeAll`；
 * - 结算：`settleExpenses`（按逐笔共同支出生成转账建议）；
 * - 双人均：`personalStats`（团队人均 vs 分摊口径人均，**两个值都要能算出来**）；
 * - 预算估算：`summarizeBudget`（与实际支出**永不合并**，只并列展示）。
 *
 * 【角色可见性】participant 只能看个人账单与自己的净额（没有「团队总额」与「全局结算」能力）。
 */

import { useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import { BackDialog as Dialog, BackDrawer as Drawer } from '../components/BackOverlays.js';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Snackbar from '@mui/material/Snackbar';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import { summarizeBudget } from '@tripatlas/core/budget';
import { avgOf, yuanToCents } from '@tripatlas/core/money';
import { SPLIT_MODE_LABELS } from '@tripatlas/core/constants';
import { ExpenseForm } from '../components/ExpenseForm.js';
import { ReceiptDialog } from '../components/ReceiptDialog.js';
import { SettlementPanel } from '../components/SettlementPanel.js';
import { EmptyState } from '../components/EmptyState.js';
import Icon from '../components/Icon.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useActiveRefresh } from '../hooks/useActiveRefresh.js';
import { useRefreshOnFocus, useSyncPortRefresh } from '../hooks/useRefreshOnFocus.js';
import { useTabSlide } from '../hooks/useTabSlide.js';
import { buildReturnState } from '../lib/navigation.js';
import {
  OUT_OF_TRIP_PHASE_KEY,
  computePersonalStats,
  projectExpensePhaseView,
  safeTravelers,
} from '../lib/expenseShares.js';
import { useOnlineServices } from '../services.js';
import { money } from '../lib/format.js';
import { todayIso } from '../lib/date.js';
import type { Permissions } from '../hooks/usePermissions.js';
import type { Plan } from '../types/domain.js';
import type { Expense, Member } from '@tripatlas/core/types';

/** 记账 Tab 属性。 */
export interface ExpenseTabProps {
  /** 计划 id。 */
  planId: string;
  /** 计划。 */
  plan: Plan;
  /** 权限。 */
  permissions: Permissions;
  /** 当前分区是否可见（保活面板隐藏时为 false）；从隐藏切回可见时重新校验账务数据。 */
  active?: boolean;
}

/** 记账 Tab。 */
export function ExpenseTab({ planId, plan, permissions, active = true }: ExpenseTabProps): JSX.Element {
  const services = useOnlineServices();
  const location = useLocation();
  // 团队优先：有团队视图权限时默认就落在「团队账单」
  const [view, setView] = useState<'personal' | 'team'>('team');
  const [phaseFilter, setPhaseFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [onlyMyPayments, setOnlyMyPayments] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Expense | null>(null);
  /** 账单保存进行中；同步 ref 保证双击/连续回车在重渲染前就短路。 */
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const closeExpenseForm = (): void => {
    setEditing(null);
    setFormOpen(false);
  };
  const [receiptExpense, setReceiptExpense] = useState<Expense | null>(null);
  const [undoExpenseId, setUndoExpenseId] = useState<string | null>(null);
  /** 写操作失败提示（Snackbar）。 */
  const [actionError, setActionError] = useState<string | null>(null);
  /** 手机端「记一笔」用全屏弹窗，底部保存/取消固定可见。 */
  const isMobile = useMediaQuery('(max-width:768px)');

  const { data: expenses, reload, error: expensesError, loading: expensesLoading } = useAsyncData<Expense[]>(
    () => services.expenses.listExpensesAll(planId),
    [planId, services],
  );
  /** 账单并发冲突数：冲突账单已被服务端/本地读模型排除，不计入列表、统计与结算，这里只做提示。 */
  const conflictsEnabled = plan.sync_bound === true;
  const expenseConflicts = useAsyncData(
    async () => {
      if (!conflictsEnabled) return [];
      if (typeof services.plans.listSyncConflicts === 'function') {
        return services.plans.listSyncConflicts(planId);
      }
      throw new Error('无法读取账单冲突信息');
    },
    [planId, services, conflictsEnabled],
  );
  const conflictedExpenseCount = useMemo(() => {
    // revision 与 lifecycle 冲突都会让账单从读模型隔离；按账单 id 去重计数。
    const ids = new Set<string>();
    for (const conflict of expenseConflicts.data ?? []) {
      const match = /^expense\/([^/]+)\/(?:revision|lifecycle)$/.exec(conflict.register);
      if (match?.[1]) ids.add(match[1]);
    }
    return ids.size;
  }, [expenseConflicts.data]);
  const settlementSnapshot = useAsyncData(
    () => services.expenses.getSettlementSnapshot(planId),
    [planId, services, permissions.role, permissions.myMemberId],
  );
  const refreshExpensesAndConflicts = async (): Promise<void> => {
    await Promise.all([reload(), settlementSnapshot.reload(), expenseConflicts.reload()]);
  };
  useRefreshOnFocus(refreshExpensesAndConflicts, conflictsEnabled);
  useSyncPortRefresh(refreshExpensesAndConflicts, conflictsEnabled);
  // 保活面板从其它分区切回时重新校验（在行程里「记一笔」后切到记账页也能看到最新数据）。
  useActiveRefresh(active, refreshExpensesAndConflicts);
  const { data: members, reload: reloadMembers, error: membersError, loading: membersLoading } = useAsyncData<Member[]>(
    () => services.members.listMembers(planId),
    [planId, services],
  );
  const { data: version, reload: reloadVersion, error: versionError, loading: versionLoading } = useAsyncData(
    () => services.itinerary.getActiveItinerary(planId),
    [planId, services],
  );

  /** 行程日期（升序）与新建账单默认日期：今天在行程内取今天，否则取 D1。 */
  const dayDates = useMemo(
    () =>
      [...(version?.data.days ?? [])]
        .sort((a, b) => a.day_no - b.day_no)
        .map((day) => day.date)
        .filter((date): date is string => typeof date === 'string' && date !== ''),
    [version],
  );
  const defaultOccurredOn = useMemo(() => {
    if (dayDates.length === 0) return undefined;
    const today = todayIso();
    return dayDates.includes(today) ? today : dayDates[0];
  }, [dayDates]);

  /** 账单、快照和冲突一起重试，避免用过期的余额解释新账单。 */
  const loadError = expensesError ?? membersError ?? settlementSnapshot.error ?? expenseConflicts.error;
  const retrySettlementData = (): void => {
    void refreshExpensesAndConflicts();
    if (membersError) void reloadMembers();
  };

  const rows = expenses ?? [];
  const teamMembers = members ?? [];
  const phases = version?.phases ?? [];

  const hasOthersDetail = permissions.can('expense:others_detail');
  const canSeeTeam = hasOthersDetail && permissions.can('expense:team_summary') && permissions.can('settlement:view');
  const effectiveView = canSeeTeam ? view : 'personal';
  const personal = effectiveView === 'personal';
  const listSlideClass = useTabSlide(effectiveView, ['team', 'personal']);
  const myId = permissions.myMemberId;
  // 参与人可以承担零份额；个人支出则只与付款人相关。
  const scopedRows = useMemo(() => {
    if (!personal) return rows;
    if (!myId) return [];
    return rows.filter((expense) => expense.payer_id === myId || (
      expense.split_mode !== 'exclude_all' &&
      (expense.participants.includes(myId) || (expense.shares[myId] ?? 0) > 0)
    ));
  }, [rows, personal, myId]);

  /** 双人均口径统计。 */
  const stats = useMemo(() => computePersonalStats(rows, teamMembers), [rows, teamMembers]);
  /** 结算金额只由服务端或本地领域用例返回的角色裁剪快照提供。 */
  const snapshotSettlement = settlementSnapshot.data;
  const settlement = useMemo(() => {
    if (!snapshotSettlement) return { due: {}, paid: {}, net: {}, transfers: [], balanced: false };
    const due: Record<string, number> = {};
    const paid: Record<string, number> = {};
    const net: Record<string, number> = {};
    for (const balance of snapshotSettlement.balances) {
      due[balance.member_id] = balance.due;
      paid[balance.member_id] = balance.paid;
      net[balance.member_id] = balance.net;
    }
    return { due, paid, net, transfers: snapshotSettlement.transfers, balanced: snapshotSettlement.balanced };
  }, [snapshotSettlement]);
  const settlementStatus =
    loadError
      ? 'unavailable'
      : expenses === null || members === null || settlementSnapshot.data === null || expenseConflicts.data === null ||
          expensesLoading || membersLoading || settlementSnapshot.loading || expenseConflicts.loading
        ? 'loading'
        : conflictedExpenseCount > 0
          ? 'conflicted'
          : snapshotSettlement && !snapshotSettlement.complete
            ? 'incomplete'
            : 'ready';
  const confirmed = settlementStatus === 'ready' && settlement.balanced;
  const hasSharedExpenses = useMemo(
    () => scopedRows.some((expense) => expense.split_mode !== 'exclude_all'),
    [scopedRows],
  );
  /** 我自己的净额（参与角色唯一可见的结算口径）。 */
  const myNet = useMemo(() => {
    const id = permissions.myMemberId;
    if (!id || !confirmed) return null;
    const net = settlement.net[id];
    if (!hasSharedExpenses && net === 0 && !settlement.due[id] && !settlement.paid[id]) return null;
    return net ?? null;
  }, [settlement, permissions.myMemberId, confirmed, hasSharedExpenses]);
  /** 预算估算（与实际支出永不合并）。 */
  const budget = useMemo(
    () => summarizeBudget(version?.data.budget_items ?? [], safeTravelers(plan.travelers)),
    [version, plan.travelers],
  );

  /** 账单的有效阶段键（自动推导的行程外账单一律归入 `OUT_OF_TRIP_PHASE_KEY`）：汇总与筛选共用。 */
  const expensePhaseKeys = useMemo(() => {
    const days = version?.data.days ?? [];
    const keys = new Map<string, string>();
    for (const expense of rows) {
      const projection = projectExpensePhaseView(expense, phases, days);
      keys.set(expense.id, projection.phase_id ?? OUT_OF_TRIP_PHASE_KEY);
    }
    return keys;
  }, [rows, phases, version]);

  /** 按阶段汇总（估算 vs 实际）。 */
  const phaseSummary = useMemo(() => {
    const buckets = new Map<
      string,
      { name: string; actual: number; estimated: number }
    >();
    for (const phase of phases) {
      buckets.set(phase.id, {
        name: phase.name,
        actual: 0,
        estimated: avgOf(phase.budget_total_low ?? 0, phase.budget_total_high ?? 0),
      });
    }
    let outside = 0;
    for (const expense of rows) {
      const key = expensePhaseKeys.get(expense.id) ?? OUT_OF_TRIP_PHASE_KEY;
      if (!buckets.has(key)) {
        buckets.set(key, { name: '行程外', actual: 0, estimated: 0 });
      }
      const bucket = buckets.get(key);
      if (bucket) bucket.actual += expense.amount_cny ?? expense.amount;
    }
    for (const [key, bucket] of buckets) {
      if (key === OUT_OF_TRIP_PHASE_KEY) outside = bucket.actual;
    }
    return { buckets: [...buckets.entries()].map(([id, bucket]) => ({ id, ...bucket })), outside };
  }, [expensePhaseKeys, rows, phases]);

  const categories = [...new Set(scopedRows.map((expense) => expense.category))];
  const hasOutside = !versionLoading && !versionError &&
    scopedRows.some((expense) => expensePhaseKeys.get(expense.id) === OUT_OF_TRIP_PHASE_KEY);
  const selectedPhase = (phaseFilter === OUT_OF_TRIP_PHASE_KEY ? hasOutside : phases.some(({ id }) => id === phaseFilter))
    ? phaseFilter : '';
  const selectedCategory = categories.find((category) => category === categoryFilter) ?? '';
  // 表格与卡片共用同一份摘要；无权查看的整笔记录不传给明细和操作区。
  const visibleExpenses = scopedRows.filter((expense) =>
    (!personal || !onlyMyPayments || expense.payer_id === myId) &&
    (!selectedPhase || expensePhaseKeys.get(expense.id) === selectedPhase) &&
    (!selectedCategory || expense.category === selectedCategory),
  ).map((expense) => ({
    id: expense.id,
    date: expense.occurred_on,
    category: expense.category,
    share: expense.split_mode === 'exclude_all' ? null : money(expense.shares[myId ?? ''] ?? 0),
    detail: hasOthersDetail || expense.payer_id === myId ? expense : null,
  }));
  const clearFilters = (): void => {
    setPhaseFilter('');
    setCategoryFilter('');
    setOnlyMyPayments(false);
  };

  /** 打开「记一笔」（新增）。 */
  const handleOpenCreate = (): void => {
    setEditing(null);
    setFormOpen(true);
  };

  /** 打开「编辑账单」。 */
  const handleOpenEdit = (expense: Expense): void => {
    setEditing(expense);
    setFormOpen(true);
  };

  /** 保存账单（新增或编辑）。 */
  const handleCreate = async (expense: Expense): Promise<void> => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing) {
        await services.expenses.updateExpense(planId, editing.id, expense);
      } else {
        await services.expenses.createExpense(planId, expense);
      }
      setEditing(null);
      setFormOpen(false);
      await refreshExpensesAndConflicts();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '保存账单失败');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** 删除账单（软删除，可在提示条消失前撤销）。 */
  const handleDelete = async (expenseId: string): Promise<void> => {
    try {
      await services.expenses.deleteExpense(planId, expenseId);
      setUndoExpenseId(expenseId);
      await refreshExpensesAndConflicts();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '删除账单失败');
    }
  };

  /** 撤销删除。 */
  const handleUndoDelete = async (): Promise<void> => {
    if (!undoExpenseId) return;
    try {
      await services.expenses.restoreExpense(planId, undoExpenseId);
      setUndoExpenseId(null);
      await refreshExpensesAndConflicts();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '撤销删除失败');
    }
  };

  const memberName = (id: string): string =>
    teamMembers.find((member) => member.id === id)?.display_name ?? '未知成员';

  /** 一笔账单可执行的操作（桌面表格与手机卡片共用）。 */
  const renderExpenseActions = (expense: Expense): JSX.Element => (
    <>
      <Button
        size="small"
        onClick={() => setReceiptExpense(expense)}
        data-testid={`receipt-expense-${expense.id}`}
      >
        票据{expense.receipts && expense.receipts.length > 0 ? `(${expense.receipts.length})` : ''}
      </Button>
      {permissions.canEditExpense(expense) ? (
        <Button
          size="small"
          onClick={() => handleOpenEdit(expense)}
          data-testid={`edit-expense-${expense.id}`}
        >
          编辑
        </Button>
      ) : null}
      {permissions.canDeleteExpense(expense) ? (
        <Button
          size="small"
          color="error"
          onClick={() => void handleDelete(expense.id)}
          data-testid={`delete-expense-${expense.id}`}
        >
          删除
        </Button>
      ) : null}
    </>
  );

  return (
    <div className="ta-grid2 ta-expense-page">
      <div className="ta-expense-page__main">
        {settlementStatus === 'conflicted' ? (
          <div
            className="ta-notice ta-notice--warning ta-notice--stack"
            data-testid="expense-sync-conflict-notice"
            style={{ marginBottom: 12 }}
          >
            <div className="ta-notice__body">
              有 {conflictedExpenseCount} 笔账单因多端并发修改处于冲突状态，已暂不计入账单列表、统计与结算。
              以下为暂计金额，请先到冲突页选择要保留的内容。
            </div>
            <div className="ta-notice__actions">
              <Button
                size="small"
                variant="outlined"
                component={Link}
                to={`/plans/${encodeURIComponent(planId)}/conflicts`}
                state={buildReturnState(location)}
                data-testid="expense-sync-conflict-link"
              >
                去解决冲突
              </Button>
            </div>
          </div>
        ) : null}
        {settlementStatus === 'incomplete' ? (
          <div
            className="ta-notice ta-notice--warning ta-notice--stack"
            data-testid="expense-settlement-incomplete"
            style={{ marginBottom: 12 }}
          >
            <div className="ta-notice__body">
              结算尚未包含全部账单，以下为暂计金额，暂不提供最终结清结论或转账建议。请稍后刷新或核对账单。
            </div>
          </div>
        ) : null}
        {loadError ? (
          <div
            className="ta-notice ta-notice--danger ta-notice--stack"
            data-testid="expense-load-error"
            style={{ marginBottom: 12 }}
          >
            <div className="ta-notice__body">加载失败：{loadError.message}</div>
            <div className="ta-notice__actions">
              <Button size="small" variant="outlined" onClick={retrySettlementData} data-testid="expense-load-retry">
                重试
              </Button>
            </div>
          </div>
        ) : null}
        {versionError ? (
          <div className="ta-notice ta-notice--warning ta-notice--stack" style={{ marginBottom: 12 }}>
            <div className="ta-notice__body">行程分类加载失败：{versionError.message}</div>
            <div className="ta-notice__actions">
              <Button size="small" variant="outlined" onClick={() => void reloadVersion()}>重试行程分类</Button>
            </div>
          </div>
        ) : null}
        {/* 团队优先：先看结算（每人净额 / 转账建议），再看逐笔账单 */}
        <Paper variant="outlined" sx={{ p: 2, mb: 2 }} className="ta-expense-page__settle">
          <div style={{ fontWeight: 700, marginBottom: 8, fontSize: 13 }}>结算清单</div>
          <SettlementPanel
            settlement={settlement}
            members={teamMembers}
            selfOnly={personal}
            currentMemberId={permissions.myMemberId}
            status={settlementStatus}
            hasSharedExpenses={hasSharedExpenses}
          />
          {personal ? (
            <div className="ta-small ta-muted" style={{ marginTop: 8 }}>
              结算只计共同支出，不受列表筛选影响。我承担的是分摊份额，扣除我已付的金额后，才是应付或应收的差额。
            </div>
          ) : null}
        </Paper>

        <div className="ta-expense-page__tabsrow" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Tabs value={effectiveView} onChange={(_e, next) => { clearFilters(); setView(next); }} sx={{ minHeight: 34 }}>
            {/* 顺序：团队在前、个人在后 —— 默认落点也是团队（见 `useState('team')`），
                标签顺序跟默认值反着来会让人以为点错了 */}
            <Tab label="团队账单" value="team" disabled={!canSeeTeam} />
            <Tab label="个人账单" value="personal" />
          </Tabs>
          <div style={{ flex: 1 }} />
          {permissions.can('expense:create') ? (
            <Button
              variant="contained"
              size="small"
              onClick={handleOpenCreate}
              data-testid="add-expense"
            >
              ＋ 记一笔
            </Button>
          ) : null}
        </div>

        <div className="ta-filterbar ta-expense-page__filters" style={{ margin: '10px 0' }}>
          <TextField
            select
            size="small"
            label="阶段"
            disabled={versionLoading || !!versionError}
            value={selectedPhase}
            onChange={(event) => setPhaseFilter(event.target.value)}
            inputProps={{ 'data-testid': 'expense-phase-filter' }}
            sx={{ width: { xs: '100%', sm: 170 } }}
          >
            <MenuItem value="">全部</MenuItem>
            {phases.map((phase) => (
              <MenuItem key={phase.id} value={phase.id}>
                {phase.name}
              </MenuItem>
            ))}
            {hasOutside ? <MenuItem value={OUT_OF_TRIP_PHASE_KEY}>行程外</MenuItem> : null}
          </TextField>
          <TextField
            select
            size="small"
            label="类型"
            value={selectedCategory}
            inputProps={{ 'data-testid': 'expense-category-filter' }}
            onChange={(event) => setCategoryFilter(event.target.value)}
            sx={{ width: { xs: '100%', sm: 140 } }}
          >
            <MenuItem value="">全部</MenuItem>
            {categories.map((category) => (
              <MenuItem key={category} value={category}>
                {category}
              </MenuItem>
            ))}
          </TextField>
          {personal ? (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <FormControlLabel
                sx={{ m: 0, '& .MuiFormControlLabel-label': { fontSize: 13 } }}
                control={<Checkbox size="small" checked={onlyMyPayments} onChange={(_event, checked) => setOnlyMyPayments(checked)} />}
                label="仅我付款"
              />
              <span className="ta-small ta-muted">默认显示我付款或我参与的账单</span>
            </div>
          ) : null}
        </div>

        <div className={`ta-expense-page__list ${listSlideClass}`}>
        {visibleExpenses.length === 0 ? confirmed && !versionError && !versionLoading ? scopedRows.length > 0 ? (
          <EmptyState compact title="当前筛选没有结果" actionLabel="清除筛选" onAction={clearFilters} />
        ) : (
          <EmptyState
            compact
            title={personal && rows.length > 0 ? '还没有与我相关的账单' : '还没有账单'}
            description="共同支出可按人数、金额或比例分摊，个人支出不参与结算。"
          />
        ) : null : isMobile ? (
          <Paper variant="outlined" sx={{ p: 1.5 }} data-testid="expense-cards">
            <div className="ta-expense-cards">
              {visibleExpenses.map(({ id, category, date, share, detail }) => (
                <div key={id} className="ta-expense-card" data-testid={`expense-card-${id}`}>
                  <div className="ta-expense-card__top">
                    <span className="ta-expense-card__cat">{category}</span>
                    <span className="ta-expense-card__amount">
                      {personal || !detail ? (share === null ? '不参与结算' : `我承担 ${share}`) : money(detail.amount_cny ?? detail.amount)}
                    </span>
                  </div>
                  <div className="ta-expense-card__meta">
                    {date}
                    {detail ? (
                      <> · {memberName(detail.payer_id)} · {detail.participants.length} 人 ·{' '}
                        {SPLIT_MODE_LABELS[detail.split_mode] ?? detail.split_mode}
                        {personal ? ` · 整笔 ${money(detail.amount_cny ?? detail.amount)}` : null}
                      </>
                    ) : null}
                  </div>
                  {detail ? <div className="ta-expense-card__actions">{renderExpenseActions(detail)}</div> : null}
                </div>
              ))}
            </div>
          </Paper>
        ) : (
          <Paper variant="outlined" sx={{ p: 2 }}>
            <div className="ta-tablewrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead>
                <tr style={{ background: 'var(--bg)' }}>
                  <th style={{ textAlign: 'left', padding: 6 }}>日期</th>
                  <th style={{ textAlign: 'left', padding: 6 }}>类别</th>
                  <th style={{ textAlign: 'left', padding: 6 }}>付款人</th>
                  <th style={{ textAlign: 'right', padding: 6 }}>{personal ? '我承担' : '金额'}</th>
                  <th style={{ textAlign: 'left', padding: 6 }}>分摊</th>
                  <th style={{ textAlign: 'right', padding: 6 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleExpenses.map(({ id, category, date, share, detail }) => (
                  <tr key={id} data-testid={`expense-row-${id}`} style={{ borderTop: '1px solid var(--line)' }}>
                    <td style={{ padding: 6 }}>{date}</td>
                    <td style={{ padding: 6 }}>{category}</td>
                    <td style={{ padding: 6 }}>{detail ? memberName(detail.payer_id) : null}</td>
                    <td style={{ padding: 6, textAlign: 'right', fontWeight: 600 }}>
                      {personal || !detail ? share ?? '不参与结算' : money(detail.amount_cny ?? detail.amount)}
                      {personal && detail ? (
                        <div className="ta-small ta-muted" style={{ fontWeight: 400 }}>整笔 {money(detail.amount_cny ?? detail.amount)}</div>
                      ) : null}
                    </td>
                    <td style={{ padding: 6 }}>
                      {detail ? <>{detail.participants.length} 人 · {SPLIT_MODE_LABELS[detail.split_mode] ?? detail.split_mode}</> : null}
                    </td>
                    <td style={{ padding: 6, textAlign: 'right' }}>
                      <div
                        style={{
                          display: 'flex',
                          gap: 4,
                          justifyContent: 'flex-end',
                        }}
                      >
                        {detail ? renderExpenseActions(detail) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </Paper>
        )}
        </div>

      </div>

      <div className="ta-expense-page__side" style={{ display: 'grid', gap: 12 }}>
        {/*
          「团队总支出 / 人均 / 预算进度」属于**团队级汇总**，
          只有拥有该能力的角色可见；参与角色只看自己的应付/已付/净额，
          以及本人可见的账单数。
        */}
        {confirmed && !personal ? (
          <Paper variant="outlined" sx={{ p: 2 }} className="ta-expense-page__summary">
            <div style={{ fontWeight: 700, marginBottom: 8, fontSize: 13 }}>
              团队总支出（全部记录金额）
            </div>
            <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--accent)' }}>
              {money(stats.team_total)}
            </div>
            <div className="ta-small ta-muted">共同支出（参与结算金额）</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{money(stats.share_total)}</div>
            <div className="ta-small ta-muted">全部记录人均（÷{stats.member_count}）</div>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{money(stats.team_per_capita)}</div>
            {!stats.same ? (
              <>
                <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
                  分摊口径人均（不含私有支出）
                </div>
                <div style={{ fontSize: 16, fontWeight: 600 }}>{money(stats.share_per_capita)}</div>
              </>
            ) : null}

            {budget.item_count > 0 ? (
              <div style={{ marginTop: 14 }}>
                <div className="ta-small ta-muted">
                  预算估算 {money(yuanToCents(budget.avg))}（非实际支出）
                </div>
                <div
                  style={{
                    height: 8,
                    background: 'var(--bg)',
                    borderRadius: 999,
                    overflow: 'hidden',
                    marginTop: 5,
                    border: '1px solid var(--line)',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, Math.round((stats.team_total / (budget.avg * 100 || 1)) * 100))}%`,
                      height: '100%',
                      background: 'var(--accent)',
                    }}
                  />
                </div>
                <div className="ta-small ta-muted" style={{ marginTop: 3 }}>
                  {Math.round((stats.team_total / (budget.avg * 100 || 1)) * 1000) / 10}% 已用
                </div>
              </div>
            ) : null}
          </Paper>
        ) : confirmed ? (
          <Paper variant="outlined" sx={{ p: 2 }} className="ta-expense-page__summary" data-testid="expense-personal-summary">
            <div style={{ fontWeight: 700, marginBottom: 8, fontSize: 13 }}>
              我的账务
            </div>
            {myNet !== null && (
              <>
                <div className="ta-small ta-muted">我承担</div>
                <div style={{ fontSize: 16, fontWeight: 600 }}>
                  {money(settlement.due[permissions.myMemberId ?? ''] ?? 0)}
                </div>
                <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
                  我已付
                </div>
                <div style={{ fontSize: 16, fontWeight: 600 }}>
                  {money(settlement.paid[permissions.myMemberId ?? ''] ?? 0)}
                </div>
                <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
                  净额
                </div>
                <div
                  style={{
                    fontSize: 18,
                    fontWeight: 700,
                    color:
                      myNet > 0
                        ? 'var(--accent)'
                        : myNet < 0
                          ? 'var(--warn-ink)'
                          : 'var(--muted)',
                  }}
                >
                  {myNet > 0 ? `应收 ${money(myNet)}` : myNet < 0 ? `应付 ${money(-myNet)}` : hasSharedExpenses ? '已结清' : money(myNet)}
                </div>
              </>
            )}
            <div className="ta-small ta-muted" style={{ marginTop: 10 }}>
              本人可见账单 {scopedRows.length} 笔
            </div>
          </Paper>
        ) : null}

        {!personal && confirmed && !versionError && !versionLoading ? (
          <Paper variant="outlined" sx={{ p: 2 }} className="ta-expense-page__phases">
            <div style={{ fontWeight: 700, marginBottom: 8, fontSize: 13 }}>按阶段汇总</div>
            {phaseSummary.buckets.length === 0 ? (
              <div className="ta-small ta-muted">暂无阶段数据。</div>
            ) : (
              <div style={{ display: 'grid', gap: 6, fontSize: 12.5 }}>
                {phaseSummary.buckets.map((bucket) => {
                  const diff = bucket.actual - yuanToCents(bucket.estimated);
                  return (
                    <div key={bucket.id} style={{ display: 'flex', gap: 8 }}>
                      <span style={{ flex: 1 }}>{bucket.name}</span>
                      <span className="ta-muted">
                        估 {money(yuanToCents(bucket.estimated))}
                      </span>
                      <span>实 {money(bucket.actual)}</span>
                      <span
                        style={{
                          width: 84,
                          textAlign: 'right',
                          color: diff > 0 ? 'var(--warn-ink)' : 'var(--accent)',
                        }}
                      >
                        {diff > 0 ? `+${money(diff)}` : money(diff)}
                      </span>
                    </div>
                  );
                })}
                {phaseSummary.outside > 0 ? (
                  <div style={{ display: 'flex', gap: 8, color: 'var(--muted)' }}>
                    <span style={{ flex: 1 }}>行程外</span>
                    <span>实 {money(phaseSummary.outside)}</span>
                  </div>
                ) : null}
              </div>
            )}
          </Paper>
        ) : null}

        {/* 结算建议只在左侧「结算清单」里展示一次，避免同页重复两张卡。 */}
      </div>

      <Snackbar
        open={undoExpenseId !== null}
        autoHideDuration={null}
        onClose={() => setUndoExpenseId(null)}
        message="账单已删除"
        action={
          <>
            <Button color="inherit" size="small" onClick={() => void handleUndoDelete()}>
              撤销
            </Button>
            <Button color="inherit" size="small" onClick={() => setUndoExpenseId(null)}>
              关闭
            </Button>
          </>
        }
      />

      <Snackbar
        open={actionError !== null}
        autoHideDuration={null}
        onClose={() => setActionError(null)}
        message={actionError ?? ''}
        data-testid="expense-action-error"
        action={
          <Button color="inherit" size="small" onClick={() => setActionError(null)}>
            关闭
          </Button>
        }
      />

      <ReceiptDialog
        open={receiptExpense !== null}
        planId={planId}
        expense={receiptExpense}
        canUpload={permissions.can('expense:create')}
        onClose={() => setReceiptExpense(null)}
        onUploaded={refreshExpensesAndConflicts}
      />

      {isMobile ? (
        /* 手机端「记一笔」：底部抽屉顶部只保留拖动条，内容区单一滚动，底部操作条固定常驻；
           关闭走遮罩/下滑/系统返回，标题只留给读屏（不再重复左上返回+标题整栏）。 */
        <Drawer
          anchor="bottom"
          open={formOpen}
          onClose={closeExpenseForm}
          PaperProps={{
            className: 'ta-expense-drawer',
            role: 'dialog',
            'aria-modal': true,
            'aria-labelledby': 'expense-dialog-heading',
          }}
        >
          <div className="ta-sheet-handle" aria-hidden="true" />
          <h2 className="ta-sr-only" id="expense-dialog-heading">
            {editing ? '编辑账单' : '记一笔'}
          </h2>
          <DialogContent
            className="ta-expense-dialog__content"
            sx={{ '&.MuiDialogContent-root.MuiDialogContent-root': { pt: 0, px: 0, pb: 0 } }}
          >
            <ExpenseForm
              members={teamMembers}
              initial={editing}
              defaultPayerId={permissions.myMemberId}
              budgetItems={version?.data.budget_items ?? []}
              defaultDate={defaultOccurredOn}
              dayDates={dayDates}
              busy={saving}
              onSubmit={(expense) => void handleCreate(expense)}
              onCancel={closeExpenseForm}
            />
          </DialogContent>
        </Drawer>
      ) : (
        <Dialog
          open={formOpen}
          onClose={closeExpenseForm}
          maxWidth="sm"
          fullWidth
          className="ta-expense-dialog-desktop"
        >
          <DialogTitle className="ta-expense-dialog__title">
            <IconButton
              className="ta-expense-dialog__close"
              aria-label={editing ? '返回并关闭编辑账单' : '返回'}
              title="返回"
              onClick={closeExpenseForm}
              data-testid="expense-dialog-close"
            >
              <Icon name="arrow-left" size={20} />
            </IconButton>
            <span className="ta-expense-dialog__heading">{editing ? '编辑账单' : '记一笔'}</span>
          </DialogTitle>
          {/*
            【为什么重复类名】
            MUI 自带一条 `.MuiDialogTitle-root + .MuiDialogContent-root{padding-top:0}`
            （优先级 0,2,0），是给「标题 + 纯文本」准备的。这里第一行是 outlined
            输入框，浮动标签会向上溢出输入框 9px；padding-top 为 0 时它正好落在
            DialogContent 的裁剪区之外，标签被切掉一半。重复类名把优先级提到
            0,3,0，才能稳定压过 MUI 那条规则。
          */}
          <DialogContent
            className="ta-expense-dialog__content"
            sx={{
              '&.MuiDialogContent-root.MuiDialogContent-root': {
                pt: 1.5,
                px: 3,
                pb: 0,
              },
            }}
          >
            <ExpenseForm
              members={teamMembers}
              initial={editing}
              defaultPayerId={permissions.myMemberId}
              budgetItems={version?.data.budget_items ?? []}
              defaultDate={defaultOccurredOn}
              dayDates={dayDates}
              busy={saving}
              onSubmit={(expense) => void handleCreate(expense)}
              onCancel={closeExpenseForm}
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

export default ExpenseTab;
