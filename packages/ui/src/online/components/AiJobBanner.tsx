/**
 * 工作区级 AI 修改任务常驻提示：运行中可打开进度，完成后可查看草稿，不自动跳转。
 */
import Button from '@mui/material/Button';
import type { AiGenerationJob } from '../types/ai.js';

export interface AiJobBannerProps {
  job: AiGenerationJob;
  /** 运行中任务：打开“和 AI 改”抽屉查看进度。 */
  onOpenDrawer?: () => void;
  /** 已完成任务：进入生成的草稿对比修改。 */
  onOpenDraft?: (draftId: string) => void;
  /** 关闭已完成/失败任务提示。 */
  onDismiss?: () => void;
}

/** 计划工作区顶部常驻提示条。 */
export function AiJobBanner({ job, onOpenDrawer, onOpenDraft, onDismiss }: AiJobBannerProps): JSX.Element {
  const active = job.status === 'queued' || job.status === 'running';
  const failed = job.status === 'failed' || job.status === 'cancelled';
  let message: string;
  if (job.status === 'queued') {
    message = 'AI 修改任务已提交，排队中…';
  } else if (job.status === 'running') {
    message = 'AI 正在生成修改草稿，请稍候…';
  } else if (job.status === 'succeeded') {
    message = 'AI 修改草稿已生成，可查看对比修改。';
  } else if (job.status === 'cancelled') {
    message = `AI 修改任务已取消：${job.error_message ?? '可重新发起'}`;
  } else {
    message = `AI 修改生成失败：${job.error_message ?? '请稍后重试'}`;
  }

  return (
    <div
      className={`ta-notice${failed ? ' ta-notice--danger' : ''} ta-notice--stack`}
      role={failed ? 'alert' : 'status'}
      data-testid="ai-job-banner"
    >
      <div className="ta-notice__body">
        <div>{message}</div>
        <div className="ta-notice__actions">
          {active && onOpenDrawer ? (
            <Button size="small" variant="outlined" onClick={onOpenDrawer} data-testid="ai-job-open-drawer">
              查看进度
            </Button>
          ) : null}
          {job.status === 'succeeded' && job.draft_id && onOpenDraft ? (
            <Button
              size="small"
              variant="contained"
              onClick={() => onOpenDraft(job.draft_id as string)}
              data-testid="ai-job-open-draft"
            >
              查看草稿
            </Button>
          ) : null}
          {!active && onDismiss ? (
            <Button size="small" onClick={onDismiss} data-testid="ai-job-dismiss">
              关闭
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
