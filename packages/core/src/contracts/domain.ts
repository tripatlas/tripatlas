/**
 * 应用级领域类型。
 * ---------------------------------------------------------------
 * 行程域与记账域的类型**全部来自 `@tripatlas/core`**（唯一真源），
 * 本文件只定义 App 自己特有的**聚合根**（Plan / 会话 / 分享 DTO / 管理端 DTO）。
 */

import type {
  BudgetItem,
  Expense,
  ItineraryDay,
  Meal,
  Member,
  Phase,
  Place,
  PlaceInfo,
  PlaceRating,
  Reminder,
  Segment,
  ShareLink,
  StayCard,
  TransitDetail,
  TripData,
  TripMeta,
  TripOverview,
} from '../types/index.js';
import type { Trip, TripCoords } from '../trip/types.js';

/** 平台级角色（与计划内角色**互不推导**）。 */
export type PlatformRole = 'user' | 'super_admin';

/** 用户状态。 */
export type UserStatus = 'active' | 'banned';

/** 平台用户。 */
export interface User {
  id: string;
  email: string;
  display_name: string;
  platform_role: PlatformRole;
  status: UserStatus;
  banned_until?: string;
  created_at: string;
  last_login_at?: string;
}

/** 计划内角色（来自共享包）。 */
export type { MemberRole } from '../types/index.js';

/** 计划基础信息。日期**可空**是硬要求。 */
export interface PlanForm {
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: string[];
  accommodation_standard: string;
  member_roles: string[];
  notes: string;
  /** 计划出发地坐标（地理编码解析结果；可选）。 */
  origin_coords?: TripCoords | null;
}

/** 计划聚合根。 */
export interface Plan extends PlanForm {
  id: string;
  owner_user_id: string;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
  sync_bound?: boolean;
  revision?: number;
}

/** 计划列表项（列表卡片所需）。 */
export interface PlanSummary {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
  /** 当前用户在该计划内的角色。 */
  my_role: 'owner' | 'admin' | 'participant';
  member_count: number;
  itinerary_version_count: number;
  /** 行程版本号（最新）。 */
  latest_version_no: number;
  /** 实际支出合计（分）。 */
  expense_total_cents: number;
  /** 预算估算合计（元）—— 与实际支出**永不合并**，仅并列展示。 */
  budget_estimate_yuan: number;
}

/** 行程版本来源。 */
export type ItineraryVersionSource = 'manual' | 'import' | 'ai' | 'restore';

/** 导入判定级别。 */
export type ItineraryImportLevel = 'L0' | 'L1' | 'L2' | 'L3';

/**
 * 行程版本**摘要**（服务端 的 `versions[]` / `active` 形状 —— 不含正文）。
 *
 * 【为什么分「摘要 / 详情」】服务端 的 `versions[]` 只给摘要，
 * 只有 `active` 版本的正文内联在响应顶层 `data/phases`；历史版本要正文必须再走
 *。因此 Web 侧也区分这两种形状：列表 / 切换器只需要摘要，渲染才需要详情。
 */
export interface ItineraryVersionSummary {
  id: string;
  version_no: number;
  source: ItineraryVersionSource;
  import_level?: ItineraryImportLevel;
  note?: string;
  created_at: string;
  is_active: boolean;
  /** 内容指纹（服务端提供，展示用）。 */
  fingerprint?: string;
  /** 契约版本。 */
  contract_version?: string;
  /** 渲染器版本。 */
  renderer_version?: string;
  /** 创建者成员 id（可能为空）。 */
  created_by?: string | null;
  /** 行种类；缺省视为编号版本（兼容旧 fixture）。 */
  kind?: ItineraryVersionKind;
  /** 派生来源版本 ID；快照指向其基线编号版本（编辑基于哪一版 vN）。 */
  derived_from_version_id?: string | null;
  /** 存档种类；非空表示当前行是一条存档（命名 / 自动），不参与当前内容与版本列表。 */
  archive_kind?: ItineraryArchiveKind;
  /** 存档名称（命名存档为用户填写，自动存档为触发说明）。 */
  archive_name?: string;
  /** 自动存档触发原因。 */
  archive_trigger?: ItineraryArchiveTrigger;
}

/** 行程存档种类：命名存档长期保留；自动存档按条数与时间折叠。 */
export type ItineraryArchiveKind = 'named' | 'auto';

/** 自动存档触发原因。 */
export type ItineraryArchiveTrigger =
  | 'draft_apply'
  | 'archive_restore'
  | 'import_overwrite'
  | 'ai_direct_write'
  | 'mcp_direct_write';

/** 行程版本行种类：编号版本（历史里程碑）或快照（当前内容 / 存档）。 */
export type ItineraryVersionKind = 'version' | 'snapshot';

/** 行程版本**详情**（形状 —— 带正文 `data` 与 `phases`）。 */
export interface ItineraryVersionDetail extends ItineraryVersionSummary {
  /** 所属计划 id（服务端版本视图不含该字段，故可选，消费方不依赖）。 */
  plan_id?: string;
  /** 行程作者态（唯一真源；编辑操作作用于它）。 */
  trip: Trip;
  /** 编译后的只读视图（渲染 / 导出 / 账单节点共用）。 */
  data: TripData;
  /** 派生阶段。 */
  phases: Phase[];
}

/** 分享链接的展示元信息（不含 token 明文）。 */
export interface ShareLinkMeta {
  id: string;
  plan_id: string;
  /**
   * 令牌明文 —— 创建者本人或有 `share:manage` 能力的成员可读（服务端存加密密文，可随时复制同一 URL）。
   * 匿名公开接口只按 token 哈希查找，**不会**反查或返回令牌。未存密文的
   * 链接为 `null`（需重新创建）。
   */
  token?: string | null;
  include_budget: boolean;
  show_members: boolean;
  include_notes: boolean;
  expires_at?: string;
  has_password: boolean;
  max_views?: number;
  view_count: number;
  revoked: boolean;
  created_at: string;
  /** 创建者的成员 id（成员只能查看/撤销自己创建的链接，管理角色可见全部）。 */
  created_by: string;
  /**
   * 快照语义：`latest`（跟随最新，默认）/ `frozen`（冻结创建时刻的版本）。
   * 缺省（老记录 / 老服务端）按 `latest` 处理。
   */
  mode?: ShareMode;
  /** 冻结的版本 id（`mode = 'latest'` 时为 null）。 */
  frozen_version_id?: string | null;
  /** 分享页是否显示地图（缺省 true）。 */
  show_map?: boolean;
}

/** 分享链接的快照语义。 */
export type ShareMode = 'latest' | 'frozen';

/** 分享链接（含 token，仅创建时返回）。 */
export interface ShareLinkCreated extends ShareLinkMeta {
  token: string;
  url: string;
}

/**
 * 公开分享 DTO（**只含行程域**，绝不含账单）。
 * ---------------------------------------------------------------
 * 【红线 · 分享数据的物理隔离】顶层字段集**固定**为
 * `{plan_public, itinerary, budget_items, public_meta}`：
 * - `plan_public` —— 标题 / 副标题 / 基础信息（+ 可选的成员**昵称**列表）；
 * - `itinerary` —— 行程域实体（不含预算估算）；
 * - `budget_items`—— **仅当** `include_budget = true` 时出现，否则整个键不存在；
 * - `public_meta` —— 分享元信息（含 `read_only: true`）。
 *
 * 【物理隔离】账单、结算、票据、成员联系方式**一律不出现**；
 * 构造时必须**逐字段挑选**，绝不能 `...spread` 业务对象。
 */
export interface PublicPlanDTO {
  /** 公开的计划概要。 */
  plan_public: {
    /** 标题。 */
    title: string;
    /** 副标题。 */
    subtitle: string;
    /** 基础信息。 */
    meta: {
      /** 出行人数。 */
      headcount: number;
      /** 出发地。 */
      origin: string;
      /** 目的地。 */
      destinations: string[];
      /** 出发日期。 */
      start_date?: string;
      /** 返回日期。 */
      end_date?: string;
      /** 总天数。 */
      days: number;
      /** 总晚数。 */
      nights: number;
    };
    /** 同行人（**仅昵称**，仅当 `show_members = true` 时出现）。 */
    members?: Array<{ display_name: string }>;
  };
  /** 行程域实体。 */
  itinerary: {
    contract_version: string;
    renderer_version: string;
    title: string;
    meta: TripMeta;
    overview: TripOverview;
    stays: StayCard[];
    reminders: Reminder[];
    days: ItineraryDay[];
    places: Place[];
    place_infos: Record<string, PlaceInfo>;
    ratings: Record<string, PlaceRating>;
    meals: Record<string, Meal>;
    segments: Segment[];
    transit_details: Record<string, TransitDetail>;
    phases: Phase[];
  };
  /** 预算估算（**仅当** `include_budget = true`）。 */
  budget_items?: BudgetItem[];
  /** 分享元信息。 */
  public_meta: {
    /** 分享链接 id。 */
    share_id: string;
    /** 生成时间。 */
    generated_at: string;
    /** 是否包含预算估算。 */
    includes_budget: boolean;
    /** 是否显示同行人名单。 */
    show_members: boolean;
    /** 是否包含备注。 */
    include_notes: boolean;
    /** 分享页是否显示地图（链接级开关；`false` 时不渲染地图区域）。 */
    show_map?: boolean;
    /** 渲染器版本。 */
    renderer_version: string;
    /** 契约版本。 */
    contract_version: string;
    /** 恒为 `true`（只读）。 */
    read_only: true;
  };
}

/** 审计日志（只增不改、不可删除）。 */
export interface AuditLog {
  id: string;
  created_at: string;
  actor_user_id: string;
  actor_display_name: string;
  action: string;
  target_type: string;
  target_id: string;
  result: 'success' | 'denied' | 'failed';
  ip?: string;
  user_agent?: string;
  reason?: string;
}

/** 管理端计划列表项（只读摘要）。 */
export interface AdminPlanListItem {
  id: string;
  title: string;
  owner_user_id: string;
  owner_display_name: string;
  created_at: string;
  member_count: number;
  itinerary_version_count: number;
  status: 'active' | 'archived' | 'banned_owner';
}

/** 管理端用户列表项（邮箱脱敏）。 */
export interface AdminUserListItem {
  id: string;
  display_name: string;
  email_masked: string;
  platform_role: PlatformRole;
  status: UserStatus;
  banned_until?: string;
  registered_at: string;
  last_login_at?: string;
  has_plans: boolean;
}

/** 平台级分页响应。 */
export interface PagedResponse<T> {
  items: T[];
  total: number;
  page: number;
  page_size: number;
}

/** 会话。 */
export interface Session {
  token: string;
  user: User;
}

/** 账单（共享包类型别名，便于本地存储）。 */
export type { Expense, Member, ShareLink };
