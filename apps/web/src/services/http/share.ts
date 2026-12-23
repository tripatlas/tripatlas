/**
 * 分享接口。
 * ---------------------------------------------------------------
 * 【红线】分享内容**只含行程域**：
 * - 公开分享的响应是 `PublicPlanDTO`，顶层字段集固定为
 * `{plan_public, itinerary, budget_items, public_meta}`；
 * - 账单、结算、票据、成员联系方式**一律不出现**；
 * - 分享页**只读**，不提供分享按钮（避免二次分享）。
 *
 * 【wire ↔ DTO】服务端 `ShareLinkMeta` 的 `expires_at`/`max_views` 可能为 `null`；
 * 本模块**显式映射**成前端形态（`null → undefined`），不做 `as` 硬转。
 */

import { request } from './client';
import type { PublicPlanDTO, ShareLinkCreated, ShareLinkMeta, ShareMode } from '@tripatlas/ui/online';

/** 创建分享链接的入参。 */
export interface CreateShareLinkInput {
  /** 是否包含预算估算（标注「非实际支出」）。 */
  include_budget: boolean;
  /** 是否显示同行人名单（只含昵称）。 */
  show_members: boolean;
  /** 是否包含备注。 */
  include_notes: boolean;
  /** 过期时间（ISO 8601；`null` = 永久）。 */
  expires_at?: string | null;
  /** 访问密码（4–6 位数字）。 */
  password?: string;
  /** 访问次数上限。 */
  max_views?: number;
  /** 快照语义：跟随最新 / 冻结当前版本。 */
  mode?: ShareMode;
  /** 分享页是否显示地图。 */
  show_map?: boolean;
}

/** 数据层的创建选项（`expires_at` 传 ISO 字符串，或 `null` 表示永久）。 */
export interface CreateShareLinkOptions {
  include_budget: boolean;
  show_members: boolean;
  include_notes: boolean;
  expires_at?: string | null;
  password?: string;
  max_views?: number;
  mode?: ShareMode;
  show_map?: boolean;
}

/** 是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全取普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 安全取字符串。 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 安全取有限数字。 */
function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** 安全取布尔。 */
function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 安全取快照语义。 */
function toMode(value: unknown): ShareMode {
  return value === 'frozen' ? 'frozen' : 'latest';
}

/**
 * 服务端分享链接元信息 → 前端元信息（显式映射）。
 *
 * @param raw 服务端 `ShareLinkMeta`。
 */
function fromShareLinkWire(raw: unknown): ShareLinkMeta {
  const r = asRecord(raw);
  const meta: ShareLinkMeta = {
    id: str(r['id']),
    plan_id: str(r['plan_id']),
    token: typeof r['token'] === 'string' ? r['token'] : null,
    include_budget: bool(r['include_budget']),
    show_members: bool(r['show_members']),
    include_notes: bool(r['include_notes']),
    has_password: bool(r['has_password']),
    view_count: num(r['view_count']),
    revoked: bool(r['revoked']),
    created_at: str(r['created_at']),
    created_by: str(r['created_by']),
    mode: toMode(r['mode']),
    show_map: bool(r['show_map'], true),
  };
  if (typeof r['expires_at'] === 'string') meta.expires_at = r['expires_at'];
  if (typeof r['max_views'] === 'number') meta.max_views = r['max_views'];
  if (typeof r['frozen_version_id'] === 'string' || r['frozen_version_id'] === null) {
    meta.frozen_version_id = (r['frozen_version_id'] as string | null) ?? null;
  }
  return meta;
}

/**
 * 创建选项 → 服务端请求体（**显式白名单**）。
 *
 * 【为什么单独抽一个纯函数】服务端 schema 是 `.strict`：多一个键直接 400。
 * 这里做白名单映射，保证「不认识的字段不会被顺手发上去」。
 *
 * @param options 数据层选项。
 * @returns 服务端请求体（空字段不出现）。
 */
export function toCreateShareLinkBody(options: CreateShareLinkOptions): CreateShareLinkInput {
  const body: CreateShareLinkInput = {
    include_budget: options.include_budget,
    show_members: options.show_members,
    include_notes: options.include_notes,
  };
  // `null` 必须显式发送（表示永久）；只有未提供时才交给服务端默认天数。
  if (options.expires_at !== undefined) body.expires_at = options.expires_at;
  if (options.password) body.password = options.password;
  if (options.max_views !== undefined) body.max_views = options.max_views;
  // 快照语义：缺省不发送 = 服务端按 `latest`（跟随最新）处理。
  if (options.mode) body.mode = options.mode;
  if (options.show_map !== undefined) body.show_map = options.show_map;
  return body;
}

/**
 * 服务端创建结果 → 前端 `ShareLinkCreated`。
 *
 * 服务端只回 `{id, token, url, expires_at}`（安全最小集）；其余展示字段由
 * 本次请求选项补全（值与刚提交的一致，不会显示错）。
 *
 * @param raw 服务端 `CreatedShareLink`。
 * @param body 本次提交的请求体。
 * @param planId 计划 id。
 */
function toShareLinkCreated(raw: unknown, body: CreateShareLinkInput, planId: string): ShareLinkCreated {
  const r = asRecord(raw);
  return {
    id: str(r['id']),
    plan_id: planId,
    token: str(r['token']),
    url: str(r['url']),
    include_budget: body.include_budget,
    show_members: body.show_members,
    include_notes: body.include_notes,
    has_password: Boolean(body.password),
    view_count: 0,
    revoked: false,
    created_at: new Date().toISOString(),
    created_by: '',
    mode: body.mode ?? 'latest',
    frozen_version_id: null,
    show_map: body.show_map ?? true,
    ...(typeof r['expires_at'] === 'string' ? { expires_at: r['expires_at'] } : {}),
    ...(body.max_views !== undefined ? { max_views: body.max_views } : {}),
  };
}

/** 分享接口。 */
export const shareApi = {
  /** 创建分享链接。 */
  create: (planId: string, body: CreateShareLinkInput) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/share-links`, {
      method: 'POST',
      body,
    }).then((raw) => toShareLinkCreated(raw, body, planId)),
  /** 列出分享链接（仅 `share:manage` 成员可读；令牌可再次复制）。 */
  list: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/share-links`).then((raw) =>
      Array.isArray(raw) ? raw.map(fromShareLinkWire) : [],
    ),
  /** 撤销分享链接（立即 410）。 */
  revoke: (planId: string, linkId: string) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/share-links/${encodeURIComponent(linkId)}`,
      { method: 'DELETE' },
    ),
  /** 公开分享数据（匿名；口令走 `x-share-password` 头）。 */
  publicPlan: (token: string) =>
    request<PublicPlanDTO>(`/api/public/plans/${encodeURIComponent(token)}`),
};
