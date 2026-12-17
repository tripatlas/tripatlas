/**
 * 待审草稿提示条：让外部 AI / MCP 提交的草稿在行程页有明确入口。
 * 数据来自现有草稿列表接口，不新增独立状态。
 */
import { Link } from 'react-router-dom';
import Button from '@mui/material/Button';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useOnlineServices } from '../services.js';
import type { DraftSourceChannel, DraftSummary } from '../types/drafts.js';
import { formatDateTime } from '../lib/date.js';

const SOURCE_LABELS: Readonly<Record<DraftSourceChannel, string>> = {
  inbox_html: '导入待确认',
  inbox_json: '导入待确认',
  inbox_text: '导入待确认',
  ai_mcp: '外部 AI 修改',
  platform_ai: '平台 AI 生成',
  manual: '手动草稿',
};

export interface PendingDraftsProps {
  planId: string;
  /** 变化时重新读取（例如版本切换后）。 */
  refreshKey?: string;
}

export function PendingDrafts({ planId, refreshKey = '' }: PendingDraftsProps): JSX.Element | null {
  const services = useOnlineServices();
  const { data, loading, error, reload } = useAsyncData<DraftSummary[]>(
    () => services.drafts.listDrafts(planId, 'pending'),
    [planId, refreshKey, services],
  );
  if (loading && !data) return null;
  if (error) {
    return (
      <div className="ta-small ta-muted" data-testid="pending-drafts-error" style={{ padding: '4px 10px' }}>
        草稿读取失败：
        <Button size="small" onClick={() => void reload()}>
          重试
        </Button>
      </div>
    );
  }
  const drafts = data ?? [];
  const firstDraft = drafts[0];
  if (!firstDraft) return null;
  return (
    <>
    <div
      data-testid="pending-drafts"
      className="ta-only-desktop"
      style={{
        margin: '6px 10px',
        padding: '8px 10px',
        border: '1px solid var(--line)',
        borderRadius: 10,
        background: 'var(--card)',
        display: 'flex',
        gap: 8,
        flexWrap: 'wrap',
        alignItems: 'center',
        fontSize: 12.5,
      }}
    >
      <b style={{ color: 'var(--accent)' }}>草稿待确认 {drafts.length} 份</b>
      <Link
        to={`/plans/${planId}/drafts`}
        data-testid="pending-drafts-view-all"
        style={{ fontSize: 12, color: 'var(--accent)' }}
      >
        查看全部 ›
      </Link>
      {drafts.slice(0, 4).map((draft) => (
        <Link
          key={draft.id}
          to={`/plans/${planId}/drafts/${draft.id}`}
          data-testid={`pending-draft-link-${draft.id}`}
          style={{
            display: 'inline-flex',
            gap: 6,
            alignItems: 'center',
            padding: '3px 8px',
            border: '1px solid var(--line)',
            borderRadius: 999,
            fontSize: 12,
            textDecoration: 'none',
            color: 'var(--ink)',
          }}
        >
          {SOURCE_LABELS[draft.source_channel] ?? draft.source_channel}
          <span className="ta-muted">
            {draft.base_version_no === 0 ? '首版' : `基于 v${draft.base_version_no}`}
          </span>
          <span className="ta-muted">{formatDateTime(draft.created_at)}</span>
        </Link>
      ))}
      <Button size="small" onClick={() => void reload()} data-testid="pending-drafts-refresh">
        刷新
      </Button>
    </div>
    {/* 窄屏压成一条短入口，点进去再逐份查看 / 刷新，不再用整条横栏占首屏。 */}
    <Link
      to={`/plans/${planId}/drafts`}
      className="ta-pending-drafts__compact"
      data-testid="pending-drafts-compact"
    >
      有 {drafts.length} 份草稿待确认 ›
    </Link>
    </>
  );
}
