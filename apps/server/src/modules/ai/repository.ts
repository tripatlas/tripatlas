/**
 * AI 配置与生成任务仓储。
 *
 * 【方言中立】占位符统一 `?`，不访问驱动实现，不写方言分支。
 * 【密钥】这里只搬运密文与末四位提示，不接触明文。
 * 【多组配置】个人 / 平台配置按 id 存储；同一范围最多一条启用项，
 * 由服务层事务内「先清空再启用」并配合数据库部分唯一索引保证。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 个人 AI 配置行。 */
export interface UserAiConfigRow extends Row {
  id: string;
  user_id: string;
  name: string;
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
  last_tested_at: string | null;
  last_test_ok: number | null;
  last_test_code: string | null;
  created_at: string;
  updated_at: string;
}

/** 平台 AI 配置行（每日次数与并发上限在 PlatformAiSettingsRow）。 */
export interface PlatformAiConfigRow extends Row {
  id: string;
  name: string;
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
  last_tested_at: string | null;
  last_test_ok: number | null;
  last_test_code: string | null;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/** 平台全局 AI 配额设置行。 */
export interface PlatformAiSettingsRow extends Row {
  id: string;
  daily_limit: number;
  max_concurrency: number;
  geocode_during_generation: number;
  updated_at: string | null;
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
  /** 任务提交时对应的配置项 id；迁移前的历史任务可能为 null。 */
  config_id: string | null;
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

/** 配置项公共写入字段。 */
export interface AiConfigProfileFields {
  name: string;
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
  updatedAt: string;
}

/** 个人配置新建入参（新配置默认不启用）。 */
export interface UserAiConfigCreate extends AiConfigProfileFields {
  id: string;
  userId: string;
  createdAt: string;
}

/** 平台配置新建入参（新配置默认不启用）。 */
export interface PlatformAiConfigCreate extends AiConfigProfileFields {
  id: string;
  createdAt: string;
  updatedBy: string;
}

/** 平台全局配额写入入参。 */
export interface PlatformAiSettingsWrite {
  dailyLimit: number;
  maxConcurrency: number;
  geocodeDuringGeneration: boolean;
  updatedAt: string;
  updatedBy: string;
}

/** 任务写入入参。 */
export interface AiJobCreate {
  id: string;
  planId: string;
  userId: string;
  source: string;
  configId: string | null;
  protocol: string;
  baseUrl: string;
  model: string;
  requestJson: string;
  clientMutationId: string;
  createdAt: string;
}

/** 平台全局配额单例主键。 */
export const PLATFORM_AI_SETTINGS_ID = 'global';

/** AI 仓储。 */
export class AiRepository {
  constructor(private readonly db: Database) {}

  /* ── 个人配置 ─────────────────────────────────────────── */

  async listUserConfigs(userId: string): Promise<UserAiConfigRow[]> {
    const { rows } = await this.db.query<UserAiConfigRow>(
      'SELECT * FROM user_ai_configs WHERE user_id = ? ORDER BY created_at ASC, id ASC',
      [userId],
    );
    return rows;
  }

  async getUserConfigById(userId: string, id: string): Promise<UserAiConfigRow | undefined> {
    const { rows } = await this.db.query<UserAiConfigRow>(
      'SELECT * FROM user_ai_configs WHERE user_id = ? AND id = ?',
      [userId, id],
    );
    return rows[0];
  }

  /** 当前启用项；没有启用项时返回 undefined。 */
  async getUserConfig(userId: string): Promise<UserAiConfigRow | undefined> {
    const { rows } = await this.db.query<UserAiConfigRow>(
      'SELECT * FROM user_ai_configs WHERE user_id = ? AND enabled = 1',
      [userId],
    );
    return rows[0];
  }

  async createUserConfig(input: UserAiConfigCreate): Promise<void> {
    await this.db.exec(
      `INSERT INTO user_ai_configs (id, user_id, name, enabled,
         protocol, base_url, model, reasoning_effort, max_tokens_mode,
         max_tokens, timeout_mode, timeout_seconds, api_key_ciphertext,
         key_hint, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?)
      `,
      [
        input.id, input.userId, input.name, input.protocol, input.baseUrl, input.model,
        input.reasoningEffort, input.maxTokensMode, input.maxTokens,
        input.timeoutMode, input.timeoutSeconds, input.apiKeyCiphertext,
        input.keyHint, input.createdAt, input.updatedAt,
      ],
    );
  }

  async updateUserConfig(userId: string, id: string, input: AiConfigProfileFields): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE user_ai_configs SET name = ?, protocol = ?, base_url = ?, model = ?,
         reasoning_effort = ?, max_tokens_mode = ?, max_tokens = ?, timeout_mode = ?,
         timeout_seconds = ?, api_key_ciphertext = ?, key_hint = ?,
         last_tested_at = NULL, last_test_ok = NULL, last_test_code = NULL, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      [
        input.name, input.protocol, input.baseUrl, input.model,
        input.reasoningEffort, input.maxTokensMode, input.maxTokens,
        input.timeoutMode, input.timeoutSeconds, input.apiKeyCiphertext,
        input.keyHint, input.updatedAt, userId, id,
      ],
    );
    return changed === 1;
  }

  async deleteUserConfigById(userId: string, id: string): Promise<boolean> {
    const changed = await this.db.exec('DELETE FROM user_ai_configs WHERE user_id = ? AND id = ?', [userId, id]);
    return changed === 1;
  }

  async clearEnabledUserConfigs(userId: string): Promise<void> {
    await this.db.exec('UPDATE user_ai_configs SET enabled = 0 WHERE user_id = ? AND enabled = 1', [userId]);
  }

  async setUserConfigEnabled(userId: string, id: string, enabled: boolean): Promise<boolean> {
    const changed = await this.db.exec('UPDATE user_ai_configs SET enabled = ? WHERE user_id = ? AND id = ?', [
      enabled ? 1 : 0,
      userId,
      id,
    ]);
    return changed === 1;
  }

  async updateUserTest(userId: string, id: string, ok: boolean, code: string | null, testedAt: string): Promise<void> {
    await this.db.exec(
      'UPDATE user_ai_configs SET last_tested_at = ?, last_test_ok = ?, last_test_code = ? WHERE user_id = ? AND id = ?',
      [testedAt, ok ? 1 : 0, code, userId, id],
    );
  }

  /* ── 平台全局配置 ─────────────────────────────────────── */

  async listPlatformConfigs(): Promise<PlatformAiConfigRow[]> {
    const { rows } = await this.db.query<PlatformAiConfigRow>(
      'SELECT * FROM platform_ai_config ORDER BY created_at ASC, id ASC',
    );
    return rows;
  }

  async getPlatformConfigById(id: string): Promise<PlatformAiConfigRow | undefined> {
    const { rows } = await this.db.query<PlatformAiConfigRow>('SELECT * FROM platform_ai_config WHERE id = ?', [id]);
    return rows[0];
  }

  async getPlatformConfig(): Promise<PlatformAiConfigRow | undefined> {
    const { rows } = await this.db.query<PlatformAiConfigRow>('SELECT * FROM platform_ai_config WHERE enabled = 1');
    return rows[0];
  }

  async createPlatformConfig(input: PlatformAiConfigCreate): Promise<void> {
    await this.db.exec(
      `INSERT INTO platform_ai_config
         (id, name, enabled, protocol, base_url, model, reasoning_effort,
          max_tokens_mode, max_tokens, timeout_mode, timeout_seconds,
          api_key_ciphertext, key_hint, created_at, updated_at, updated_by)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        input.id, input.name, input.protocol, input.baseUrl, input.model,
        input.reasoningEffort, input.maxTokensMode, input.maxTokens,
        input.timeoutMode, input.timeoutSeconds, input.apiKeyCiphertext,
        input.keyHint, input.createdAt, input.updatedAt, input.updatedBy,
      ],
    );
  }

  async updatePlatformConfig(id: string, input: AiConfigProfileFields, updatedBy: string): Promise<boolean> {
    const changed = await this.db.exec(
      `UPDATE platform_ai_config SET name = ?, protocol = ?, base_url = ?, model = ?,
         reasoning_effort = ?, max_tokens_mode = ?, max_tokens = ?, timeout_mode = ?,
         timeout_seconds = ?, api_key_ciphertext = ?, key_hint = ?,
         last_tested_at = NULL, last_test_ok = NULL, last_test_code = NULL, updated_at = ?, updated_by = ?
       WHERE id = ?`,
      [
        input.name, input.protocol, input.baseUrl, input.model,
        input.reasoningEffort, input.maxTokensMode, input.maxTokens,
        input.timeoutMode, input.timeoutSeconds, input.apiKeyCiphertext,
        input.keyHint, input.updatedAt, updatedBy, id,
      ],
    );
    return changed === 1;
  }

  async deletePlatformConfigById(id: string): Promise<boolean> {
    const changed = await this.db.exec('DELETE FROM platform_ai_config WHERE id = ?', [id]);
    return changed === 1;
  }

  async clearEnabledPlatformConfigs(): Promise<void> {
    await this.db.exec('UPDATE platform_ai_config SET enabled = 0 WHERE enabled = 1');
  }

  async setPlatformConfigEnabled(id: string, enabled: boolean): Promise<boolean> {
    const changed = await this.db.exec('UPDATE platform_ai_config SET enabled = ? WHERE id = ?', [
      enabled ? 1 : 0,
      id,
    ]);
    return changed === 1;
  }

  async updatePlatformTest(id: string, ok: boolean, code: string | null, testedAt: string): Promise<void> {
    await this.db.exec(
      'UPDATE platform_ai_config SET last_tested_at = ?, last_test_ok = ?, last_test_code = ? WHERE id = ?',
      [testedAt, ok ? 1 : 0, code, id],
    );
  }

  async getPlatformSettings(): Promise<PlatformAiSettingsRow | undefined> {
    const { rows } = await this.db.query<PlatformAiSettingsRow>('SELECT * FROM platform_ai_settings WHERE id = ?', [
      PLATFORM_AI_SETTINGS_ID,
    ]);
    return rows[0];
  }

  async upsertPlatformSettings(input: PlatformAiSettingsWrite): Promise<void> {
    await this.db.exec(
      `INSERT INTO platform_ai_settings (id, daily_limit, max_concurrency, geocode_during_generation, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET daily_limit = excluded.daily_limit,
         max_concurrency = excluded.max_concurrency,
         geocode_during_generation = excluded.geocode_during_generation,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [
        PLATFORM_AI_SETTINGS_ID,
        input.dailyLimit,
        input.maxConcurrency,
        input.geocodeDuringGeneration ? 1 : 0,
        input.updatedAt,
        input.updatedBy,
      ],
    );
  }

  /* ── 生成任务 ─────────────────────────────────────────── */

  async createJob(input: AiJobCreate): Promise<void> {
    await this.db.exec(
      `INSERT INTO ai_generation_jobs
         (id, plan_id, user_id, source, config_id, protocol, base_url, model, request_json, status,
          draft_id, error_code, error_message, client_mutation_id, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?, NULL, NULL)`,
      [
        input.id,
        input.planId,
        input.userId,
        input.source,
        input.configId,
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

  /** 引用某配置项且尚未结束（排队、执行或收尾）的任务数；用于阻止删除使用中的配置。 */
  async countActiveJobsByConfig(configId: string): Promise<number> {
    const { rows } = await this.db.query<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM ai_generation_jobs
        WHERE config_id = ? AND status IN ('queued', 'running', 'finalizing')`,
      [configId],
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
