/**
 * 生成行程页：平台内 AI 生成 + 交给外部 AI（MCP 直接生成 / HTML 模板包）。
 * ---------------------------------------------------------------
 * 平台内方式（默认）由服务端异步任务产出待审草稿。
 * 外部方式按 MCP 状态给出两条路径：
 * - MCP 直接生成（已开启且有令牌时默认）：AI 直接读取计划资料并提交草稿，不用下载/导入；
 * - HTML 模板包（无需配置）：保留三件套（提示词 / 模板 / 契约附录），由本页组织；
 *   模板由共享包的 `exportContractPackage` 生成（与 App 内渲染、导出 HTML 同源），
 *   改好的结果从同页「导回行程」进入导入页（`/plans/:planId/import`）。
 */

import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import { buildContractAnnotations, buildTokenTable, exportContractPackage } from '@tripatlas/shared/export';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useMcpAccess } from '../hooks/useMcpAccess.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanSummary } from '../services.js';
import { buildEmptyTrip } from '../lib/emptyTrip.js';
import {
  buildPrompt,
  COMMON_MISTAKES,
  TEMPLATE_USAGE_STEPS,
} from '../lib/promptTemplate.js';
import { buildMcpPrompt } from '../lib/aiAccess.js';
import { copyText, downloadText } from '../lib/clipboard.js';
import { PlatformAiGeneratePanel } from '../components/PlatformAiGeneratePanel.js';
import { McpConnectionPanel } from '../components/McpConnectionPanel.js';
import { McpPromptBlock } from '../components/McpPromptBlock.js';

/** 生成方式。 */
type GenerateMode = 'platform' | 'template';
/** 外部 AI 渠道：MCP 直接生成 / HTML 模板包。 */
type ExternalChannel = 'mcp' | 'template';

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
  const [searchParams] = useSearchParams();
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
  const [extra, setExtra] = useState('');
  /** 精简模板：给 AI 省上下文（数据一字不少，只去掉缩进 / 地图坐标 / 附录）。 */
  const [compact, setCompact] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const [externalChannel, setExternalChannel] = useState<ExternalChannel>('template');
  const [externalChannelPicked, setExternalChannelPicked] = useState(false);
  const mcp = useMcpAccess();
  const mcpAccess = mcp.access;
  const mcpEnabled = Boolean(mcpAccess?.enabled);
  const mcpReady = Boolean(mcpEnabled && mcpAccess?.has_token && mcpAccess?.token);

  useEffect(() => {
    if (mode !== 'template' || externalChannelPicked) return;
    setExternalChannel(mcpEnabled ? 'mcp' : 'template');
  }, [mode, externalChannelPicked, mcpEnabled]);

  const summary = useMemo(
    () => (plans ?? []).find((item) => item.id === planId) ?? (plans ?? [])[0] ?? null,
    [plans, planId],
  );
  const selectedPlanId = summary?.id ?? '';
  const permissions = usePermissions(selectedPlanId || null);
  const canImport = permissions.can('itinerary:write');

  /** 计划详情（含偏好 / 备注等提示词需要的完整信息）。 */
  const { data: detail } = useAsyncData<OnlinePlanDetail | undefined>(
    () => (selectedPlanId ? services.plans.getPlan(selectedPlanId) : Promise.resolve(undefined)),
    [selectedPlanId, services],
  );

  /** HTML 模板包通道的提示词。 */
  const prompt = useMemo(() => {
    if (!detail && !summary) return '';
    const base = detail ?? summary;
    if (!base) return '';
    return buildPrompt(
      {
        title: base.title,
        origin: base.origin,
        destinations: base.destinations,
        date_from: base.date_from,
        date_to: base.date_to,
        travelers: base.travelers,
        budget_min: base.budget_min,
        budget_max: base.budget_max,
        preferences: detail?.preferences ?? [],
        member_roles: detail?.member_roles ?? [],
        accommodation_standard: detail?.accommodation_standard ?? '',
        notes: detail?.notes ?? '',
      },
      extra,
    );
  }, [detail, summary, extra]);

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

  /** 空白模板 HTML（共享包产出）。 */
  const templateHtml = useMemo(() => {
    const empty = buildEmptyTrip(summary?.title ? `${summary.title}（模板）` : '行程模板');
    return exportContractPackage(empty, {
      generatedAt: new Date().toISOString(),
      ...(compact ? { compact: true } : {}),
    });
  }, [summary, compact]);

  /** 完整版体积（用于展示「省了多少」）。 */
  const fullTemplateSize = useMemo(() => {
    const empty = buildEmptyTrip(summary?.title ? `${summary.title}（模板）` : '行程模板');
    return exportContractPackage(empty, { generatedAt: new Date().toISOString() }).length;
  }, [summary]);

  /** 契约附录。 */
  const appendix = useMemo(() => {
    const empty = buildEmptyTrip(summary?.title ? `${summary.title}（模板）` : '行程模板');
    return `${buildContractAnnotations(empty)}\n${buildTokenTable()}`;
  }, [summary]);

  /** 复制。 */
  const handleCopy = async (text: string, key: string): Promise<void> => {
    const ok = await copyText(text);
    setCopied(ok ? key : null);
  };

  /** 复制全部（三件套）。 */
  const handleCopyAll = async (): Promise<void> => {
    await handleCopy(`${prompt}\n\n===== HTML 模板 =====\n\n${templateHtml}\n\n===== 契约附录 =====\n\n${appendix}`, 'all');
  };

  const showMcpChannel = mode === 'template' && mcpEnabled && externalChannel === 'mcp';
  const showPackageChannel = mode === 'template' && !showMcpChannel;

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
        <div style={{ flex: 1 }} />
        {mode === 'template' && showPackageChannel ? (
          <Button variant="outlined" onClick={() => void handleCopyAll()} data-testid="copy-all">
            复制全部
          </Button>
        ) : null}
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
          <div className="ta-notice ta-notice--danger" data-testid="generate-plans-error">
            读取计划失败：{plansError.message}
            <Button size="small" sx={{ ml: 1 }} onClick={() => reloadPlans()}>
              重试
            </Button>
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
            <div className="ta-external-channels" data-testid="template-channels">
              <span className="ta-small ta-muted">交给外部 AI 的方式：</span>
              <div className="ta-chipgrid" style={{ flex: 1 }}>
                <button
                  type="button"
                  className={externalChannel === 'mcp' ? 'ta-channel-card ta-channel-card--on' : 'ta-channel-card'}
                  aria-pressed={externalChannel === 'mcp'}
                  data-testid="template-channel-mcp"
                  onClick={() => {
                    setExternalChannelPicked(true);
                    setExternalChannel('mcp');
                  }}
                >
                  <b>MCP 直接生成</b>
                  <span>推荐 · AI 直接提交待审草稿，不用下载和导入</span>
                </button>
                <button
                  type="button"
                  className={externalChannel === 'template' ? 'ta-channel-card ta-channel-card--on' : 'ta-channel-card'}
                  aria-pressed={externalChannel === 'template'}
                  data-testid="template-channel-package"
                  onClick={() => {
                    setExternalChannelPicked(true);
                    setExternalChannel('template');
                  }}
                >
                  <b>HTML 模板包</b>
                  <span>无需配置 · 复制提示词与模板，改完手动导回</span>
                </button>
              </div>
            </div>
          ) : null}

          {showMcpChannel ? (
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

              <Paper variant="outlined" sx={{ p: 2 }}>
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
                  把提示词发给已连接的 AI；它提交后会返回一个评审链接，也可以回到行程页顶部「待审草稿」采纳。
                </p>
              </Paper>
            </div>
          ) : null}

          {showPackageChannel ? (
            <>
              {mcpReady ? (
                <div className="ta-notice ta-notice--info" style={{ marginBottom: 12 }} data-testid="template-mcp-hint">
                  已连接 MCP：可以切换到「MCP 直接生成」，让 AI 直接提交待审草稿，不用下载和导入。
                </div>
              ) : null}

              <div className="ta-grid-auto">
                {/* ① 提示词 */}
                <Paper variant="outlined" sx={{ p: 2 }}>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>① 提示词</div>
                  <pre
                    style={{
                      margin: 0,
                      maxHeight: 420,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                      fontSize: 11.5,
                      lineHeight: 1.6,
                      background: 'var(--bg)',
                      padding: 10,
                      borderRadius: 'var(--radius-sm)',
                    }}
                    data-testid="prompt-text"
                  >
                    {prompt || '请先选择一个计划（或新建一个计划）。'}
                  </pre>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      marginTop: 10,
                    }}
                  >
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => void handleCopy(prompt, 'prompt')}
                      data-testid="copy-prompt"
                    >
                      复制提示词
                    </Button>
                    <span className="ta-muted ta-small">{prompt.length.toLocaleString()} 字</span>
                    {copied === 'prompt' ? <span className="ta-small">已复制 ✓</span> : null}
                  </div>
                </Paper>

                {/* ② HTML 模板 */}
                <Paper variant="outlined" sx={{ p: 2 }}>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>② HTML 模板</div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.9 }}>
                    <li>单文件 .html（{(templateHtml.length / 1024).toFixed(1)} KB）</li>
                    <li>内联 CSS + JS，空数据区</li>
                    <li>骨架指纹随文件声明，导入时三重比对</li>
                  </ul>
                  <FormControlLabel
                    sx={{ mt: 1, alignItems: 'flex-start' }}
                    control={
                      <Checkbox
                        size="small"
                        checked={compact}
                        onChange={(event) => setCompact(event.target.checked)}
                        data-testid="template-compact"
                      />
                    }
                    label={
                      <span style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                        精简模板（给 AI 省上下文）
                        <br />
                        <span className="ta-muted ta-small">
                          数据一字不少，只去掉缩进、地图坐标与附录
                          {compact && fullTemplateSize > templateHtml.length
                            ? ` · 省 ${Math.round((1 - templateHtml.length / fullTemplateSize) * 100)}%`
                            : ''}
                        </span>
                      </span>
                    }
                  />
                  <Button
                    size="small"
                    variant="contained"
                    style={{ marginTop: 12 }}
                    onClick={() =>
                      downloadText(
                        `${summary?.title ?? '行程'}-模板.html`,
                        templateHtml,
                        'text/html;charset=utf-8',
                      )
                    }
                    data-testid="download-template"
                  >
                    下载 .html
                  </Button>
                </Paper>

                {/* ③ 契约附录 */}
                <Paper variant="outlined" sx={{ p: 2 }}>
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>③ 契约附录</div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.9 }}>
                    <b>常见错误</b>
                    <ul style={{ margin: '4px 0 10px', paddingLeft: 18 }}>
                      {COMMON_MISTAKES.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void handleCopy(appendix, 'appendix')}
                    data-testid="copy-appendix"
                  >
                    复制契约附录
                  </Button>
                </Paper>
              </div>

              {selectedPlanId ? (
                <Paper variant="outlined" sx={{ p: 2, marginTop: 14 }} data-testid="template-import-panel">
                  <div style={{ fontWeight: 700, marginBottom: 8 }}>④ 导回行程</div>
                  {canImport ? (
                    <>
                      <p className="ta-small ta-muted" style={{ margin: '0 0 10px' }}>
                        把 AI 生成或改好的 HTML / JSON 从导入页存为待审草稿，确认后再采纳为正式版本。
                      </p>
                      <Button
                        size="small"
                        variant="contained"
                        component={Link}
                        to={`/plans/${selectedPlanId}/import`}
                        data-testid="template-import-button"
                      >
                        导入已生成的行程
                      </Button>
                    </>
                  ) : (
                    <p className="ta-small ta-muted" style={{ margin: 0 }} data-testid="template-import-no-permission">
                      只有计划拥有者或管理可以导入行程；当前账号只能查看。
                    </p>
                  )}
                </Paper>
              ) : null}

              <Paper variant="outlined" sx={{ p: 2, marginTop: 14 }} data-testid="template-usage-steps">
                <div style={{ fontWeight: 700, marginBottom: 8 }}>使用步骤</div>
                <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13, lineHeight: 2 }}>
                  {TEMPLATE_USAGE_STEPS.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </Paper>

              {!mcpEnabled && mcpAccess ? (
                <p className="ta-small ta-muted" style={{ marginTop: 12 }} data-testid="template-mcp-disabled-note">
                  平台暂未开启 MCP 接入，当前使用 HTML 模板包；管理员可在「平台管理 → MCP 接入」开启后让 AI 直接提交草稿。
                </p>
              ) : null}
            </>
          ) : null}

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
