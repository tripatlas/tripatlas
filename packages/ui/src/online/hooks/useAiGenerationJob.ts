/**
 * 工作区级 AI 生成任务跟踪：抽屉关闭或切换分区后仍可恢复/展示完成状态。
 *
 * - 进入计划工作区时通过 `getActiveGeneration(planId)` 恢复仍在排队/运行的任务；
 * - 运行中按 800ms/1000ms 轮询 `getGeneration(jobId)`；
 * - 成功/失败/取消后保留最终任务状态，由工作区提示展示，不自动跳转草稿页。
 */
import { useCallback, useEffect, useState } from 'react';
import { useOnlineServices } from '../services.js';
import type { AiGenerationJob } from '../types/ai.js';

/** 任务是否仍在服务端排队或运行。 */
export function isActiveAiGenerationJob(job: AiGenerationJob | null | undefined): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

/** 工作区级 AI 生成任务控制器。 */
export interface AiGenerationJobController {
  /** 当前跟踪的任务（运行中、已完成、失败或取消）；无任务时为 null。 */
  job: AiGenerationJob | null;
  /** 抽屉发起生成成功后把任务交给工作区继续跟踪。 */
  trackJob: (job: AiGenerationJob) => void;
  /** 用户关闭提示或已查看草稿后清除任务状态。 */
  dismissJob: () => void;
}

/** 跟踪当前计划最近一次平台 AI 生成任务，可在抽屉关闭后继续轮询。 */
export function useAiGenerationJob(planId: string | null, enabled: boolean): AiGenerationJobController {
  const services = useOnlineServices();
  const [job, setJob] = useState<AiGenerationJob | null>(null);

  // 切换计划时清空上一计划的任务状态，避免跨计划显示提示。
  useEffect(() => {
    setJob(null);
  }, [planId]);

  // 进入工作区/恢复启用时发现仍在运行的任务（页面重新进入后可恢复）。
  useEffect(() => {
    if (!planId || !enabled) return undefined;
    const ai = services.ai;
    if (!ai || typeof ai.getActiveGeneration !== 'function') return undefined;
    let cancelled = false;
    const discover = async (): Promise<void> => {
      try {
        const active = await ai.getActiveGeneration(planId);
        if (cancelled || !active || active.plan_id !== planId || !isActiveAiGenerationJob(active)) {
          return;
        }
        setJob((prev) => (isActiveAiGenerationJob(prev) ? prev : active));
      } catch {
        // 恢复查询失败不阻塞工作区；后续重新进入或重新发起时可重试。
      }
    };
    void discover();
    return () => {
      cancelled = true;
    };
  }, [enabled, planId, services]);

  const activeJobId = job && isActiveAiGenerationJob(job) ? job.id : null;

  // 轮询进行中的任务；终态保留在 job 中供工作区常驻提示使用。
  useEffect(() => {
    if (!enabled || !planId || !activeJobId) return undefined;
    const ai = services.ai;
    if (!ai || typeof ai.getGeneration !== 'function') return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const next = await ai.getGeneration(activeJobId);
        if (stopped || next.plan_id !== planId) return;
        setJob(next);
        if (isActiveAiGenerationJob(next)) {
          timer = setTimeout(() => {
            void poll();
          }, 1000);
        }
      } catch (cause) {
        if (stopped) return;
        setJob((prev) =>
          prev && prev.id === activeJobId
            ? {
                ...prev,
                status: 'failed',
                error_code: prev.error_code ?? 'PROGRESS_READ_FAILED',
                error_message: cause instanceof Error ? cause.message : '读取生成进度失败',
              }
            : prev,
        );
      }
    };
    timer = setTimeout(() => {
      void poll();
    }, 800);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [activeJobId, enabled, planId, services]);

  const trackJob = useCallback((next: AiGenerationJob): void => {
    setJob(next);
  }, []);
  const dismissJob = useCallback((): void => {
    setJob(null);
  }, []);

  return { job, trackJob, dismissJob };
}
