// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AiJobBanner } from '../src/online/components/AiJobBanner.js';
import type { AiGenerationJob } from '../src/online/types/ai.js';

function makeJob(overrides: Partial<AiGenerationJob> = {}): AiGenerationJob {
  return {
    id: 'job_1',
    plan_id: 'plan_1',
    status: 'running',
    source: 'personal',
    model: null,
    draft_id: null,
    error_code: null,
    error_message: null,
    created_at: '2026-01-01T00:00:00.000Z',
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe('AiJobBanner', () => {
  it('运行中显示进度并在点击后打开 AI 抽屉', () => {
    const onOpenDrawer = vi.fn();
    render(<AiJobBanner job={makeJob({ status: 'running' })} onOpenDrawer={onOpenDrawer} />);

    const banner = screen.getByTestId('ai-job-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('正在生成修改草稿');
    expect(screen.queryByTestId('ai-job-dismiss')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-job-open-drawer'));
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);
  });

  it('成功且带草稿时显示查看草稿并传递草稿 ID', () => {
    const onOpenDraft = vi.fn();
    const onDismiss = vi.fn();
    render(
      <AiJobBanner
        job={makeJob({ status: 'succeeded', draft_id: 'draft_42' })}
        onOpenDraft={onOpenDraft}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByTestId('ai-job-banner').textContent).toContain('AI 修改草稿已生成');
    fireEvent.click(screen.getByTestId('ai-job-open-draft'));
    expect(onOpenDraft).toHaveBeenCalledWith('draft_42');
    fireEvent.click(screen.getByTestId('ai-job-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('失败显示错误提示并允许关闭', () => {
    const onDismiss = vi.fn();
    render(
      <AiJobBanner
        job={makeJob({ status: 'failed', error_message: '模型超时' })}
        onDismiss={onDismiss}
      />,
    );

    const banner = screen.getByTestId('ai-job-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.className).toContain('ta-notice--danger');
    expect(banner.textContent).toContain('模型超时');
    fireEvent.click(screen.getByTestId('ai-job-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('取消显示取消提示', () => {
    render(<AiJobBanner job={makeJob({ status: 'cancelled' })} />);
    expect(screen.getByTestId('ai-job-banner').textContent).toContain('AI 修改任务已取消');
  });
});
