import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  hasFeature,
  type AppServices,
  type PlanForm,
  type PlanSummary,
  type TemplateRecord,
  type WorkspaceApp as WorkspaceAppService,
  type WorkspaceInfo,
} from '@tripatlas/core';

import { shellTokensCss, tokensToCss } from '@tripatlas/core/styles';

import { useConfirm } from './ConfirmDialog.js';
import { PlanDetail } from './PlanDetail.js';
import { PlanFormFields } from './PlanForm.js';
import { PlanSyncStatusBar } from './PlanSyncStatusBar.js';
import { SettingsView } from './SettingsView.js';
import { SyncCenterView } from './SyncCenterView.js';
import { SyncConflictsView } from './SyncConflictsView.js';
import { errorMessage, formatShortTime, yuan } from './uiHelpers.js';
import './styles.css';

type ShellTab = 'plans' | 'templates' | 'settings';
type SyncOverlay =
  | { readonly kind: 'center' }
  | { readonly kind: 'conflicts'; readonly returnTo: 'center' | 'plan' };

/** 渲染器基础令牌 + 本地壳语义令牌，由本地壳根节点统一注入。 */
const LOCAL_SHELL_TOKENS_CSS = `${tokensToCss()}\n${shellTokensCss()}`;

/** 本地/离线模式完整应用壳（仅通过注入的 AppServices 访问业务与平台能力）。 */
export function WorkspaceApp({
  services,
  app,
  title = 'TriAtlas',
}: {
  services: AppServices;
  app?: WorkspaceAppService;
  title?: string;
}) {
  const workspaceApp = app ?? services.app;
  if (!workspaceApp) throw new Error('WorkspaceApp 需要注入 services.app');
  return <WorkspaceShell services={services} app={workspaceApp} title={title} />;
}

function WorkspaceShell({
  services,
  app,
  title,
}: {
  services: AppServices;
  app: WorkspaceAppService;
  title: string;
}) {
  const [tab, setTab] = useState<ShellTab>('plans');
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [templates, setTemplates] = useState<TemplateRecord[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  const [syncOverlay, setSyncOverlay] = useState<SyncOverlay | null>(null);
  const [planRefreshKey, setPlanRefreshKey] = useState(0);
  const { confirm, dialog } = useConfirm();
  const sync = hasFeature(services.capabilities, 'ownPlanSync') ? services.sync : undefined;

  // 网络状态由平台适配器提供（浏览器 navigator 事件 / Android 原生 Network 插件），UI 不直接访问平台 API。
  useEffect(() => {
    let active = true;
    const update = (value: boolean) => {
      if (active) setOnline(value);
    };
    const platform = services.platform;
    if (!platform) return;
    platform.isOnline().then(update).catch(() => {});
    const unsubscribe = platform.subscribeOnline?.(update);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [services]);

  const reloadPlans = useCallback(async () => {
    try {
      setPlans(await app.plans.list(true));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app]);

  // 系统返回键由原生层转成可取消的 back 事件：优先收起详情/表单/返回计划页，根页面不取消则由原生退出。
  useEffect(() => {
    const handleBack = (event: Event) => {
      if (syncOverlay) {
        event.preventDefault();
        if (syncOverlay.kind === 'conflicts' && syncOverlay.returnTo === 'center') {
          setSyncOverlay({ kind: 'center' });
        } else {
          setSyncOverlay(null);
          void reloadPlans();
        }
      } else if (selectedPlanId) {
        event.preventDefault();
        setSelectedPlanId(null);
        void reloadPlans();
      } else if (showCreate) {
        event.preventDefault();
        setShowCreate(false);
      } else if (showTrash) {
        event.preventDefault();
        setShowTrash(false);
      } else if (tab !== 'plans') {
        event.preventDefault();
        setTab('plans');
      }
    };
    window.addEventListener('tripatlas:back', handleBack);
    return () => window.removeEventListener('tripatlas:back', handleBack);
  }, [selectedPlanId, showCreate, showTrash, tab, reloadPlans, syncOverlay]);

  const reloadAll = useCallback(async () => {
    setError(null);
    try {
      const [info, planList, templateList] = await Promise.all([
        app.workspace.info(),
        app.plans.list(true),
        app.templates.list(),
      ]);
      setWorkspace(info);
      setPlans(planList);
      setTemplates(templateList);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  const handleSyncDataChanged = useCallback(async (): Promise<void> => {
    await reloadAll();
    setPlanRefreshKey((prev) => prev + 1);
  }, [reloadAll]);

  // 同步在后台触发（回前台/网络恢复）或冲突解决后：列表与当前计划详情重新读取，已清除计划自动移出。
  useEffect(() => {
    if (!sync) return;
    return sync.subscribe((event) => {
      if (event.type !== 'data-changed') return;
      void reloadAll();
      if (!selectedPlanId || event.planIds.length === 0 || event.planIds.includes(selectedPlanId)) {
        setPlanRefreshKey((prev) => prev + 1);
      }
    });
  }, [sync, selectedPlanId, reloadAll]);

  const activePlans = useMemo(() => plans.filter((plan) => !plan.deleted_at), [plans]);
  const deletedPlans = useMemo(() => plans.filter((plan) => plan.deleted_at), [plans]);
  const selectedPlan = useMemo(
    () => activePlans.find((plan) => plan.id === selectedPlanId) ?? null,
    [activePlans, selectedPlanId],
  );

  async function createPlan(form: PlanForm) {
    const plan = await app.plans.create(form);
    setShowCreate(false);
    setNotice(`已创建计划「${plan.title}」`);
    await reloadPlans();
    setSelectedPlanId(plan.id);
  }

  async function deletePlan(plan: PlanSummary) {
    const ok = await confirm({
      message: `确定把「${plan.title}」移到回收站？之后可以恢复。`,
      confirmLabel: '移到回收站',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await app.plans.delete(plan.id);
      setNotice(`已删除计划「${plan.title}」，可在回收站恢复`);
      await reloadPlans();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function restorePlan(plan: PlanSummary) {
    setBusy(true);
    setError(null);
    try {
      await app.plans.restore(plan.id);
      setNotice(`已恢复计划「${plan.title}」`);
      await reloadPlans();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function instantiateTemplate(template: TemplateRecord) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await app.templates.instantiate(template.id);
      setNotice(`已从模板「${template.name}」创建计划「${result.plan.title}」`);
      await reloadPlans();
      setTab('plans');
      setSelectedPlanId(result.plan.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteTemplate(template: TemplateRecord) {
    const ok = await confirm({
      message: `确定删除模板「${template.name}」？`,
      confirmLabel: '删除模板',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await app.templates.remove(template.id);
      setTemplates(await app.templates.list());
      setNotice('模板已删除');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function dataReplaced() {
    // 备份恢复/清空会清空同步表；同步端口再清理凭证、内存会话与账号状态，确保成为未绑定空间。
    if (sync) {
      try {
        await sync.unbind({ mode: 'online' });
      } catch (err) {
        setError(errorMessage(err));
      }
    }
    setSelectedPlanId(null);
    setShowTrash(false);
    await reloadAll();
  }

  const modeLabel = services.capabilities.mode === 'local' ? '本地离线模式' : '在线模式';

  return (
    <div className="ta-app">
      <style
        data-testid="local-shell-tokens"
        dangerouslySetInnerHTML={{ __html: LOCAL_SHELL_TOKENS_CSS }}
      />
      <header className="ta-header">
        <div>
          <h1 className="ta-brand" onClick={() => { setSelectedPlanId(null); setTab('plans'); setSyncOverlay(null); }}>{title}</h1>
          <p className="ta-muted ta-small">
            {workspace?.name ?? '…'} · {modeLabel}
            {services.capabilities.mode === 'local' ? ' · 数据仅保存在本机 SQLite' : ''}
            {' '}
            <span className={online ? 'ta-net-badge ta-net-online' : 'ta-net-badge ta-net-offline'}>
              {online ? '网络可用' : '离线中 · 本地功能可用'}
            </span>
          </p>
        </div>
        {!selectedPlan && !syncOverlay && (
          <nav className="ta-main-nav" aria-label="主导航">
            <button type="button" className={tab === 'plans' ? 'ta-nav-active' : ''} onClick={() => setTab('plans')}>计划</button>
            <button type="button" className={tab === 'templates' ? 'ta-nav-active' : ''} onClick={() => setTab('templates')}>模板</button>
            <button type="button" className={tab === 'settings' ? 'ta-nav-active' : ''} onClick={() => setTab('settings')}>设置</button>
          </nav>
        )}
      </header>

      <main className="ta-main">
        {error && <p role="alert" className="ta-error">{error}</p>}
        {notice && <p className="ta-notice">{notice}</p>}
        {!online && (
          <p className="ta-offline-banner" role="status">
            当前已离线：在线地图瓦片与 AI 生成等外部服务不可用；本地计划、行程、账单、结算、导入导出与备份恢复仍可正常使用。
          </p>
        )}

        {syncOverlay?.kind === 'center' && sync ? (
          <SyncCenterView
            sync={sync}
            {...(services.platform ? { platform: services.platform } : {})}
            onBack={() => setSyncOverlay(null)}
            onOpenConflicts={() => setSyncOverlay({ kind: 'conflicts', returnTo: 'center' })}
            onDataChanged={handleSyncDataChanged}
          />
        ) : syncOverlay?.kind === 'conflicts' && sync ? (
          <SyncConflictsView
            sync={sync}
            backLabel={syncOverlay.returnTo === 'center' ? '返回同步中心' : '返回计划'}
            onBack={() => {
              if (syncOverlay.returnTo === 'center') setSyncOverlay({ kind: 'center' });
              else setSyncOverlay(null);
            }}
            onDataChanged={handleSyncDataChanged}
          />
        ) : selectedPlan ? (
          <div key={planRefreshKey}>
            {sync && (
              <PlanSyncStatusBar
                sync={sync}
                planId={selectedPlan.id}
                onOpenConflicts={() => setSyncOverlay({ kind: 'conflicts', returnTo: 'plan' })}
              />
            )}
            <PlanDetail
              app={app}
              plan={selectedPlan}
              {...(services.platform ? { platform: services.platform } : {})}
              onBack={() => { setSelectedPlanId(null); void reloadPlans(); }}
              onChanged={() => void reloadPlans()}
            />
          </div>
        ) : tab === 'plans' ? (
          <div>
            <div className="ta-toolbar">
              <h2>我的旅行计划（{activePlans.length}）</h2>
              <div className="ta-actions">
                <button type="button" className="ta-primary" onClick={() => setShowCreate((prev) => !prev)}>
                  {showCreate ? '收起表单' : '＋ 新建计划'}
                </button>
                {deletedPlans.length > 0 && (
                  <button type="button" onClick={() => setShowTrash((prev) => !prev)}>
                    回收站（{deletedPlans.length}）
                  </button>
                )}
              </div>
            </div>

            {showCreate && (
              <div className="ta-card">
                <h3>新建计划</h3>
                <PlanFormFields onSubmit={createPlan} onCancel={() => setShowCreate(false)} submitLabel="创建计划" />
              </div>
            )}

            {showTrash && deletedPlans.length > 0 && (
              <div className="ta-card">
                <h3>回收站</h3>
                <ul className="ta-record-list">
                  {deletedPlans.map((plan) => (
                    <li key={plan.id}>
                      <div className="ta-record-main">
                        <strong>{plan.title}</strong>
                        <span className="ta-muted">删除于 {formatShortTime(plan.deleted_at)} · {plan.destinations.join(' / ') || '未填目的地'}</span>
                      </div>
                      <div className="ta-record-actions">
                        <button type="button" disabled={busy} onClick={() => void restorePlan(plan)}>恢复</button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activePlans.length === 0 ? (
              <div className="ta-empty">
                <p>还没有旅行计划。</p>
                <p className="ta-muted">无需注册或登录，点击「新建计划」开始规划；也可以先到「模板」用已有行程模板创建。</p>
              </div>
            ) : (
              <ul className="ta-plan-list">
                {activePlans.map((plan) => (
                  <li key={plan.id} className="ta-plan-card">
                    <div className="ta-plan-main">
                      <button type="button" className="ta-plan-title" onClick={() => setSelectedPlanId(plan.id)}>
                        {plan.title}
                      </button>
                      <p className="ta-muted">
                        {plan.origin || '未填出发地'} → {plan.destinations.join(' / ') || '未填目的地'}
                        {plan.date_from || plan.date_to ? ` · ${plan.date_from ?? '?'} 至 ${plan.date_to ?? '?'}` : ''}
                        {' '}· {plan.travelers} 人
                      </p>
                      <p className="ta-muted ta-small">
                        行程版本 {plan.itinerary_version_count} 个{plan.latest_version_title ? `（最新：${plan.latest_version_title}）` : ''} · 成员 {plan.member_count} 人 · 账单合计 {yuan(plan.expense_total_cents)}
                        {plan.budget_estimate_yuan > 0 ? ` · 预算参考 ¥${plan.budget_estimate_yuan.toFixed(0)}` : ''}
                        {' '}· 更新于 {formatShortTime(plan.updated_at)}
                      </p>
                    </div>
                    <div className="ta-record-actions">
                      <button type="button" className="ta-primary" onClick={() => setSelectedPlanId(plan.id)}>打开</button>
                      <button type="button" disabled={busy} onClick={() => void deletePlan(plan)}>删除</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : tab === 'templates' ? (
          <div>
            <div className="ta-toolbar">
              <h2>本地行程模板（{templates.length}）</h2>
            </div>
            <p className="ta-muted">在计划的「行程」页可以把当前生效行程存为模板；这里可以用模板快速创建新计划，离线可用。</p>
            {templates.length === 0 ? (
              <div className="ta-empty">
                <p>还没有模板。</p>
                <p className="ta-muted">打开任意计划 →「行程」→「存为模板」。</p>
              </div>
            ) : (
              <ul className="ta-plan-list">
                {templates.map((template) => (
                  <li key={template.id} className="ta-plan-card">
                    <div className="ta-plan-main">
                      <strong>{template.name}</strong>
                      <p className="ta-muted">
                        {template.data.days?.length ?? 0} 天 · {template.data.places?.length ?? 0} 个地点 · 更新于 {formatShortTime(template.updatedAt)}
                      </p>
                    </div>
                    <div className="ta-record-actions">
                      <button type="button" className="ta-primary" disabled={busy} onClick={() => void instantiateTemplate(template)}>
                        用模板新建计划
                      </button>
                      <button type="button" disabled={busy} onClick={() => void deleteTemplate(template)}>删除</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <SettingsView
            app={app}
            workspace={workspace}
            {...(services.platform ? { platform: services.platform } : {})}
            syncAvailable={Boolean(sync)}
            onOpenSyncCenter={() => setSyncOverlay({ kind: 'center' })}
            onWorkspaceChanged={() => void reloadAll()}
            onDataReplaced={dataReplaced}
          />
        )}
      </main>

      <footer className="ta-footer ta-muted ta-small">
        <span>本地优先 · 断网可用计划 / 行程 / 账单 / 结算 / 导入导出</span>
        {services.capabilities.mode === 'local' && <span> · 邀请、多人协作、公开分享链接与平台管理在本地模式不提供</span>}
      </footer>
      {dialog}
    </div>
  );
}
