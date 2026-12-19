/**
 * 回收站自动过期定时清扫。
 *
 * 服务端进程内按 `RECYCLE_BIN_SWEEP_INTERVAL_MS`（默认 1 小时，0 禁用）触发
 * `sweepExpiredRecycleBin`；同一时刻只允许一次清扫在途，定时器 `unref()` 不阻塞
 * 进程退出，停机时显式 `stop()`。
 */
import type { Logger } from '../../logger.js';
import {
  sweepExpiredRecycleBin,
  type RecycleBinSweepDeps,
  type RecycleBinSweepReport,
} from './recycleBin.js';

/** 调度器选项。 */
export interface RecycleBinSchedulerOptions {
  /** 覆盖清扫间隔（毫秒）；缺省使用配置。 */
  intervalMs?: number;
  /** 启动后是否立即异步执行一次（仅在启用定时器时生效）。 */
  runOnStart?: boolean;
}

/** 调度器句柄。 */
export interface RecycleBinScheduler {
  /** 立即执行一次清扫（已有清扫在途或已停止时返回 null）。 */
  runOnce(): Promise<RecycleBinSweepReport | null>;
  /** 停止后续定时触发并清除定时器。 */
  stop(): void;
}

/** 错误对象到安全错误码的映射（日志不输出可能含内容的原始错误消息）。 */
function errorCode(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  return 'unknown';
}

/** 启动回收站过期定时清扫。 */
export function startRecycleBinScheduler(
  deps: RecycleBinSweepDeps & { logger: Logger },
  options: RecycleBinSchedulerOptions = {},
): RecycleBinScheduler {
  const intervalMs = options.intervalMs ?? deps.config.recycleBinSweepIntervalMs;
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const runOnce = async (): Promise<RecycleBinSweepReport | null> => {
    if (stopped || running) return null;
    running = true;
    try {
      const report = await sweepExpiredRecycleBin(deps);
      if (report.scanned > 0) {
        deps.logger.info('plan.recycle_bin_sweep_completed', {
          scanned: report.scanned,
          purged: report.purged,
          skipped: report.skipped,
          failed: report.failed,
        });
      }
      return report;
    } catch (error) {
      deps.logger.error('plan.recycle_bin_sweep_failed', { code: errorCode(error) });
      return null;
    } finally {
      running = false;
    }
  };

  if (intervalMs > 0) {
    timer = setInterval(() => {
      void runOnce();
    }, intervalMs);
    timer.unref?.();
    if (options.runOnStart) void runOnce();
  }

  return {
    runOnce,
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
