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
  verifyPassword,
} from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hashShareToken } from '../../lib/shareTokens.js';
import {
  runIdempotentWrite,
  writeReceiptResultMissingError,
  WRITE_RECEIPT_OPERATIONS,
} from '../../lib/writeReceipts.js';
import {
  TtlCache,
  SHARE_CACHE_PREFIX,
  SHARE_VIEW_CACHE_PREFIX,
} from '../../lib/cache.js';
import type { Phase } from '@tripatlas/core';
import { computePlanShareCacheTag } from '@tripatlas/sync';
import { compileStoredTripText } from '../../lib/storedTrip.js';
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
  /** 一次性查看凭证缓存（独立于分享页缓存；缺省复用 `cache`，键前缀仍独立）。 */
  viewCache?: TtlCache;
  /** 应用密钥（解密分享令牌密文；与 JWT_SECRET 独立）。 */
  tokenSecret: string;
  /** 分享令牌哈希盐（必需；由应用启动时从 DATA_DIR/secrets 加载或生成）。 */
  shareTokenSalt: string;
  /** 允许的密码错误次数（默认 3）。 */
  maxPasswordErrors?: number;
  /** 密码锁定时长（毫秒，默认 30 分钟）。 */
  passwordLockMs?: number;
  /** 默认有效期（天，默认 7）。 */
  defaultDays?: number;
}

/** 分享链接元信息（令牌仅返回给创建者本人或管理角色）。 */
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
  /** 创建者的成员 id（用于区分仅创建者可见的链接）。 */
  created_by: string;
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
    created_by: row.created_by,
    revoked_at: row.revoked_at,
    // 分享模式缺省按 latest 处理，显示地图缺省开启。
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
  const writeLink = async (): Promise<string> => {
    await deps.share.create({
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
    return id;
  };

  if (!input.client_mutation_id) {
    await writeLink();
  } else {
    const outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: createdBy,
        planId,
        operation: WRITE_RECEIPT_OPERATIONS.shareLinkCreate,
      },
      writeLink,
    );
    if (outcome.replay) {
      const row = await deps.share.findByPlanAndId(planId, outcome.resultId);
      if (!row) throw writeReceiptResultMissingError();
      const replayToken = decryptTokenOrNull(row.token_ciphertext, deps.tokenSecret, deps.logger);
      if (!replayToken) {
        throw AppError.conflict({ reason: 'share_token_unrecoverable' }, '原分享链接令牌无法恢复，请重新创建');
      }
      return { id: row.id, token: replayToken, url: `/s/${replayToken}`, expires_at: row.expires_at };
    }
  }

  return { id, token, url: `/s/${token}`, expires_at: expiresAt };
}

/**
 * 列出分享链接—— 路由层已做能力/所有权校验，调用方拿到的都是自己可见的链接。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param createdByMemberId 仅返回该成员创建的链接（缺省返回全部）。
 */
export async function listShareLinks(
  deps: ShareServiceDeps,
  planId: string,
  createdByMemberId?: string,
): Promise<ShareLinkMeta[]> {
  const rows = await deps.share.listByPlan(planId);
  const visible =
    createdByMemberId === undefined ? rows : rows.filter((row) => row.created_by === createdByMemberId);
  return visible.map((row) => toMeta(row, deps.tokenSecret, deps.logger));
}

/** 撤销时一并清除该链接的公开数据缓存与一次性查看凭证。 */
function clearLinkCaches(deps: Pick<ShareServiceDeps, 'cache' | 'viewCache'>, linkId: string): void {
  deps.cache.deleteByPrefix(SHARE_CACHE_PREFIX);
  (deps.viewCache ?? deps.cache).deleteByPrefix(`${SHARE_VIEW_CACHE_PREFIX}${linkId}:`);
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
export async function revokeShareLink(deps: ShareServiceDeps, planId: string, linkId: string): Promise<boolean> {
  const row = await deps.share.findByPlanAndId(planId, linkId);
  if (!row) throw AppError.notFound('分享链接不存在');
  const changed = await deps.share.revoke(planId, linkId, nowIso());
  if (!changed) {
    // 幂等：已撤销即视为成功。首次撤销时已按前缀清过公开缓存与该链接查看凭证，重放无需再清。
    return false;
  }
  clearLinkCaches(deps, linkId);
  return true;
}

/** 按链接串行化密码校验的队列（单飞：同一链接的校验/失败计数/锁定依次完成）。 */
const passwordAttemptQueues = new Map<string, Promise<void>>();

async function withSharePasswordLock<T>(linkId: string, fn: () => Promise<T>): Promise<T> {
  const previous = passwordAttemptQueues.get(linkId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.then(() => gate);
  passwordAttemptQueues.set(linkId, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (passwordAttemptQueues.get(linkId) === current) passwordAttemptQueues.delete(linkId);
  }
}

function passwordLockedError(lockMs: number): AppError {
  const lockMinutes = Math.max(1, Math.round(lockMs / 60_000));
  return new AppError(
    423,
    'PASSWORD_LOCKED',
    { retry_after_minutes: lockMinutes },
    `密码错误次数过多，链接已锁定 ${lockMinutes} 分钟`,
  );
}

/**
 * 原子校验分享访问密码：按链接单飞 + 数据库条件更新预占尝试名额。
 *
 * - 预占在慢哈希校验前完成，并发尝试不会超过 `maxPasswordErrors`；
 * - 校验成功后仅重置未锁定链接的失败计数；
 * - 已有未过期锁定时不再校验也不再延长锁定。
 */
async function verifySharePassword(
  deps: Pick<ShareServiceDeps, 'share' | 'maxPasswordErrors' | 'passwordLockMs'>,
  tokenHash: string,
  linkId: string,
  password: string | null,
): Promise<void> {
  const maxErrors = deps.maxPasswordErrors ?? 3;
  const lockMs = deps.passwordLockMs ?? 30 * 60 * 1000;
  await withSharePasswordLock(linkId, async () => {
    const latest = await deps.share.findByTokenHash(tokenHash);
    if (!latest) throw new AppError(404, 'LINK_NOT_FOUND', {}, '分享链接不存在');
    if (latest.revoked === 1) throw new AppError(410, 'LINK_REVOKED', {}, '链接已被撤销');
    if (latest.expires_at && new Date(latest.expires_at).getTime() <= Date.now()) {
      throw new AppError(410, 'LINK_EXPIRED', {}, '链接已过期');
    }
    if (!latest.password_hash) return;
    if (latest.locked_until && new Date(latest.locked_until).getTime() > Date.now()) {
      throw passwordLockedError(lockMs);
    }
    if (!password) {
      throw new AppError(423, 'PASSWORD_REQUIRED', {}, '该链接需要访问密码');
    }
    const at = nowIso();
    const reserved = await deps.share.reservePasswordAttempt(latest.id, maxErrors, at);
    if (!reserved) {
      const current = await deps.share.findByTokenHash(tokenHash);
      if (current?.revoked === 1) throw new AppError(410, 'LINK_REVOKED', {}, '链接已被撤销');
      if (!current?.locked_until || new Date(current.locked_until).getTime() <= Date.now()) {
        // 名额已满但锁定尚未落下（例如上一次请求异常中断）：补齐锁定，避免无期限拒绝。
        if (current) await deps.share.completePasswordFailure(latest.id, maxErrors, lockMs, nowIso());
      }
      throw passwordLockedError(lockMs);
    }
    let verified: boolean;
    try {
      verified = await verifyPassword(password, latest.password_hash);
    } catch (error) {
      await deps.share.cancelPasswordAttempt(latest.id, nowIso());
      throw error;
    }
    if (!verified) {
      const state = await deps.share.completePasswordFailure(latest.id, maxErrors, lockMs, nowIso());
      if (state.lockedUntil && new Date(state.lockedUntil).getTime() > Date.now()) {
        throw passwordLockedError(lockMs);
      }
      throw new AppError(423, 'PASSWORD_REQUIRED', { wrong_password: true }, '访问密码不正确');
    }
    const cleared = await deps.share.resetPasswordFailures(latest.id, nowIso());
    if (!cleared) throw passwordLockedError(lockMs);
  });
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
 * @param options `countView = false` 时不累加访问计数 / 不写访问日志；
 * `viewDedup` 是预渲染签发的一次性查看凭证，匹配当前链接时说明本次 API 读取
 * 与刚完成的预渲染是**同一次**访问，跳过计数并解除 max_views 的重复拦截。
 * @returns 分享响应 DTO。
 */
export async function getPublicPlan(
  deps: ShareServiceDeps,
  token: string,
  password: string | null,
  ip: string,
  userAgent: string | null,
  options: { countView?: boolean; viewDedup?: string | null } = {},
): Promise<PublicPlanDTO> {
  const tokenHash = hashShareToken(token, deps.shareTokenSalt);
  const row = await deps.share.findByTokenHash(tokenHash);
  if (!row) throw new AppError(404, 'LINK_NOT_FOUND', {}, '分享链接不存在');

  if (row.revoked === 1) throw new AppError(410, 'LINK_REVOKED', {}, '链接已被撤销');
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    throw new AppError(410, 'LINK_EXPIRED', {}, '链接已过期');
  }

  // 预渲染刚为同一次访问计过数：仅首次 API 读取可使用该一次性凭证跳过重复计数。
  const deduped = options.viewDedup ? consumeShareViewDedup(deps, options.viewDedup, row.id) : false;
  if (!deduped && row.max_views !== null && row.view_count >= row.max_views) {
    throw new AppError(410, 'LINK_EXPIRED', { reason: 'max_views' }, '链接访问次数已达上限');
  }

  const lockedUntil = row.locked_until ? new Date(row.locked_until).getTime() : 0;
  if (lockedUntil > Date.now()) {
    throw new AppError(423, 'PASSWORD_LOCKED', {}, '密码错误次数过多，请稍后再试');
  }

  if (row.password_hash) {
    await verifySharePassword(deps, tokenHash, row.id, password);
  }

  const plan = await deps.share.findPublicPlan(row.plan_id);
  if (!plan || plan.deleted_at) {
    throw new AppError(410, 'LINK_REVOKED', {}, '该旅行已被删除，链接不可用');
  }

  const itineraryRow = await findSharedItinerary(deps, row);
  const compiledItinerary = itineraryRow
    ? compileStoredTripText(itineraryRow.data_json, plan)
    : null;
  // 版本上显式覆盖过的阶段（如手动调整住宿阶段）优先，其次才是编译器推导结果。
  const explicitPhases = itineraryRow ? safeParseArray<Phase>(itineraryRow.phases_json) : [];
  const itinerary = itineraryRow && compiledItinerary
    ? {
        data: compiledItinerary.data as unknown as Record<string, unknown>,
        phases: explicitPhases.length > 0 ? explicitPhases : compiledItinerary.phases,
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
  const countView = options.countView !== false && !deduped;
  const cached = deps.cache.get<PublicPlanDTO>(cacheKey);
  if (cached) {
    if (countView) await finishView(deps, row.id, ip, userAgent);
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

  // 计划资料/版本变化后 cacheTag 改变：清掉同一令牌旧 tag 的条目，避免旧版本缓存长期残留。
  deps.cache.deleteByPrefix(`${SHARE_CACHE_PREFIX}${tokenHash}:`);
  deps.cache.set(cacheKey, dto);
  if (countView) await finishView(deps, row.id, ip, userAgent);
  return dto;
}

/** 预渲染签发的一次性查看凭证 Cookie 名。 */
export const SHARE_VIEW_COOKIE_NAME = 'tripatlas_share_view';

/** 预渲染查看凭证 Cookie 只在公开分享 API 路径上回传。 */
export const SHARE_VIEW_COOKIE_PATH = '/api/public';

/** 预渲染查看凭证的有效期（秒）。 */
export const SHARE_VIEW_COOKIE_MAX_AGE_SECONDS = 60;

/**
 * 为一次已计数的预渲染读取签发一次性查看凭证（存在进程内缓存，只能消费一次）。
 *
 * 凭证键以 `share:view:<linkId>:<nonce>` 隔离到具体链接，撤销时可整段清理。
 *
 * @param deps 依赖（使用查看凭证缓存/分享缓存）。
 * @param linkId 分享链接 id。
 * @returns 随机凭证串（写入 HttpOnly Cookie）。
 */
export function issueShareViewDedup(deps: Pick<ShareServiceDeps, 'cache' | 'viewCache'>, linkId: string): string {
  const nonce = newToken(16);
  const viewCache = deps.viewCache ?? deps.cache;
  viewCache.set(
    `${SHARE_VIEW_CACHE_PREFIX}${linkId}:${nonce}`,
    linkId,
    SHARE_VIEW_COOKIE_MAX_AGE_SECONDS * 1000,
  );
  return nonce;
}

/** 消费一次性查看凭证：仅当未过期且绑定到同一链接时返回 true（同步读取并删除，不会被重放）。 */
function consumeShareViewDedup(
  deps: Pick<ShareServiceDeps, 'cache' | 'viewCache'>,
  nonce: string,
  linkId: string,
): boolean {
  const viewCache = deps.viewCache ?? deps.cache;
  const key = `${SHARE_VIEW_CACHE_PREFIX}${linkId}:${nonce}`;
  const boundLinkId = viewCache.get<string>(key);
  if (!boundLinkId || boundLinkId !== linkId) return false;
  viewCache.delete(key);
  return true;
}

/** 构造预渲染成功响应里的 Set-Cookie 头（HTTPS/生产下附加 Secure）。 */
export function buildShareViewCookie(nonce: string, secure = false): string {
  return (
    `${SHARE_VIEW_COOKIE_NAME}=${encodeURIComponent(nonce)}; Path=${SHARE_VIEW_COOKIE_PATH}; ` +
    `Max-Age=${SHARE_VIEW_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
  );
}

/** 构造清除查看凭证的 Set-Cookie 头（HTTPS/生产下附加 Secure）。 */
export function buildClearShareViewCookie(secure = false): string {
  return (
    `${SHARE_VIEW_COOKIE_NAME}=; Path=${SHARE_VIEW_COOKIE_PATH}; Max-Age=0; HttpOnly; SameSite=Lax` +
    `${secure ? '; Secure' : ''}`
  );
}

/** 从 Cookie 请求头里读取指定 Cookie 值。 */
export function readCookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 记录一次有效访问：原子占用额度后写访问日志，缓存命中与未命中走同一条路径。
 *
 * @returns 是否成功占用额度并写入访问日志。
 */
export async function recordShareView(
  deps: Pick<ShareServiceDeps, 'share'>,
  linkId: string,
  ip: string,
  userAgent: string | null,
): Promise<boolean> {
  const at = nowIso();
  const consumed = await deps.share.consumeView(linkId, at, at);
  if (!consumed) return false;
  await deps.share.logAccess({
    id: newId('slog'),
    linkId,
    visitedAt: at,
    ipPrefix: ipPrefix(ip),
    userAgent,
  });
  return true;
}

/** 记录一次有效访问；额度用尽时按统一公开口径抛 410。 */
async function finishView(
  deps: Pick<ShareServiceDeps, 'share'>,
  linkId: string,
  ip: string,
  userAgent: string | null,
): Promise<void> {
  const consumed = await recordShareView(deps, linkId, ip, userAgent);
  if (!consumed) {
    throw new AppError(410, 'LINK_EXPIRED', { reason: 'max_views' }, '链接访问次数已达上限');
  }
}

/**
 * 按加盐 HMAC 令牌哈希查找分享链接（不做状态校验）。
 *
 * @param deps 依赖（令牌盐与分享仓储）。
 * @param token 明文令牌。
 * @returns 分享链接行（不存在则 undefined）。
 */
export async function findShareLinkByToken(
  deps: Pick<ShareServiceDeps, 'share' | 'shareTokenSalt'>,
  token: string,
): Promise<ShareLinkRow | undefined> {
  return deps.share.findByTokenHash(hashShareToken(token, deps.shareTokenSalt));
}

/**
 * 按链接的快照语义选出要展示的行程版本。
 *
 * @param deps 依赖。
 * @param row 分享链接行。
 * @returns 行程版本行（没有则 undefined）。
 */
export async function findSharedItinerary(
  deps: Pick<ShareServiceDeps, 'share'>,
  row: ShareLinkRow,
): Promise<Awaited<ReturnType<ShareRepository['findActiveItinerary']>>> {
  if (row.mode === 'frozen') {
    // 冻结：只认创建时刻记下的那一版；没记到就没有内容（**绝不**回退到最新）。
    if (!row.frozen_version_id) return undefined;
    return deps.share.findItineraryByVersionId(row.plan_id, row.frozen_version_id);
  }
  return deps.share.findActiveItinerary(row.plan_id);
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
