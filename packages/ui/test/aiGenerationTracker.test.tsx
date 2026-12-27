// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';

import {
  AiGenerationNotices,
  AiGenerationProvider,
  useAiGenerationTracker,
  type AiGenerationTracker,
} from '../src/online/aiGenerationTracker.js';
import { OnlineServicesProvider, type OnlineServices } from '../src/online/services.js';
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

function makeServices(ai: Partial<OnlineServices['ai']>): OnlineServices {
  return { ai } as unknown as OnlineServices;
}

function DraftProbe(): JSX.Element {
  const { planId = '', draftId = '' } = useParams();
  return <div data-testid="draft-route">{`${planId}/${draftId}`}</div>;
}

function Harness({
  planId = 'plan_1',
  planTitle = '周末旅行',
  onTracker,
}: {
  planId?: string;
  planTitle?: string;
  onTracker: (tracker: AiGenerationTracker) => void;
}): JSX.Element | null {
  const tracker = useAiGenerationTracker();
  onTracker(tracker);
  const { discoverActive } = tracker;
  // 模拟进入计划工作区时发现仍在运行的任务。
  useEffect(() => {
    void discoverActive(planId, planTitle);
  }, [discoverActive, planId, planTitle]);
  return null;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('应用级 AI 任务跟踪', () => {
  it('接回运行中任务，完成后全局悬浮提醒并可打开草稿；离开当前路由轮询不中断', async () => {
    vi.useFakeTimers();
    const running = makeJob({ status: 'running' });
    const succeeded = makeJob({ status: 'succeeded', draft_id: 'draft_42' });
    const getActiveGeneration = vi.fn(async () => running);
    const getGeneration = vi.fn(async () => succeeded);
    let tracker: AiGenerationTracker | undefined;

    render(
      <MemoryRouter initialEntries={['/plans/plan_1/expenses']}>
        <OnlineServicesProvider services={makeServices({ getActiveGeneration, getGeneration })}>
          <AiGenerationProvider>
            <Routes>
              <Route path="/plans/:planId/expenses" element={<div data-testid="expenses-page">记账页</div>} />
              <Route path="/plans/:planId/drafts/:draftId" element={<DraftProbe />} />
              <Route path="/plans/:planId/itinerary" element={<div data-testid="itinerary-page">行程页</div>} />
            </Routes>
            <Harness onTracker={(next) => (tracker = next)} />
            <AiGenerationNotices />
          </AiGenerationProvider>
        </OnlineServicesProvider>
      </MemoryRouter>,
    );
    // 非行程 tab 不再出现横幅式常驻提示。
    expect(screen.queryByTestId('ai-job-notice')).toBeNull();
    expect(screen.getByTestId('expenses-page')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getActiveGeneration).toHaveBeenCalledWith('plan_1');
    expect(tracker?.activeJobForPlan('plan_1')?.status).toBe('running');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(getGeneration).toHaveBeenCalledWith('job_1');
    const notice = screen.getByTestId('ai-job-notice');
    expect(notice.textContent).toContain('「周末旅行」AI 修改草稿已生成');
    expect(tracker?.activeJobForPlan('plan_1')).toBeNull();

    fireEvent.click(screen.getByTestId('ai-job-open-draft'));
    expect(screen.getByTestId('draft-route').textContent).toBe('plan_1/draft_42');
    expect(screen.queryByTestId('ai-job-notice')).toBeNull();
  });

  it('提交后切到其他计划仍继续轮询；进度读取失败转失败提醒且不会无限重试', async () => {
    vi.useFakeTimers();
    const getGeneration = vi.fn(async () => {
      throw new Error('网络中断');
    });
    const getActiveGeneration = vi.fn(async () => null);
    let tracker: AiGenerationTracker | undefined;

    render(
      <MemoryRouter initialEntries={['/plans/plan_2/team']}>
        <OnlineServicesProvider services={makeServices({ getActiveGeneration, getGeneration })}>
          <AiGenerationProvider>
            <Routes>
              <Route path="/plans/:planId/team" element={<div>团队页</div>} />
            </Routes>
            <Harness planId="plan_2" planTitle="另一个计划" onTracker={(next) => (tracker = next)} />
            <AiGenerationNotices />
          </AiGenerationProvider>
        </OnlineServicesProvider>
      </MemoryRouter>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    act(() => {
      tracker?.trackJob('plan_1', '周末旅行', makeJob({ status: 'queued', plan_id: 'plan_1' }));
    });
    expect(tracker?.jobForPlan('plan_1')?.status).toBe('queued');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    const notice = screen.getByTestId('ai-job-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('「周末旅行」AI 修改生成失败：网络中断');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getGeneration).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ai-job-notice')).toBeTruthy();

    fireEvent.click(screen.getByTestId('ai-job-dismiss'));
    expect(screen.queryByTestId('ai-job-notice')).toBeNull();
    expect(tracker?.jobForPlan('plan_1')).toBeNull();
  });

  it('服务缺少活动任务接口时不报错', async () => {
    let tracker: AiGenerationTracker | undefined;
    render(
      <MemoryRouter>
        <OnlineServicesProvider services={makeServices({})}>
          <AiGenerationProvider>
            <Harness onTracker={(next) => (tracker = next)} />
            <AiGenerationNotices />
          </AiGenerationProvider>
        </OnlineServicesProvider>
      </MemoryRouter>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(tracker?.activeJobForPlan('plan_1')).toBeNull();
    expect(screen.queryByTestId('ai-job-notice')).toBeNull();
  });
});
