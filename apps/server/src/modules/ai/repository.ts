/**
 * AI 配置与生成任务仓储。
 *
 * 【方言中立】占位符统一 `?`，不访问驱动实现，不写方言分支。
 * 【密钥】这里只搬运密文与末四位提示，不接触明文。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 个人 AI 配置行。 */
export interface UserAiConfigRow extends Row {
  user_id: string;
  protocol: string;
  base_url: string;
  model: string;
  reasoning_effort: string;
  max_tokens_mode: string;
  max_tokens: number | null;
  timeout_mode: string;
  timeout_seconds: number | null;
  api_key_ciphertext: string;
  key_hint: string;
  last_tested_at: string | null;
  last_test_ok: number | null;
  last_test_code: string | null;
  created_at: string;
  updated_at: string;
}

/** 平台全局 AI 配置行。 */
export interface PlatformAiConfigRow extends Row {
  id: string;
  enabled: number;
  protocol: string;
  base_url: string;
  model: string;
  reasoning_effort: string;
  max_tokens_mode: string;
  max_tokens: number | null;
  timeout_mode: string;
  timeout_seconds: number | null;
  api_key_ciphertext: string;
  key_hint: string;
  daily_limit: number;
  max_concurrency: number;
  last_tested_at: string | null;
  last_test_ok: number | null;
  last_test_code: string | null;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/** 生成任务状态（`finalizing` 为内部保存草稿阶段，对外显示为生成中）。 */
export type AiJobStatus = 'queued' | 'running' | 'finalizing' | 'succeeded' | 'failed' | 'cancelled';

/** 生成任务行。 */
export interface AiJobRow extends Row {
  id: string;
  plan_id: string;
  user_id: string;
  source: string;
  protocol: string;
  base_url: string;
  model: string;
  request_json: string;
  status: string;
  draft_id: string | null;
  error_code: string | null;
  error_message: string | null;
  client_mutation_id: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** token 用量 JSON（成功或失败尝试累计）。 */
  usage_json?: string | null;
  /** 尝试记录 JSON 数组（每次调用耗时、错误码、用量）。 */
  attempts_json?: string | null;
}

/** 个人配置写入入参。 */
export interface UserAiConfigWrite {
  userId: string;
  protocol: string;
  baseUrl: string;
  model: string;
  reasoningEffort: string;
  maxTokensMode: string;
  maxTokens: number | null;
  timeoutMode: string;
  timeoutSeconds: number | null;
  apiKeyCiphertext: string;
  keyHint: string;
  createdAt: string;
  updatedAt: string;
}

/** 平台配置写入入参。 */
export interface PlatformAiConfigWrite {
  enabled: boolean;
  protocol: string;
  baseUrl: string;
  model: string;
  reasoningEffort: string;
  maxTokensMode: string;
  maxTokens: number | null;
  timeoutMode: string;
  timeoutSeconds: number | null;
  apiKeyCiphertext: string;
  keyHint: string;
  dailyLimit: number;
  maxConcurrency: number;
  updatedAt: string;
  updatedBy: string;
  createdAt: string;
}

/** 任务写入入参。 */
export interface AiJobCreate {
  id: string;
  planId: string;
  userId: string;
  source: string;
  protocol: string;
  baseUrl: string;
  model: string;
  requestJson: string;
  clientMutationId: string;
  createdAt: string;
}

/** 平台配置单例主键。 */
export const PLATFORM_AI_CONFIG_ID = 'global';

/** AI 仓储。 */
export class AiRepository {
  constructor(private readonly db: Database) {}

  /* ── 个人配置 ─────────────────────────────────────────── */

  async getUserConfig(userId: string): Promise<UserAiConfigRow | undefined> {
    const { rows } = await this.db.query<UserAiConfigRow>('SELECT * FROM user_ai_configs WHERE user_id = ?', [
      userId,
    ]);
    return rows[0];
  }

  async upsertUserConfig(input: UserAiConfigWrite): Promise<void> {
    await this.db.exec(
      `INSERT INTO user_ai_configs
         (user_id, protocol, base_url, model, reasoning_effort, max_tokens_mode, max_tokens, timeout_mode, timeout_seconds, api_key_ciphertext, key_hint,
          last_tested_at, last_test_ok, last_test_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         protocol = excluded.protocol,
         base_url = excluded.base_url,
         model = excluded.model,
         reasoning_effort = excluded.reasoning_effort,
         max_tokens_mode = excluded.max_tokens_mode,
         max_tokens = excluded.max_tokens,
         timeout_mode = excluded.timeout_mode,
         timeout_seconds = excluded.timeout_seconds,
         api_key_ciphertext = excluded.api_key_ciphertext,
         key_hint = excluded.key_hint,
         last_tested_at = NULL,
         last_test_ok = NULL,
         last_test_code = NULL,
         updated_at = excluded.updated_at`,
      [
        input.userId,
        input.protocol,
        input.baseUrl,
        input.model,
        input.reasoningEffort,
        input.maxTokensMode,
        input.maxTokens,
        input.timeoutMode,
        input.timeoutSeconds,
        input.apiKeyCiphertext,
        input.keyHint,
        input.createdAt,
        input.updatedAt,
      ],
    );
  }

  async deleteUserConfig(userId: string): Promise<void> {
    await this.db.exec('DELETE FROM user_ai_configs WHERE user_id = ?', [userId]);
  }

  async updateUserTest(userId: string, ok: boolean, code: string | null, testedAt: string): Promise<void> {
    await this.db.exec(
      'UPDATE user_ai_configs SET last_tested_at = ?, last_test_ok = ?, last_test_code = ? WHERE user_id = ?',
      [testedAt, ok ? 1 : 0, code, userId],
    );
  }

  /* ── 平台全局配置 ─────────────────────────────────────── */

  async getPlatformConfig(): Promise<PlatformAiConfigRow | undefined> {
    const { rows } = await this.db.query<PlatformAiConfigRow>('SELECT * FROM platform_ai_config WHERE id = ?', [
      PLATFORM_AI_CONFIG_ID,
    ]);
    return rows[0];
  }

  async upsertPlatformConfig(input: PlatformAiConfigWrite): Promise<void> {
    await this.db.exec(
      `INSERT INTO platform_ai_config
         (id, enabled, protocol, base_url, model, reasoning_effort, max_tokens_mode, max_tokens, timeout_mode, timeout_seconds, api_key_ciphertext, key_hint,
          daily_limit, max_concurrency, last_tested_at, last_test_ok, last_test_code,
          created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         enabled = excluded.enabled,
         protocol = excluded.protocol,
         base_url = excluded.base_url,
         model = excluded.model,
         reasoning_effort = excluded.reasoning_effort,
         max_tokens_mode = excluded.max_tokens_mode,
         max_tokens = excluded.max_tokens,
         timeout_mode = excluded.timeout_mode,
         timeout_seconds = excluded.timeout_seconds,
         api_key_ciphertext = excluded.api_key_ciphertext,
         key_hint = excluded.key_hint,
         daily_limit = excluded.daily_limit,
         max_concurrency = excluded.max_concurrency,
         last_tested_at = NULL,
         last_test_ok = NULL,
         last_test_code = NULL,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [
        PLATFORM_AI_CONFIG_ID,
        input.enabled ? 1 : 0,
        input.protocol,
        input.baseUrl,
        input.model,
        input.reasoningEffort,
        input.maxTokensMode,
        input.maxTokens,
        input.timeoutMode,
        input.timeoutSeconds,
        input.apiKeyCiphertext,
        input.keyHint,
        input.dailyLimit,
        input.maxConcurrency,
        input.createdAt,
        input.updatedAt,
        input.updatedBy,
      ],
    );
  }

  async deletePlatformConfig(): Promise<void> {
    await this.db.exec('DELETE FROM platform_ai_config WHERE id = ?', [PLATFORM_AI_CONFIG_ID]);
  }

  async updatePlatformTest(ok: boolean, code: string | null, testedAt: string): Promise<void> {
    await this.db.exec(
      'UPDATE platform_ai_config SET last_tested_at = ?, last_test_ok = ?, last_test_code = ? WHERE id = ?',
      [testedAt, ok ? 1 : 0, code, PLATFORM_AI_CONFIG_ID],
    );
  }

  /* ── 生成任务 ─────────────────────────────────────────── */

  async createJob(input: AiJobCreate): Promise<void> {
    await this.db.exec(
      `INSERT INTO ai_generation_jobs
         (id, plan_id, user_id, source, protocol, base_url, model, request_json, status,
          draft_id, error_code, error_message, client_mutation_id, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?, NULL, NULL)`,
      [
        input.id,
        input.planId,
        input.userId,
        input.source,
        input.protocol,
        input.baseUrl,
        input.model,
        input.requestJson,
        input.clientMutationId,
        input.createdAt,
      ],
    );
  }

  async findJobById(jobId: string): Promise<AiJobRow | undefined> {
    const { rows } = await this.db.query<AiJobRow>('SELECT * FROM ai_generation_jobs WHERE id = ?', [jobId]);
    return rows[0];
  }

  async findJobByMutation(userId: string, clientMutationId: string): Promise<AiJobRow | undefined> {
    const { rows } = await this.db.query<AiJobRow>(
      'SELECT * FROM ai_generation_jobs WHERE user_id = ? AND client_mutation_id = ?',
      [userId, clientMutationId],
    );
    return rows[0];
  }

  /** 某用户在某计划上进行中的任务（排队、执行或收尾）。 */
  async findActiveJob(userId: string, planId: string): Promise<AiJobRow | undefined> {
    const { rows } = await this.db.query<AiJobRow>(
      `SELECT * FROM ai_generation_jobs
        WHERE user_id = ? AND plan_id = ? AND status IN ('queued', 'running', 'finalizing')
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [userId, planId],
    );
    return rows[0];
  }

  /** 某用户某来源正在占用并发槽的任务数（排队中的提交同样计入，避免连续点击绕过并发限制）。 */
  async countActiveJobs(userId: string, source: string): Promise<number> {
    const { rows } = await this.db.query<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM ai_generation_jobs
        WHERE user_id = ? AND source = ? AND status IN ('queued', 'running', 'finalizing')`,
      [userId, source],
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** 某用户从某时刻起提交的平台任务数（提交即计入，失败也计入）。 */
  async countPlatformJobsSince(userId: string, sinceIso: string): Promise<number> {
    const { rows } = await this.db.query<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM ai_generation_jobs
        WHERE user_id = ? AND source = 'platform' AND created_at >= ?`,
      [userId, sinceIso],
    );
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * 认领下一条可执行任务：同一用户同一来源的活跃任务数未达到上限。
   *
   * @param maxPlatformConcurrency 平台来源的单用户并发上限。
   * @param startedAt 开始时间。
   */
  async claimNextQueued(maxPlatformConcurrency: number, startedAt: string): Promise<AiJobRow | undefined> {
    const { rows } = await this.db.query<AiJobRow>(
      `SELECT j.* FROM ai_generation_jobs j
        WHERE j.status = 'queued'
          AND (SELECT COUNT(*) FROM ai_generation_jobs r
                WHERE r.user_id = j.user_id AND r.source = j.source
                  AND r.status IN ('running', 'finalizing'))
              < CASE WHEN j.source = 'platform' THEN ? ELSE 1 END
        ORDER BY j.created_at ASC, j.id ASC
        LIMIT 1`,
      [Math.max(1, maxPlatformConcurrency)],
    );
    const job = rows[0];
    if (!job) return undefined;
    const changed = await this.db.exec(
      "UPDATE ai_generation_jobs SET status = 'running', started_at = ?, error_code = NULL, error_message = NULL WHERE id = ? AND status = 'queued'",
      [startedAt, job.id],
    );
    if (changed !== 1) return undefined;
    return { ...job, status: 'running', started_at: startedAt };
  }

  /** 把运行中的任务原子切换到保存草稿阶段；被取消时返回 false。 */
  async markFinalizing(jobId: string): Promise<boolean> {
    const changed = await this.db.exec(
      "UPDATE ai_generation_jobs SET status = 'finalizing' WHERE id = ? AND status = 'running'",
      [jobId],
    );
    return changed === 1;
  }

  async markSucceeded(jobId: string, draftId: string, finishedAt: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE ai_generation_jobs
          SET status = 'succeeded', draft_id = ?, error_code = NULL, error_message = NULL, finished_at = ?
        WHERE id = ? AND status = 'finalizing'`,
      [draftId, finishedAt, jobId],
    );
    return changed === 1;
  }

  /** 记录 token 用量与尝试明细（不改变任务状态，任何状态都可写）。 */
  async recordTelemetry(jobId: string, usageJson: string | null, attemptsJson: string | null): Promise<void> {
    await this.db.exec('UPDATE ai_generation_jobs SET usage_json = ?, attempts_json = ? WHERE id = ?', [
      usageJson,
      attemptsJson,
      jobId,
    ]);
  }

  /** 运行 / 保存阶段失败：只改仍在进行的任务，已被取消的任务保持取消。 */
  async markFailed(jobId: string, code: string, message: string, finishedAt: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE ai_generation_jobs
          SET status = 'failed', error_code = ?, error_message = ?, finished_at = ?
        WHERE id = ? AND status IN ('running', 'finalizing')`,
      [code, message, finishedAt, jobId],
    );
    return changed === 1;
  }

  /** 取消排队 / 运行中的任务；返回受影响行数。 */
  async cancelJob(jobId: string, userId: string, finishedAt: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE ai_generation_jobs
          SET status = 'cancelled', finished_at = ?, error_code = NULL, error_message = NULL
        WHERE id = ? AND user_id = ? AND status IN ('queued', 'running')`,
      [finishedAt, jobId, userId],
    );
    return changed === 1;
  }

  /** 进程重启：上次停在运行 / 保存阶段的任务无法续跑，标记失败；排队任务保留。 */
  async failInterrupted(finishedAt: string): Promise<number> {
    return this.db.exec(
      `UPDATE ai_generation_jobs
          SET status = 'failed', error_code = 'AI_INTERRUPTED', error_message = ?, finished_at = ?
        WHERE status IN ('running', 'finalizing')`,
      ['服务重启导致生成中断，请重新发起', finishedAt],
    );
  }
}
