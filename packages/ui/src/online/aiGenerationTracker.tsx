/**
 * 应用级 AI 生成任务跟踪与完成提醒。
 * ---------------------------------------------------------------
 * - 任务提交后由根级 Provider 持续轮询，切换 tab、离开计划或进入其他页面都不中断；
 * - 进行中的任务只在行程页 AI 入口/抽屉呈现，不再用横跨四个 tab 的顶部横幅；
 * - 成功/失败/取消后在页面底部悬浮提醒，成功带「查看草稿」，关闭或查看后移除；
 * - 不承诺 App 被杀后的系统通知；重新进入计划时通过 `getActiveGeneration` 接回仍在运行的任务；
 * - 切换账号（会话身份变化）时清空全部跟踪与提醒，避免旧账号任务串到新账号。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import Button from '@mui/material/Button';
import { useLocation, useNavigate } from 'react-router-dom';
import { useOnlineServices } from './services.js';
import { useSessionUserId } from './session.js';
import { FloatingNotice, FloatingNotices } from './components/FloatingNotice.js';
import { navigateWithReturn } from './lib/navigation.js';
import type { AiGenerationJob } from './types/ai.js';

/** 任务是否仍在服务端排队或运行。 */
export function isActiveAiGenerationJob(job: AiGenerationJob | null | undefined): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

/** 一条被应用级跟踪的任务。 */
export interface TrackedAiJob {
  readonly job: AiGenerationJob;
  readonly planId: string;
  readonly planTitle: string;
}

/** 应用级 AI 生成任务控制器。 */
export interface AiGenerationTracker {
  /** 全部跟踪中的任务（含刚结束、等待用户关闭提醒的任务）。 */
  jobs: readonly TrackedAiJob[];
  /** 某计划当前仍在排队/运行的任务（用于 AI 入口状态与抽屉进度）。 */
  activeJobForPlan: (planId: string) => AiGenerationJob | null;
  /** 某计划最近跟踪的任务（含已结束但尚未关闭的，用于抽屉展示最终状态）。 */
  jobForPlan: (planId: string) => AiGenerationJob | null;
  /** 提交生成任务后交给应用级跟踪。 */
  trackJob: (planId: string, planTitle: string, job: AiGenerationJob) => void;
  /** 进入计划时发现并接回仍在运行的任务。 */
  discoverActive: (planId: string, planTitle: string) => Promise<void>;
  /** 关闭提醒或已查看草稿后移除任务。 */
  dismissJob: (jobId: string) => void;
}

const AiGenerationContext = createContext<AiGenerationTracker | null>(null);

/** 组件级测试或独立挂载页面时没有根 Provider 的降级控制器：不跟踪、不提醒，不影响页面其它功能。 */
const NOOP_AI_TRACKER: AiGenerationTracker = {
  jobs: [],
  activeJobForPlan: () => null,
  jobForPlan: () => null,
  trackJob: () => undefined,
  discoverActive: async () => undefined,
  dismissJob: () => undefined,
};

/** 获取应用级 AI 任务控制器；正式应用由 OnlineApp 的 Provider 注入，独立挂载页面时回退为无操作控制器。 */
export function useAiGenerationTracker(): AiGenerationTracker {
  return useContext(AiGenerationContext) ?? NOOP_AI_TRACKER;
}

/** 应用级 AI 任务 Provider（挂在服务上下文内、路由之外）。 */
export function AiGenerationProvider({ children }: { children: ReactNode }): JSX.Element {
  const services = useOnlineServices();
  const userId = useSessionUserId();
  const [jobs, setJobs] = useState<readonly TrackedAiJob[]>([]);
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const discoveringRef = useRef(new Set<string>());

  // 切换账号/退出登录时清空：旧账号的任务和提醒不能留给新身份。
  useEffect(() => {
    setJobs([]);
    discoveringRef.current.clear();
  }, [userId]);

  const updateJob = useCallback((jobId: string, produce: (prev: AiGenerationJob) => AiGenerationJob): void => {
    setJobs((prev) =>
      prev.map((item) => (item.job.id === jobId ? { ...item, job: produce(item.job) } : item)),
    );
  }, []);

  const activeKey = jobs
    .filter((item) => isActiveAiGenerationJob(item.job))
    .map((item) => `${item.planId}\u0000${item.job.id}`)
    .join('\u0001');

  // 轮询所有仍在运行的任务：首次 800ms，之后每 1000ms；终态保留在列表中由悬浮提示展示。
  useEffect(() => {
    if (!activeKey) return undefined;
    const ai = services.ai;
    if (!ai || typeof ai.getGeneration !== 'function') return undefined;
    let stopped = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const entries = activeKey.split('\u0001').map((entry) => {
      const separator = entry.indexOf('\u0000');
      return { planId: entry.slice(0, separator), jobId: entry.slice(separator + 1) };
    });
    for (const { planId, jobId } of entries) {
      const poll = async (): Promise<void> => {
        try {
          const next = await ai.getGeneration(jobId);
          if (stopped || next.plan_id !== planId) return;
          updateJob(jobId, () => next);
          if (isActiveAiGenerationJob(next)) {
            timers.push(setTimeout(() => void poll(), 1000));
          }
        } catch (cause) {
          if (stopped) return;
          updateJob(jobId, (prev) => ({
            ...prev,
            status: 'failed',
            error_code: prev.error_code ?? 'PROGRESS_READ_FAILED',
            error_message: cause instanceof Error ? cause.message : '读取生成进度失败',
          }));
        }
      };
      timers.push(setTimeout(() => void poll(), 800));
    }
    return () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [activeKey, services, updateJob]);

  const trackJob = useCallback((planId: string, planTitle: string, job: AiGenerationJob): void => {
    setJobs((prev) => {
      const nextItem: TrackedAiJob = { job, planId, planTitle };
      const index = prev.findIndex((item) => item.job.id === job.id);
      if (index === -1) return [...prev, nextItem];
      return prev.map((item, itemIndex) => (itemIndex === index ? nextItem : item));
    });
  }, []);

  const discoverActive = useCallback(
    async (planId: string, planTitle: string): Promise<void> => {
      const ai = services.ai;
      if (!ai || typeof ai.getActiveGeneration !== 'function') return;
      const already = jobsRef.current.find(
        (item) => item.planId === planId && isActiveAiGenerationJob(item.job),
      );
      if (already) {
        if (planTitle && already.planTitle !== planTitle) {
          setJobs((prev) =>
            prev.map((item) => (item.job.id === already.job.id ? { ...item, planTitle } : item)),
          );
        }
        return;
      }
      if (discoveringRef.current.has(planId)) return;
      discoveringRef.current.add(planId);
      try {
        const active = await ai.getActiveGeneration(planId);
        if (!active || active.plan_id !== planId || !isActiveAiGenerationJob(active)) return;
        setJobs((prev) => {
          if (prev.some((item) => item.job.id === active.id)) return prev;
          return [...prev, { job: active, planId, planTitle }];
        });
      } catch {
        // 恢复查询失败不阻塞使用；重新进入计划或重新发起时可再次发现。
      } finally {
        discoveringRef.current.delete(planId);
      }
    },
    [services],
  );

  const dismissJob = useCallback((jobId: string): void => {
    setJobs((prev) => prev.filter((item) => item.job.id !== jobId));
  }, []);

  const activeJobForPlan = useCallback(
    (planId: string): AiGenerationJob | null => {
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const item = jobs[index];
        if (item && item.planId === planId && isActiveAiGenerationJob(item.job)) return item.job;
      }
      return null;
    },
    [jobs],
  );

  const jobForPlan = useCallback(
    (planId: string): AiGenerationJob | null => {
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const item = jobs[index];
        if (item && item.planId === planId) return item.job;
      }
      return null;
    },
    [jobs],
  );

  const value = useMemo<AiGenerationTracker>(
    () => ({ jobs, activeJobForPlan, jobForPlan, trackJob, discoverActive, dismissJob }),
    [jobs, activeJobForPlan, jobForPlan, trackJob, discoverActive, dismissJob],
  );
  return <AiGenerationContext.Provider value={value}>{children}</AiGenerationContext.Provider>;
}

/** 应用级 AI 任务完成/失败提醒层（挂在路由内，便于「查看草稿」跳转）。 */
export function AiGenerationNotices(): JSX.Element | null {
  const tracker = useContext(AiGenerationContext);
  const navigate = useNavigate();
  const location = useLocation();
  if (!tracker) return null;
  const terminal = tracker.jobs.filter((item) => !isActiveAiGenerationJob(item.job));
  if (terminal.length === 0) return null;
  return (
    <FloatingNotices testId="ai-job-notices">
      {terminal.map((item) => {
        const { job, planId, planTitle } = item;
        const prefix = planTitle ? `「${planTitle}」` : '';
        const succeeded = job.status === 'succeeded';
        const cancelled = job.status === 'cancelled';
        const message = succeeded
          ? `${prefix}AI 修改草稿已生成，可查看对比修改。`
          : cancelled
            ? `${prefix}AI 修改任务已取消：${job.error_message ?? '可重新发起'}`
            : `${prefix}AI 修改生成失败：${job.error_message ?? '请稍后重试'}`;
        const openDraft =
          succeeded && job.draft_id ? (
            <Button
              size="small"
              variant="contained"
              onClick={() => {
                tracker.dismissJob(job.id);
                navigateWithReturn(
                  navigate,
                  location,
                  `/plans/${encodeURIComponent(planId)}/drafts/${encodeURIComponent(job.draft_id as string)}`,
                );
              }}
              data-testid="ai-job-open-draft"
            >
              查看草稿
            </Button>
          ) : null;
        return (
          <FloatingNotice
            key={job.id}
            open
            tone={succeeded ? 'success' : cancelled ? 'warn' : 'danger'}
            autoHideMs={0}
            onClose={() => tracker.dismissJob(job.id)}
            action={openDraft}
            closeLabel="关闭 AI 任务提醒"
            closeTestId="ai-job-dismiss"
            testId="ai-job-notice"
          >
            {message}
          </FloatingNotice>
        );
      })}
    </FloatingNotices>
  );
}
