/**
 * 生成行程页：平台内 AI 生成 + 交给外部 AI（MCP 直接生成）。
 * ---------------------------------------------------------------
 * 平台内方式（默认）由服务端异步任务产出待审草稿。
 * 外部方式通过 MCP 让外部 AI 读取计划资料并提交待审草稿，不用下载或导回文件。
 */

import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useMcpAccess } from '../hooks/useMcpAccess.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanSummary } from '../services.js';
import { buildMcpPrompt } from '../lib/aiAccess.js';
import { copyText } from '../lib/clipboard.js';
import { PlatformAiGeneratePanel } from '../components/PlatformAiGeneratePanel.js';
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
  const [searchParams, setSearchParams] = useSearchParams();
  const [mode, setMode] = useState<GenerateMode>(
    searchParams.get('mode') === 'template' ? 'template' : 'platform',
  );
  const initialPlanId = searchParams.get('plan') ?? '';
  const {
    data: plans,
    loading: plansLoading,
    error: plansError,
    reload: reloadPlans,
  } = useAsyncData<OnlinePlanSummary[]>(() => services.plans.listPlans(), [services]);
  const [planId, setPlanId] = useState(initialPlanId);
  const [extra, setExtra] = useState(() => searchParams.get('extra') ?? '');
  const [copied, setCopied] = useState<string | null>(null);
  const mcp = useMcpAccess();
  const mcpAccess = mcp.access;
  const mcpEnabled = Boolean(mcpAccess?.enabled);
  const mcpReady = Boolean(mcpEnabled && mcpAccess?.has_token && mcpAccess?.token);

  const summary = useMemo(
    () => (plans ?? []).find((item) => item.id === planId) ?? (plans ?? [])[0] ?? null,
    [plans, planId],
  );
  const selectedPlanId = summary?.id ?? '';

  /** 把当前模式、计划与附加要求同步到 URL，刷新或返回时恢复页面状态。 */
  useEffect(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (selectedPlanId) next.set('plan', selectedPlanId);
        else next.delete('plan');
        if (mode === 'template') {
          next.set('mode', 'template');
          if (extra) next.set('extra', extra);
          else next.delete('extra');
        } else {
          next.delete('mode');
          next.delete('extra');
        }
        next.delete('channel');
        return next.toString() === prev.toString() ? prev : next;
      },
      { replace: true },
    );
  }, [mode, selectedPlanId, extra, setSearchParams]);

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

  /** 复制。 */
  const handleCopy = async (text: string, key: string): Promise<void> => {
    const ok = await copyText(text);
    setCopied(ok ? key : null);
  };

  return (
    <div style={{ maxWidth: 1180, margin: '0 auto' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBottom: 16,
          flexWrap: 'wrap',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 20 }}>生成行程</h1>
      </div>

      <Tabs
        value={mode}
        onChange={(_event, next: GenerateMode) => setMode(next)}
        sx={{ mb: 2 }}
        data-testid="generate-mode-tabs"
      >
        <Tab label="平台内生成" value="platform" data-testid="generate-mode-platform" />
        <Tab label="交给外部 AI" value="template" data-testid="generate-mode-template" />
      </Tabs>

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
          <PlatformAiGeneratePanel plans={plans ?? []} initialPlanId={initialPlanId} />
        )
      ) : (
        <>
          <div className="ta-filterbar" style={{ marginBottom: 14 }}>
            <TextField
              select
              size="small"
              label="选择计划"
              value={summary?.id ?? ''}
              onChange={(event) => setPlanId(event.target.value)}
              sx={{ width: { xs: '100%', sm: 260 } }}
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
              label="用户附加要求"
              value={extra}
              onChange={(event) => setExtra(event.target.value)}
              sx={{ flex: 1, minWidth: { xs: 0, sm: 240 } }}
              inputProps={{ 'data-testid': 'template-extra' }}
            />
          </div>

          {mcpEnabled ? (
            <div className="ta-template-mcp" data-testid="template-mcp-panel">
              <Paper variant="outlined" sx={{ p: 2 }}>
                <div style={{ fontWeight: 700, marginBottom: 8 }}>① 连接 MCP</div>
                <McpConnectionPanel
                  access={mcpAccess}
                  loading={mcp.loading}
                  error={mcp.error}
                  busy={mcp.busy}
                  onGenerateToken={mcp.generateToken}
                  onCopy={(text, okMessage) => void handleCopy(text, okMessage)}
                />
              </Paper>

              <Paper variant="outlined" sx={{ p: 2, mt: '14px' }}>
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
                    该计划已有行程（v{summary.latest_version_no}）：AI 会按计划资料生成一份新的整份草稿，采纳后替换当前版本；不会自动修改正式行程。
                  </p>
                ) : null}
                <p className="ta-small ta-muted" style={{ marginTop: 10 }}>
                  把提示词发给已连接的 AI；它提交后会返回一个评审链接，也可以回到计划页的「草稿」Tab 里确认采纳。
                </p>
              </Paper>
            </div>
          ) : (
            <div className="ta-notice ta-notice--info" data-testid="template-mcp-disabled-note">
              平台暂未开启外部 AI 接入（MCP）。管理员可在「平台管理 → MCP 接入」开启后，让外部 AI 读取计划资料并直接提交待审草稿。
            </div>
          )}

          {mode === 'template' && !selectedPlanId ? (
            <p className="ta-small ta-muted" style={{ marginTop: 12 }}>
              还没有可用计划？先到 <Link to="/plans">计划列表</Link> 新建一个计划，再回来生成行程。
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

export default TemplatePage;
