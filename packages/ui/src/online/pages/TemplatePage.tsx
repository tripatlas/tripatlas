/**
 * 生成行程页：平台内 AI 生成 + 交给外部 AI。
 * ---------------------------------------------------------------
 * 平台内方式（默认）由服务端异步任务产出待审草稿。
 * 外部方式有两条并行通道：
 * 1. MCP 直连（平台开启时）：外部 AI 读取计划资料并直接提交待审草稿；
 * 2. 复制行程提示词：任意外部 AI 返回行程 JSON，用户带到导入页
 *    粘贴后在同一渲染器里完整预览、校验并采纳或存草稿。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import { buildTripGenerationPrompt, tripPlanContextFromPlan } from '@tripatlas/core';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useMcpAccess } from '../hooks/useMcpAccess.js';
import { useTabSlide } from '../hooks/useTabSlide.js';
import { SlidingTabList } from '../components/SlidingTabs.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanSummary } from '../services.js';
import { buildMcpPrompt } from '../lib/aiAccess.js';
import { copyText } from '../lib/clipboard.js';
import {
  buildReturnState,
  navigateBackSafe,
  navigateBackToTarget,
  returnIntentFromState,
  returnToSourceEntry,
  sanitizeReturnTo,
} from '../lib/navigation.js';
import { getPreviousRouteEntry, useTemplateFormState } from '../lib/planUiStore.js';
import { getBackHandlerPort } from '../host.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { TaskReturnBar } from '../components/TaskReturnBar.js';
import { PageHeader } from '../components/PageHeader.js';
import { PlatformAiGeneratePanel } from '../components/PlatformAiGeneratePanel.js';
import { ExternalAiScopeChips, ExternalAiSteps } from '../components/ExternalAiGuide.js';
import { McpConnectionPanel } from '../components/McpConnectionPanel.js';
import { McpPromptBlock } from '../components/McpPromptBlock.js';

/** 生成方式。 */
type GenerateMode = 'platform' | 'template';

/** 根据计划起止日期算出行程天数；日期不完整时返回 undefined。 */
function planDaysOf(from?: string, to?: string): number | undefined {
  if (!from || !to) return undefined;
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.floor((end - start) / 86_400_000) + 1;
}

/** 生成行程页：平台内 AI 生成 + 交给外部 AI。 */
export function TemplatePage(): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const templateForm = useTemplateFormState();
  const urlPlan = searchParams.get('plan');
  const urlMode = searchParams.get('mode');
  const urlExtra = searchParams.get('extra');
  const [mode, setMode] = useState<GenerateMode>(() => {
    if (urlMode === 'template') return 'template';
    if (urlMode === 'platform' || urlPlan !== null || urlExtra !== null) return 'platform';
    return templateForm.state.mode === 'template' ? 'template' : 'platform';
  });
  const initialPlanId = urlPlan ?? templateForm.state.planId ?? '';
  const {
    data: plans,
    loading: plansLoading,
    error: plansError,
    reload: reloadPlans,
  } = useAsyncData<OnlinePlanSummary[]>(() => services.plans.listPlans(), [services]);
  const [planId, setPlanId] = useState(initialPlanId);
  const [extra, setExtra] = useState(() => urlExtra ?? templateForm.state.extra ?? '');
  const locationStateRef = useRef(location.state);
  locationStateRef.current = location.state;
  const [copied, setCopied] = useState<string | null>(null);
  const [copiedSnapshot, setCopiedSnapshot] = useState<string | null>(null);
  /** 外部 AI 方式：MCP 直连（平台开启时默认）/ 复制提示词手动导入。 */
  const [externalChannel, setExternalChannel] = useState<'mcp' | 'prompt'>('prompt');
  const [channelPicked, setChannelPicked] = useState(false);
  const mcp = useMcpAccess();
  const mcpAccess = mcp.access;
  const mcpEnabled = Boolean(mcpAccess?.enabled);
  const mcpReady = Boolean(mcpEnabled && mcpAccess?.has_token && mcpAccess?.token);
  const activeChannel = mcpEnabled ? externalChannel : 'prompt';
  const modeSlideClass = useTabSlide(mode, ['platform', 'template']);
  const channelSlideClass = useTabSlide(activeChannel, ['mcp', 'prompt']);

  useEffect(() => {
    if (channelPicked) return;
    if (mcp.loading && !mcpAccess) return;
    setExternalChannel(mcpEnabled ? 'mcp' : 'prompt');
  }, [channelPicked, mcp.loading, mcpAccess, mcpEnabled]);

  const summary = useMemo(
    () => (plans ?? []).find((item) => item.id === planId) ?? null,
    [plans, planId],
  );
  // 计划列表加载中或 URL 指定计划不在列表时，不拿 plans[0] 改写 URL/state 的 plan。
  const selectedPlanId = planId || (plans && !plansLoading ? plans[0]?.id ?? '' : '');

  useEffect(() => {
    if (!planId && plans && plans.length > 0 && !plansLoading) {
      setPlanId(plans[0]!.id);
    }
  }, [planId, plans, plansLoading]);

  // 生成表单（mode/planId/extra）提升到路由外 store，返回模板时恢复。
  useEffect(() => {
    templateForm.update({ mode, planId, extra });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateForm.identity, mode, planId, extra]);

  /** 把当前模式、计划与附加要求同步到 URL（保留 returnTo 等路由 state）。 */
  useEffect(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (selectedPlanId) next.set('plan', selectedPlanId);
        else if (!plansLoading) next.delete('plan');
        if (mode === 'template') next.set('mode', 'template');
        else next.delete('mode');
        if (extra) next.set('extra', extra);
        else next.delete('extra');
        return next.toString() === prev.toString() ? prev : next;
      },
      { replace: true, state: locationStateRef.current ?? undefined },
    );
  }, [mode, selectedPlanId, extra, setSearchParams, plansLoading]);

  /** 计划详情（含偏好 / 备注等提示词需要的完整信息）。 */
  const { data: detail } = useAsyncData<OnlinePlanDetail | undefined>(
    () => (selectedPlanId ? services.plans.getPlan(selectedPlanId) : Promise.resolve(undefined)),
    [selectedPlanId, services],
  );

  /** MCP 从零生成通道的使用提示词（只含端点与任务说明，不含令牌）。 */
  const mcpPrompt = useMemo(() => {
    const base = detail ?? summary;
    const days = base ? planDaysOf(base.date_from, base.date_to) : undefined;
    return buildMcpPrompt({
      mode: 'create',
      planId: selectedPlanId,
      planTitle: base?.title ?? '我的行程',
      endpoint: mcpAccess?.endpoint ?? '/api/mcp',
      ...(days !== undefined ? { days } : {}),
      requirement: extra,
    });
  }, [detail, extra, mcpAccess?.endpoint, selectedPlanId, summary]);

  /** 任意外部 AI 可用的行程整份生成提示词（不依赖 MCP）。 */
  const generationPrompt = useMemo(() => {
    const base = detail ?? summary;
    if (!base) return '';
    return buildTripGenerationPrompt({
      plan: tripPlanContextFromPlan(base),
      extra_requirements: extra.trim(),
    });
  }, [detail, extra, summary]);

  /** 生成提示词本次携带的计划范围摘要。 */
  const generationScope = useMemo(() => {
    const base = detail ?? summary;
    if (!base) return [];
    const context = tripPlanContextFromPlan(base);
    const items: string[] = [];
    if (context.days > 0) items.push(`共 ${context.days} 天`);
    if (context.destinations.length > 0) {
      items.push(`${context.destinations.length} 个目的地：${context.destinations.slice(0, 3).join('、')}`);
    }
    items.push(`${context.travelers} 人`);
    if (context.budget_min_yuan !== null || context.budget_max_yuan !== null) items.push('预算约束');
    return items;
  }, [detail, summary]);

  const generationPromptDirty =
    copied === 'generation-prompt' && copiedSnapshot !== null && copiedSnapshot !== generationPrompt;
  const mcpPromptDirty = copied === 'mcp-prompt' && copiedSnapshot !== null && copiedSnapshot !== mcpPrompt;

  /** 复制。 */
  const handleCopy = async (text: string, key: string): Promise<void> => {
    const ok = await copyText(text);
    setCopied(ok ? key : null);
    setCopiedSnapshot(ok ? text : null);
  };

  const taskReturnTo = sanitizeReturnTo(
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown }).returnTo
      : null,
  );
  const handlePlanChange = useCallback((nextPlanId: string): void => {
    setPlanId((prev) => (prev === nextPlanId ? prev : nextPlanId));
  }, []);

  /** 返回来源（任务 returnTo）或计划列表；有紧邻来源时回退，否则 replace。 */
  const handleBack = useCallback((): void => {
    if (taskReturnTo) {
      returnToSourceEntry(navigate, location, {
        fallback: taskReturnTo,
        intent: returnIntentFromState(location.state),
      });
      return;
    }
    const previous = getPreviousRouteEntry();
    if (previous && (previous.path.split(/[?#]/)[0] ?? previous.path) === '/plans') {
      navigateBackToTarget(navigate, location, '/plans');
      return;
    }
    const idx = getBackHandlerPort().historyIdx();
    if (idx > 0) {
      navigate(-1);
      return;
    }
    navigateBackSafe(navigate, location, { fallback: '/plans' });
  }, [location, navigate, taskReturnTo]);
  useBackRoute(handleBack, true);

  return (
    <div style={{ maxWidth: 1180, margin: '0 auto' }}>
      <TaskReturnBar />
      <PageHeader
        title="生成行程"
        subtitle="用平台内 AI 或任意外部 AI 生成行程草稿，确认后再生效。"
        onBack={handleBack}
        backTestId="template-back"
      />

      <Tabs
        value={mode}
        onChange={(_event, next: GenerateMode) => setMode(next)}
        sx={{ mb: 2 }}
        data-testid="generate-mode-tabs"
      >
        <Tab label="平台内生成" value="platform" data-testid="generate-mode-platform" />
        <Tab label="交给外部 AI" value="template" data-testid="generate-mode-template" />
      </Tabs>

      <div className={modeSlideClass}>
      {mode === 'platform' ? (
        plansError ? (
          <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="generate-plans-error">
            <div className="ta-notice__body">读取计划失败：{plansError.message}</div>
            <div className="ta-notice__actions">
              <Button size="small" variant="outlined" onClick={() => reloadPlans()}>
                重试读取
              </Button>
            </div>
          </div>
        ) : plansLoading && !plans ? (
          <div className="ta-skeleton" style={{ height: 160 }} />
        ) : (
          <PlatformAiGeneratePanel
            plans={plans ?? []}
            initialPlanId={selectedPlanId || initialPlanId}
            onPlanChange={handlePlanChange}
          />
        )
      ) : (
        <>
          <div className="ta-generate-ext">
          <Paper variant="outlined" className="ta-generate-block" data-testid="template-setup-card">
            <div className="ta-generate-block__head">
              <div>
                <div className="ta-generate-block__title">计划与补充要求</div>
                <p className="ta-generate-block__hint">计划和这里的补充要求会一起写进给 AI 的提示词。</p>
              </div>
            </div>
            <div className="ta-generate-setup__grid">
              <TextField
                select
                size="small"
                label="选择计划"
                value={summary?.id ?? ''}
                onChange={(event) => setPlanId(event.target.value)}
                sx={{ width: { xs: '100%', sm: 260 }, flex: { xs: '1 1 100%', sm: '0 0 260px' } }}
                SelectProps={{ inputProps: { 'data-testid': 'template-plan-select' } }}
              >
                {(plans ?? []).map((item) => (
                  <MenuItem key={item.id} value={item.id}>
                    {item.title}
                  </MenuItem>
                ))}
              </TextField>
              <TextField
                size="small"
                label="补充要求（可选）"
                value={extra}
                onChange={(event) => setExtra(event.target.value)}
                sx={{ flex: 1, minWidth: { xs: 0, sm: 240 } }}
                inputProps={{ 'data-testid': 'template-extra' }}
              />
            </div>
          </Paper>

          {mcpEnabled ? (
            <section className="ta-generate-channel" data-testid="template-channels" aria-label="选择外部 AI 接入方式">
              <div className="ta-generate-block__title">选择接入方式</div>
              <SlidingTabList
                activeKey={externalChannel}
                className="ta-generate-channel__tabs"
                role="tablist"
                aria-label="外部 AI 接入方式"
                radius={12}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={externalChannel === 'mcp'}
                  className={
                    externalChannel === 'mcp'
                      ? 'ta-generate-channel__tab ta-generate-channel__tab--active'
                      : 'ta-generate-channel__tab'
                  }
                  data-testid="template-channel-mcp"
                  onClick={() => {
                    setChannelPicked(true);
                    setExternalChannel('mcp');
                  }}
                >
                  <span className="ta-generate-channel__title">
                    MCP 直连
                    <span className="ta-generate-chip-recommend">推荐</span>
                  </span>
                  <span className="ta-generate-channel__desc">连接后由 AI 直接读取计划并提交待审草稿</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={externalChannel === 'prompt'}
                  className={
                    externalChannel === 'prompt'
                      ? 'ta-generate-channel__tab ta-generate-channel__tab--active'
                      : 'ta-generate-channel__tab'
                  }
                  data-testid="template-channel-prompt"
                  onClick={() => {
                    setChannelPicked(true);
                    setExternalChannel('prompt');
                  }}
                >
                  <span className="ta-generate-channel__title">复制提示词手动导入</span>
                  <span className="ta-generate-channel__desc">把提示词发给任意外部 AI，再粘贴返回的 JSON 导入</span>
                </button>
              </SlidingTabList>
            </section>
          ) : null}

          <div className={channelSlideClass}>
          <section className="ta-generate-steps" aria-label="当前方式的操作步骤">
            <ExternalAiSteps
              steps={
                mcpEnabled && externalChannel === 'mcp'
                  ? ['连接 MCP 并复制提示词', 'AI 调用工具提交待审草稿', '到草稿页确认应用到当前行程']
                  : ['复制生成提示词', 'AI 返回完整行程 JSON', '粘贴 JSON 预览并应用']
              }
              active={copied === 'generation-prompt' || copied === 'mcp-prompt' ? 1 : 0}
              testId="template-steps"
            />
          </section>

          {!mcpEnabled || externalChannel === 'prompt' ? (
          <Paper variant="outlined" className="ta-generate-block" data-testid="template-prompt-card">
            <div className="ta-generate-block__head">
              <div>
                <div className="ta-generate-block__title">复制生成提示词</div>
                <p className="ta-generate-block__hint" data-testid="template-prompt-steps">
                  把完整提示词发给任意外部 AI，它会返回一份完整行程 JSON。
                  拿到回复后点「去导入并预览」，粘贴并确认即可。
                </p>
              </div>
            </div>
            <ExternalAiScopeChips items={generationScope} testId="template-prompt-scope" />
            <details className="ta-ai-prompt-details" data-testid="template-prompt-details">
              <summary>查看完整生成提示词（约 {generationPrompt.length} 字）</summary>
              <TextField
                sx={{ mt: 1 }}
                multiline
                fullWidth
                minRows={6}
                maxRows={12}
                value={generationPrompt}
                placeholder="请先选择计划"
                inputProps={{ readOnly: true, 'data-testid': 'template-prompt-text' }}
              />
            </details>
            <div className="ta-generate-actions">
              <Button
                variant="contained"
                size="small"
                disabled={!generationPrompt}
                onClick={() => void handleCopy(generationPrompt, 'generation-prompt')}
                data-testid="template-prompt-copy"
              >
                {copied === 'generation-prompt' ? '已复制' : '复制生成提示词'}
              </Button>
              <Button
                component={Link}
                to={selectedPlanId ? `/plans/${encodeURIComponent(selectedPlanId)}/import` : '/plans'}
                state={buildReturnState(location)}
                variant="outlined"
                size="small"
                disabled={!selectedPlanId}
                data-testid="template-prompt-import"
              >
                去导入并预览
              </Button>
            </div>
            {generationPromptDirty ? (
              <p className="ta-small ta-muted ta-generate-dirty" data-testid="template-prompt-dirty">
                附加要求已更新，提示词已重新生成，请重新复制。
              </p>
            ) : null}
          </Paper>
          ) : null}

          {mcpEnabled && externalChannel === 'mcp' ? (
            <div className="ta-template-mcp ta-generate-mcp" data-testid="template-mcp-panel">
              <Paper variant="outlined" className="ta-generate-block">
                <div className="ta-generate-block__head">
                  <div>
                    <div className="ta-generate-block__title">① 连接 MCP</div>
                    <p className="ta-generate-block__hint">生成连接令牌并粘贴到支持 MCP 的 AI 客户端（Claude / ChatGPT / Cursor 等）。</p>
                  </div>
                </div>
                <McpConnectionPanel
                  access={mcpAccess}
                  loading={mcp.loading}
                  error={mcp.error}
                  busy={mcp.busy}
                  onGenerateToken={mcp.generateToken}
                  onCopy={(text, okMessage) => void handleCopy(text, okMessage)}
                />
              </Paper>

              <Paper variant="outlined" className="ta-generate-block">
                <McpPromptBlock
                  prefix="template-mcp"
                  prompt={mcpPrompt}
                  copied={copied === 'mcp-prompt'}
                  onCopy={() => void handleCopy(mcpPrompt, 'mcp-prompt')}
                  disabledHint={
                    !mcpReady
                      ? '先完成上面的连接配置，再复制使用提示词。'
                      : !selectedPlanId
                        ? '请先选择一个计划。'
                        : null
                  }
                />
                {summary && summary.latest_version_no > 0 ? (
                  <p className="ta-small ta-muted" style={{ marginTop: 10 }} data-testid="template-mcp-existing-note">
                    该计划已有行程：AI 会按计划资料生成一份新的整份草稿，应用到当前行程时才会更新；不会自动修改当前行程。
                  </p>
                ) : null}
                <p className="ta-small ta-muted" style={{ marginTop: 10 }}>
                  AI 提交后会返回评审链接，也可以回到计划页的「草稿」Tab 里确认应用到当前行程。
                </p>
              </Paper>
              {mcpPromptDirty ? (
                <p className="ta-small ta-muted ta-generate-dirty" data-testid="template-mcp-prompt-dirty">
                  附加要求已更新，MCP 提示词已重新生成，请重新复制。
                </p>
              ) : null}
            </div>
          ) : !mcpEnabled ? (
            <div className="ta-notice ta-notice--info" data-testid="template-mcp-disabled-note">
              平台暂未开启外部 AI 接入（MCP）。管理员可在「平台管理 → MCP 接入」开启后，让外部 AI 读取计划资料并直接提交待审草稿。
            </div>
          ) : null}
          </div>

          {!selectedPlanId ? (
            <p className="ta-small ta-muted" style={{ marginTop: 4 }}>
              还没有可用计划？先到 <Link to="/plans">计划列表</Link> 新建一个计划，再回来生成行程。
            </p>
          ) : null}
          </div>
        </>
      )}
      </div>
    </div>
  );
}

export default TemplatePage;
