/**
 * 分享域服务（ +）。
 *
 * 【物理隔离】本模块**只**依赖 `modules/share/repository`（分享域专属只读仓储），
 * 对其它模块**零 import** —— 于是 `modules/share/**` 在模块图上与记账域 / 成员域完全不相连。
 */
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  ipPrefix,
  newShareToken,
  newToken,
  sha256,
  verifyPassword,
} from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hashShareToken } from '../../lib/shareTokens.js';
import { findIdempotentEntry, recordIdempotentResult } from '../../lib/idempotency.js';
import { TtlCache, SHARE_CACHE_PREFIX } from '../../lib/cache.js';
import type { Phase } from '@tripatlas/core';
import { computePlanShareCacheTag } from '@tripatlas/sync';
import type { Database } from '../../db/driver/types.js';
import type { Logger } from '../../logger.js';
import { buildPublicPlanDTO, type PublicPlanDTO } from './publicDto.js';
import { ShareRepository, type ShareLinkRow } from './repository.js';

/** 分享服务依赖（**不包含**成员域 / 记账域依赖）。 */
export interface ShareServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 分享域仓储。 */
  share: ShareRepository;
  /** 日志器。 */
  logger: Logger;
  /** 分享页缓存。 */
  cache: TtlCache;
  /** 应用密钥（解密分享令牌密文；与 JWT_SECRET 独立）。 */
  tokenSecret: string;
  /** 分享令牌哈希盐（缺省时退化为旧版裸 sha256，仅测试/兼容用）。 */
  shareTokenSalt?: string;
  /** 允许的密码错误次数（默认 3）。 */
  maxPasswordErrors?: number;
  /** 密码锁定时长（毫秒，默认 30 分钟）。 */
  passwordLockMs?: number;
  /** 默认有效期（天，默认 7）。 */
  defaultDays?: number;
}

/** 分享链接元信息（令牌仅返回给有 `share:manage` 能力的成员）。 */
export interface ShareLinkMeta {
  id: string;
  plan_id: string;
  /** 明文令牌；未存密文的链接为 null（需重新创建）。 */
  token: string | null;
  include_budget: boolean;
  show_members: boolean;
  include_notes: boolean;
  expires_at: string | null;
  has_password: boolean;
  max_views: number | null;
  view_count: number;
  revoked: boolean;
  created_at: string;
  revoked_at: string | null;
  /** 快照语义：`latest`（跟随最新）/ `frozen`（冻结创建时刻的版本）。 */
  mode: ShareMode;
  /** 冻结的版本 id（`mode = 'latest'` 时为 null）。 */
  frozen_version_id: string | null;
  /** 分享页是否显示地图。 */
  show_map: boolean;
}

/** 分享链接的快照语义。 */
export type ShareMode = 'latest' | 'frozen';

/** 创建分享链接的入参。 */
export interface CreateShareLinkInput {
  include_budget?: boolean;
  show_members?: boolean;
  include_notes?: boolean;
  expires_at?: string | null;
  expires_in_days?: 1 | 7 | 30;
  password?: string | null;
  max_views?: number | null;
  client_mutation_id?: string;
  /** 快照语义（缺省 `latest`，即跟随最新）。 */
  mode?: ShareMode;
  /** 分享页是否显示地图（缺省 true）。 */
  show_map?: boolean;
}

/** 创建分享链接的结果。 */
export interface CreatedShareLink {
  id: string;
  /** 明文 token —— **仅在此处返回一次**。 */
  token: string;
  url: string;
  expires_at: string | null;
}

/** 行 → 元信息。 */
function decryptTokenOrNull(ciphertext: string | null, tokenSecret: string, logger: Logger): string | null {
  if (!ciphertext) return null;
  try {
    return decryptSecret(ciphertext, tokenSecret);
  } catch {
    logger.warn?.('share.token_decrypt_failed', { reason: 'secret_key_changed' });
    return null;
  }
}

function toMeta(row: ShareLinkRow, tokenSecret: string, logger: Logger): ShareLinkMeta {
  return {
    id: row.id,
    plan_id: row.plan_id,
    token: decryptTokenOrNull(row.token_ciphertext, tokenSecret, logger),
    include_budget: row.include_budget === 1,
    show_members: row.show_members === 1,
    include_notes: row.include_notes === 1,
    expires_at: row.expires_at,
    has_password: Boolean(row.password_hash),
    max_views: row.max_views,
    view_count: row.view_count,
    revoked: row.revoked === 1,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    // 存量链接（迁移前创建）由列默认值补齐为 `latest` / 显示地图 —— 语义不变。
    mode: row.mode === 'frozen' ? 'frozen' : 'latest',
    frozen_version_id: row.frozen_version_id ?? null,
    show_map: row.show_map !== 0,
  };
}

/**
 * 创建分享链接。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param createdBy 创建者成员 id。
 * @param input 入参。
 */
export async function createShareLink(
  deps: ShareServiceDeps,
  planId: string,
  createdBy: string,
  input: CreateShareLinkInput,
): Promise<CreatedShareLink> {
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (!/^\d{4,6}$/.test(input.password)) {
      throw AppError.validation({ fields: { password: '密码必须是 4–6 位数字' } }, '分享密码格式不正确');
    }
  }

  const token = newShareToken();
  const id = newId('share');
  const createdAt = nowIso();
  const days = input.expires_in_days ?? deps.defaultDays ?? 7;
  const expiresAt =
    input.expires_at === null
      ? null
      : input.expires_at ??
        new Date(Date.now() + days * 86_400_000).toISOString();

  /**
   * 冻结语义：把**创建时刻当前生效**的版本 id 固化下来。
   *
   * 计划此刻还没有任何行程版本时写 null —— 读取侧按「没有可显示的版本」处理，
   * 与「跟随最新」在空行程时的表现一致（都是空行程），不会报错也不会回退到最新。
   */
  const mode: ShareMode = input.mode === 'frozen' ? 'frozen' : 'latest';
  let frozenVersionId: string | null = null;
  if (mode === 'frozen') {
    const active = await deps.share.findActiveItinerary(planId);
    frozenVersionId = active?.id ?? null;
  }

  const tokenCiphertext = encryptSecret(token, deps.tokenSecret);
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  const insertLink = async (db: Database): Promise<void> => {
    await new ShareRepository(db).create({
      id,
      planId,
      tokenHash: hashShareToken(token, deps.shareTokenSalt),
      tokenCiphertext,
      createdBy,
      includeBudget: input.include_budget ?? true,
      showMembers: input.show_members ?? false,
      includeNotes: input.include_notes ?? true,
      expiresAt,
      passwordHash,
      maxViews: input.max_views ?? null,
      createdAt,
      mode,
      frozenVersionId,
      showMap: input.show_map ?? true,
    });
    if (input.client_mutation_id) {
      await recordIdempotentResult(db, input.client_mutation_id, createdBy, planId, id);
    }
  };

  if (!input.client_mutation_id) {
    await insertLink(deps.db);
  } else {
    const existing = await findIdempotentEntry(deps.db, input.client_mutation_id);
    if (existing) return resolveIdempotentShareLink(deps, planId, createdBy, existing);
    try {
      await deps.db.transaction(async (tx) => {
        await insertLink(tx as unknown as Database);
      });
    } catch (error) {
      const raced = await findIdempotentEntry(deps.db, input.client_mutation_id!);
      if (raced) return resolveIdempotentShareLink(deps, planId, createdBy, raced);
      throw error;
    }
  }

  return { id, token, url: `/s/${token}`, expires_at: expiresAt };
}

async function resolveIdempotentShareLink(
  deps: ShareServiceDeps,
  planId: string,
  createdBy: string,
  entry: { userId: string; resultId: string | null },
): Promise<CreatedShareLink> {
  if (entry.userId !== createdBy) {
    throw AppError.conflict({ reason: 'idempotency_key_owned_by_another_user' }, '幂等键已被其他账号占用');
  }
  if (!entry.resultId) throw AppError.conflict({ reason: 'idempotency_in_progress' }, '相同请求正在处理中');
  const row = await deps.share.findByPlanAndId(planId, entry.resultId);
  if (!row) throw AppError.conflict({ reason: 'idempotency_key_reused' }, '幂等键已用于其他操作');
  const token = decryptTokenOrNull(row.token_ciphertext, deps.tokenSecret, deps.logger);
  if (!token) {
    throw AppError.conflict({ reason: 'share_token_unrecoverable' }, '原分享链接令牌无法恢复，请重新创建');
  }
  return { id: row.id, token, url: `/s/${token}`, expires_at: row.expires_at };
}

/**
 * 列出分享链接—— 路由层已要求 `share:manage`，创建者可随时复制同一 URL。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 */
export async function listShareLinks(deps: ShareServiceDeps, planId: string): Promise<ShareLinkMeta[]> {
  const rows = await deps.share.listByPlan(planId);
  return rows.map((row) => toMeta(row, deps.tokenSecret, deps.logger));
}

/**
 * 撤销分享链接。
 *
 * 【撤销 ≠ 删除】记录保留，审计链不断；撤销即刻失效（首次撤销即按前缀清空分享缓存）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param linkId 分享链接 id。
 */
export async function revokeShareLink(deps: ShareServiceDeps, planId: string, linkId: string): Promise<void> {
  const row = await deps.share.findByPlanAndId(planId, linkId);
  if (!row) throw AppError.notFound('分享链接不存在');
  const changed = await deps.share.revoke(planId, linkId, nowIso());
  if (!changed) {
    // 幂等：已撤销即视为成功。首次撤销时已 deleteByPrefix 清过整个前缀，重放无需再清。
    return;
  }
  deps.cache.deleteByPrefix(SHARE_CACHE_PREFIX);
}

/**
 * 读取公开分享数据。
 *
 * 【版本口径】
 * - `mode = 'latest'`（默认）→ 读当前生效版本（`is_active = 1`）；
 * - `mode = 'frozen'` → 读 `frozen_version_id` 指向的**那一版**。
 * 于是行程之后怎么更新、回退、重新导入，冻结链接都仍显示创建时刻的内容。
 * 冻结时没有记录到版本（创建时计划还没有行程）→ 视为「没有可显示的版本」。
 *
 * @param deps 依赖。
 * @param token 明文 token。
 * @param password 可选的访问密码。
 * @param ip 客户端 IP。
 * @param userAgent User-Agent。
 * @param options `countView = false` 时不累加访问计数 / 不写访问日志
 * （服务端静态预渲染与随后的 API 请求是**同一次**访问，不能算两次）。
 * @returns 分享响应 DTO。
 */
export async function getPublicPlan(
  deps: ShareServiceDeps,
  token: string,
  password: string | null,
  ip: string,
  userAgent: string | null,
  options: { countView?: boolean } = {},
): Promise<PublicPlanDTO> {
  let tokenHash = hashShareToken(token, deps.shareTokenSalt);
  let row = await deps.share.findByTokenHash(tokenHash);
  if (!row && deps.shareTokenSalt) {
    // 兼容升级前创建的旧链接（裸 sha256 存储）。
    const legacyHash = sha256(token);
    row = await deps.share.findByTokenHash(legacyHash);
    if (row) tokenHash = legacyHash;
  }
  if (!row) throw new AppError(404, 'LINK_NOT_FOUND', {}, '分享链接不存在');

  if (row.revoked === 1) throw new AppError(410, 'LINK_REVOKED', {}, '链接已被撤销');
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    throw new AppError(410, 'LINK_EXPIRED', {}, '链接已过期');
  }
  if (row.max_views !== null && row.view_count >= row.max_views) {
    throw new AppError(410, 'LINK_EXPIRED', { reason: 'max_views' }, '链接访问次数已达上限');
  }

  const lockedUntil = row.locked_until ? new Date(row.locked_until).getTime() : 0;
  if (lockedUntil > Date.now()) {
    throw new AppError(423, 'PASSWORD_LOCKED', {}, '密码错误次数过多，请稍后再试');
  }

  const lockMs = deps.passwordLockMs ?? 30 * 60 * 1000;
  const lockMinutes = Math.max(1, Math.round(lockMs / 60_000));
  if (row.password_hash) {
    if (!password) {
      throw new AppError(423, 'PASSWORD_REQUIRED', {}, '该链接需要访问密码');
    }
    if (!(await verifyPassword(password, row.password_hash))) {
      const maxErrors = deps.maxPasswordErrors ?? 3;
      const state = await deps.share.registerPasswordFailure(row.id, maxErrors, lockMs, nowIso());
      if (state.lockedUntil) {
        throw new AppError(
          423,
          'PASSWORD_LOCKED',
          { retry_after_minutes: lockMinutes },
          `密码错误次数过多，链接已锁定 ${lockMinutes} 分钟`,
        );
      }
      throw new AppError(423, 'PASSWORD_REQUIRED', { wrong_password: true }, '访问密码不正确');
    }
    await deps.share.resetPasswordFailures(row.id);
  }

  const plan = await deps.share.findPublicPlan(row.plan_id);
  if (!plan || plan.deleted_at) {
    throw new AppError(410, 'LINK_REVOKED', {}, '该旅行已被删除，链接不可用');
  }

  const itineraryRow = await findSharedItinerary(deps, row);
  const itinerary = itineraryRow
    ? {
        data: safeParseObject(itineraryRow.data_json),
        phases: safeParseArray<Phase>(itineraryRow.phases_json),
        contractVersion: itineraryRow.contract_version,
        rendererVersion: itineraryRow.renderer_version,
      }
    : null;

  // 缓存键由共享投影契约生成：计划公开字段 + 花名册 + 计划 revision + 行程版本 ID/指纹，
  // 计划资料或成员变化时即使版本 ID 不变也会自然失效，不再只按版本 ID 缓存。
  const cacheTag = computePlanShareCacheTag({
    planRevision: plan.revision,
    name: plan.name,
    subtitle: plan.subtitle,
    origin: plan.origin,
    destinationsJson: plan.destinations_json,
    headcount: plan.headcount,
    startDate: plan.start_date,
    endDate: plan.end_date,
    days: plan.days,
    publicRosterJson: plan.public_roster_json,
    deletedAt: plan.deleted_at,
    itineraryVersionId: itineraryRow?.id ?? null,
    itineraryFingerprint: itineraryRow?.fingerprint ?? null,
  });
  const cacheKey = `${SHARE_CACHE_PREFIX}${tokenHash}:${cacheTag}`;
  const cached = deps.cache.get<PublicPlanDTO>(cacheKey);
  if (cached) {
    await finishView(deps, row.id, ip, userAgent, options);
    return cached;
  }

  const roster = safeParseArray<string[]>(plan.public_roster_json)
    .map((entry) => (typeof entry === 'string' ? entry : (entry as { display_name?: string })?.display_name ?? ''))
    .filter((name) => name.length > 0);

  const dto = buildPublicPlanDTO({
    shareId: row.id,
    includeBudget: row.include_budget === 1,
    showMembers: row.show_members === 1,
    includeNotes: row.include_notes === 1,
    showMap: row.show_map !== 0,
    generatedAt: nowIso(),
    plan: {
      name: plan.name,
      subtitle: plan.subtitle,
      origin: plan.origin,
      destinations: safeParseArray<string[]>(plan.destinations_json).filter((item) => typeof item === 'string'),
      headcount: plan.headcount,
      start_date: plan.start_date,
      end_date: plan.end_date,
      days: plan.days,
      publicRoster: roster,
    },
    itinerary: itinerary
      ? {
          data: itinerary.data,
          phases: itinerary.phases,
          contractVersion: itinerary.contractVersion,
          rendererVersion: itinerary.rendererVersion,
        }
      : null,
  });

  deps.cache.set(cacheKey, dto);
  await finishView(deps, row.id, ip, userAgent, options);
  return dto;
}

/** 记录一次有效访问：原子占用额度后写访问日志，缓存命中与未命中走同一条路径。 */
async function finishView(
  deps: ShareServiceDeps,
  linkId: string,
  ip: string,
  userAgent: string | null,
  options: { countView?: boolean },
): Promise<void> {
  if (options.countView === false) return;
  const at = nowIso();
  const consumed = await deps.share.consumeView(linkId, at, at);
  if (!consumed) {
    throw new AppError(410, 'LINK_EXPIRED', { reason: 'max_views' }, '链接访问次数已达上限');
  }
  await deps.share.logAccess({
    id: newId('slog'),
    linkId,
    visitedAt: at,
    ipPrefix: ipPrefix(ip),
    userAgent,
  });
}

/**
 * 按链接的快照语义选出要展示的行程版本。
 *
 * @param deps 依赖。
 * @param row 分享链接行。
 * @returns 行程版本行（没有则 undefined）。
 */
async function findSharedItinerary(
  deps: ShareServiceDeps,
  row: ShareLinkRow,
): Promise<Awaited<ReturnType<ShareRepository['findActiveItinerary']>>> {
  if (row.mode === 'frozen') {
    // 冻结：只认创建时刻记下的那一版；没记到就没有内容（**绝不**回退到最新）。
    if (!row.frozen_version_id) return undefined;
    return deps.share.findItineraryByVersionId(row.plan_id, row.frozen_version_id);
  }
  return deps.share.findActiveItinerary(row.plan_id);
}

/** 安全解析 JSON 对象。 */
function safeParseObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 安全解析 JSON 数组。 */
function safeParseArray<T>(text: string): T[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** 生成分享链接用的内部令牌（保留给未来的「重发链接」能力）。 */
export function issueShareToken(): string {
  return newToken(16);
}
