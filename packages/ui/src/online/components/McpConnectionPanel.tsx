/**
 * MCP 连接配置面板（外部 AI 接入页与「和 AI 改」抽屉共用）。
 *
 * 状态驱动：
 * - 平台未开启：给出说明，引导管理员开启（超管提供跳转），不展示不可用操作；
 * - 已开启但无令牌：一键「生成令牌并复制配置」，或去个人管理查看；
 * - 已有令牌：展示端点、复制配置、连接状态提示与个人管理入口。
 *
 * 使用提示词不在此组件内：不同页面/场景的提示词不同，由宿主页面负责生成与复制。
 */
import { useState, type InputHTMLAttributes } from 'react';
import { Link } from 'react-router-dom';
import { useOptionalLocation } from '../hooks/useOptionalLocation.js';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { McpAccessView } from '../types/ai.js';
import { buildMcpConfigText } from '../lib/aiAccess.js';
import { formatDateTime } from '../lib/date.js';
import { useAppFeature } from '../appCapabilities.js';
import { buildReturnState } from '../lib/navigation.js';

/** 连接面板属性。 */
export interface McpConnectionPanelProps {
  access: McpAccessView | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  /** 生成令牌并返回最新状态（供生成后立即复制配置）。 */
  onGenerateToken: () => Promise<McpAccessView | null>;
  onCopy: (text: string, okMessage: string) => void;
  /** 当前用户是否超管：管理员关闭 MCP 时提供去平台管理的跳转（计划工作区内恒为 false）。 */
  isSuperAdmin?: boolean;
  /** 返回后重开 AI 抽屉的通道（计划工作区/草稿工作台传入 mcp）。 */
  accountReopenAi?: 'mcp' | null;
}

/** MCP 连接配置面板。 */
export function McpConnectionPanel({
  access,
  loading,
  error,
  busy,
  onGenerateToken,
  onCopy,
  isSuperAdmin = false,
  accountReopenAi = null,
}: McpConnectionPanelProps): JSX.Element {
  const [generating, setGenerating] = useState(false);
  const accountsEnabled = useAppFeature('accounts');
  const location = useOptionalLocation();
  const accountState = location
    ? buildReturnState(location, accountReopenAi ? { reopenAi: accountReopenAi } : {})
    : undefined;

  const handleGenerate = async (): Promise<void> => {
    setGenerating(true);
    try {
      const next = await onGenerateToken();
      if (next?.token) {
        onCopy(buildMcpConfigText({ endpoint: next.endpoint, token: next.token }), '已生成令牌并复制 MCP 配置，请粘贴到 AI 客户端');
      }
    } finally {
      setGenerating(false);
    }
  };

  if (loading && !access) {
    return (
      <Typography className="ta-muted ta-small" data-testid="mcp-panel-loading">
        正在读取 MCP 连接状态…
      </Typography>
    );
  }

  if (!access?.enabled) {
    return (
      <div className="ta-mcp-panel ta-mcp-panel--disabled" data-testid="mcp-panel-disabled">
        <Typography sx={{ fontSize: 12.5, color: 'text.secondary', lineHeight: 1.6 }}>
          管理员尚未在平台管理中开启 MCP 接入。
        </Typography>
        {isSuperAdmin ? (
          <Link to="/admin?tab=mcp" className="ta-small" data-testid="mcp-admin-link">
            去「平台管理 → MCP 接入」开启
          </Link>
        ) : null}
      </div>
    );
  }

  if (!access.has_token || !access.token) {
    return (
      <div className="ta-mcp-panel" data-testid="mcp-panel-setup">
        <Typography sx={{ fontSize: 12.5, color: 'text.secondary', lineHeight: 1.65 }}>
          MCP 已开启，还差一步：生成你的连接令牌并复制配置，粘贴到支持 MCP 的 AI 客户端（Claude / ChatGPT / Cursor 等）。
          之后 AI 就能直接读取行程并提交待审草稿，不用下载和导入文件。
        </Typography>
        <div className="ta-mcp-panel__actions">
          <Button
            size="small"
            variant="contained"
            disabled={busy || generating}
            onClick={() => void handleGenerate()}
            data-testid="mcp-create-token"
          >
            {busy || generating ? '生成中…' : '生成连接令牌并复制配置'}
          </Button>
          {accountsEnabled ? (
            <Link
              to="/account#mcp"
              state={accountState}
              className="ta-small ta-mcp-panel__link"
              data-testid="mcp-account-link"
            >
              去个人管理 → MCP 接入
            </Link>
          ) : null}
        </div>
        {error ? (
          <Typography sx={{ fontSize: 12, color: 'error.main' }} data-testid="mcp-error">
            {error}
          </Typography>
        ) : null}
      </div>
    );
  }

  const endpoint = access.endpoint;
  const token = access.token;
  return (
    <div className="ta-mcp-panel" data-testid="mcp-panel-ready">
      <div className="ta-mcp-panel__label ta-small">MCP 端点</div>
      <TextField
        size="small"
        fullWidth
        value={endpoint}
        InputProps={{ readOnly: true }}
        inputProps={{ 'data-testid': 'mcp-endpoint' } as InputHTMLAttributes<HTMLInputElement>}
      />
      <div className="ta-mcp-panel__actions">
        <Button
          size="small"
          variant="outlined"
          onClick={() => onCopy(buildMcpConfigText({ endpoint, token }), 'MCP 配置已复制')}
          data-testid="mcp-copy-config"
        >
          复制 MCP 配置
        </Button>
        {accountsEnabled ? (
          <Link
            to="/account#mcp"
            state={accountState}
            className="ta-small ta-mcp-panel__link"
            data-testid="mcp-account-link"
          >
            在个人管理查看 / 重置
          </Link>
        ) : null}
      </div>
      <Typography
        sx={{ fontSize: 11.5, color: access.last_used_at ? 'success.main' : 'text.secondary', lineHeight: 1.55 }}
        data-testid="mcp-connection-hint"
      >
        {access.last_used_at
          ? `已检测到调用：最近使用 ${formatDateTime(access.last_used_at)}`
          : '还没有检测到调用：先把复制的配置添加到 AI 客户端，再复制下面的使用提示词发给它。'}
        {access.token_hint ? `（当前令牌尾号 ${access.token_hint}）` : ''}
      </Typography>
      {error ? (
        <Typography sx={{ fontSize: 12, color: 'error.main' }} data-testid="mcp-error">
          {error}
        </Typography>
      ) : null}
    </div>
  );
}

export default McpConnectionPanel;
