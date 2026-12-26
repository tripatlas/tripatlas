// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useAiGenerationJob, type AiGenerationJobController } from '../src/online/hooks/useAiGenerationJob.js';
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

function Probe({
  planId,
  enabled,
  onController,
}: {
  planId: string | null;
  enabled: boolean;
  onController: (controller: AiGenerationJobController) => void;
}): null {
  onController(useAiGenerationJob(planId, enabled));
  return null;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useAiGenerationJob', () => {
  it('恢复运行中的任务并轮询到成功，保留完成态后停止轮询', async () => {
    vi.useFakeTimers();
    const running = makeJob({ status: 'running' });
    const succeeded = makeJob({ status: 'succeeded', draft_id: 'draft_1' });
    const getActiveGeneration = vi.fn(async () => running);
    const getGeneration = vi.fn(async (_jobId: string) => running);
    getGeneration.mockResolvedValueOnce(running).mockResolvedValueOnce(succeeded);
    let controller: AiGenerationJobController | undefined;

    render(
      <OnlineServicesProvider services={makeServices({ getActiveGeneration, getGeneration })}>
        <Probe planId="plan_1" enabled onController={(next) => (controller = next)} />
      </OnlineServicesProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(getActiveGeneration).toHaveBeenCalledWith('plan_1');
    expect(controller?.job?.status).toBe('running');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(getGeneration).toHaveBeenCalledTimes(1);
    expect(controller?.job?.status).toBe('running');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getGeneration).toHaveBeenCalledTimes(2);
    expect(controller?.job).toMatchObject({ status: 'succeeded', draft_id: 'draft_1' });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getGeneration).toHaveBeenCalledTimes(2);
  });

  it('跟踪新任务并在轮询异常时保留失败状态，可手动清除', async () => {
    vi.useFakeTimers();
    const getActiveGeneration = vi.fn(async () => null);
    const getGeneration = vi.fn(async () => {
      throw new Error('网络中断');
    });
    let controller: AiGenerationJobController | undefined;
    const onController = (next: AiGenerationJobController): void => {
      controller = next;
    };

    render(
      <OnlineServicesProvider services={makeServices({ getActiveGeneration, getGeneration })}>
        <Probe planId="plan_1" enabled onController={onController} />
      </OnlineServicesProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      controller?.trackJob(makeJob({ status: 'queued' }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(getGeneration).toHaveBeenCalledWith('job_1');
    expect(controller?.job).toMatchObject({ status: 'failed', error_message: '网络中断' });

    act(() => {
      controller?.dismissJob();
    });
    expect(controller?.job).toBeNull();
  });

  it('服务缺少活动任务接口时不报错', async () => {
    let controller: AiGenerationJobController | undefined;
    render(
      <OnlineServicesProvider services={makeServices({})}>
        <Probe planId="plan_1" enabled onController={(next) => (controller = next)} />
      </OnlineServicesProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(controller?.job).toBeNull();
  });
});
