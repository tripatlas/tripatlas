/**
 * 测试用假服务端（内存 REST，纯 `fetch` 桩）。
 * ---------------------------------------------------------------
 * - 拦截 `globalThis.fetch`，按**服务端 wire 形状**返回（`.strict()` 字段名、
 * 金额分/元、`is_active`、成员 `is_me`、嵌套错误 `{ error: { code, message } }`）；
 * - 不引入 MSW 等新依赖；
 * - 用例显式 `fakeServer.install()`；`test/setup.ts` 每例后 `uninstall()`。
 *
 * 覆盖：health / auth / me / plans / itinerary / members /
 * expenses / share-links / public / admin / drafts / AI 配置与生成任务。
 */

import {
  applyTripOps,
  compileStoredTrip,
  fingerprintTripData,
  isTripV1,
  tripPlanContextFromPlan,
  TripOpError,
  type Trip,
  type TripMove,
  type TripOp,
  type TripPlace,
  type TripStep,
} from '@tripatlas/core';
import { diffTrips } from '@tripatlas/core/edit';
import { avgOf } from '@tripatlas/core/money';

/* ── 状态类型（服务端行 / 视图） ───────────────────────────────── */

export interface FakeUser {
 id: string;
 email: string;
 display_name: string;
 platform_role: 'user' | 'super_admin';
 status: 'active' | 'banned';
 created_at: string;
 banned_until?: string;
 last_login_at?: string;
}

export interface FakeMember {
 id: string;
 plan_id: string;
 user_id: string;
 display_name: string;
 role: 'owner' | 'admin' | 'participant';
 avatar?: string;
 contact: 'phone' | 'email' | 'none';
 contact_value?: string;
 joined_at: string;
 status: 'active' | 'exited';
 seq: number;
}

export interface FakePlan {
 id: string;
 owner_user_id: string;
 name: string;
 subtitle?: string;
 origin: string;
 destinations: string[];
 headcount: number;
 start_date?: string;
 end_date?: string;
 budget_low_cents?: number;
 budget_high_cents?: number;
 notes?: string;
 preferences: { tags?: string[]; accommodation_standard?: string; member_roles?: string[] };
 revision: number;
 status: 'active' | 'archived';
 created_at: string;
 updated_at: string;
 deleted_at?: string;
}

export interface FakeVersion {
 id: string;
 plan_id: string;
 version_no: number;
 source: 'manual' | 'import' | 'ai' | 'restore';
 import_level?: 'L0' | 'L1' | 'L2';
 note?: string;
 fingerprint: string;
 contract_version: string;
 renderer_version: string;
 is_active: boolean;
 /** 行种类：编号版本（缺省）或未封存快照。 */
 kind?: 'version' | 'snapshot';
 /** 派生来源版本（快照指向基线编号版本）。 */
 derived_from_version_id?: string | null;
 created_by?: string | null;
 created_at: string;
 data: Record<string, unknown>;
 phases: unknown[];
 /** 行程作者态真源；旧 view-only 种子数据可省略。 */
 trip?: Trip;
}

export interface FakeExpense {
 id: string;
 plan_id: string;
 occurred_on: string;
 phase_id?: string;
 phase_auto: boolean;
 category: string;
 payment_method: string;
 payer_id: string;
 amount: number;
 amount_cny: number;
 currency: string;
 fx_rate?: number;
 unit_basis: string;
 unit_price?: number;
 quantity?: number;
 split_mode: string;
 participants: string[];
 shares: Record<string, number>;
 note?: string;
 receipts: string[];
 related_expense_id?: string;
 budget_item_id?: string | null;
 node_key?: string | null;
 revision: number;
 deleted_at?: string;
 created_at: string;
 updated_at: string;
}

export interface FakeShareLink {
 id: string;
 plan_id: string;
 token: string;
 include_budget: boolean;
 show_members: boolean;
 include_notes: boolean;
 expires_at?: string | null;
 has_password: boolean;
 password?: string;
 max_views?: number;
 view_count: number;
 revoked: boolean;
 created_at: string;
 created_by: string;
 revoked_at?: string;
 mode: 'latest' | 'frozen';
 frozen_version_id?: string | null;
 show_map: boolean;
}

export interface FakeDraft {
 id: string;
 plan_id: string;
 base_version_id: string | null;
 base_version_no: number;
 status: 'pending' | 'adopted' | 'rejected' | 'expired';
 source_channel: string;
 created_at: string;
 expires_at: string;
 expired: boolean;
 adopted_version_id: string | null;
 trip: Trip;
 payload: Record<string, unknown>;
 issues: Array<{ code: string; message: string; fields?: string[] }>;
 reply: string | null;
 ai_reply?: string | null;
 created_by: string | null;
}

/** 假服务端的个人 AI 配置（内部保存明文仅用于测试「不回传」）。 */
export interface FakeAiUserConfig {
 id?: string;
 name?: string;
 enabled?: boolean;
 created_at?: string;
 updated_at?: string;
 protocol: string;
 base_url: string;
 model: string;
 api_key: string;
 reasoning_effort?: string;
 max_tokens_mode?: string;
 max_tokens?: number | null;
 timeout_mode?: string;
 timeout_seconds?: number | null;
 last_tested_at?: string;
 last_test_ok?: boolean;
 last_test_code?: string | null;
}

/** 假服务端的平台 AI 配置。 */
export interface FakeAiPlatformConfig {
 id?: string;
 name?: string;
 created_at?: string;
 updated_at?: string;
 enabled: boolean;
 protocol: string;
 base_url: string;
 model: string;
 api_key: string;
 reasoning_effort?: string;
 max_tokens_mode?: string;
 max_tokens?: number | null;
 timeout_mode?: string;
 timeout_seconds?: number | null;
 daily_limit: number;
 max_concurrency: number;
 last_tested_at?: string;
 last_test_ok?: boolean;
 last_test_code?: string | null;
 updated_by?: string | null;
}

/** 假服务端的生成任务。 */
export interface FakeAiJob {
 id: string;
 plan_id: string;
 user_id: string;
 source: 'personal' | 'platform';
 config_id?: string | null;
 model: string;
 client_mutation_id: string;
 status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
 draft_id: string | null;
 error_code: string | null;
 error_message: string | null;
 created_at: string;
 started_at: string | null;
 finished_at: string | null;
}

/** 被拦截请求记录（供断言）。 */
export interface RecordedRequest {
 method: string;
 path: string;
 body: unknown;
 query: Record<string, string>;
 auth: string | null;
}

/** seed 入参（允许只给部分集合）。 */
export interface SeedInput {
 users?: FakeUser[];
 members?: FakeMember[];
 plans?: FakePlan[];
 versions?: FakeVersion[];
 expenses?: FakeExpense[];
 shareLinks?: FakeShareLink[];
 invitations?: Array<{ id?: string; plan_id: string; role: string; token: string; expires_at: string }>;
 drafts?: FakeDraft[];
}

/* ── 内部状态 ─────────────────────────────────────────────────── */

interface FailRule {
 matcher: (req: { method: string; path: string }) => boolean;
 status: number;
 code: string;
 message: string;
}

const state = {
 users: [] as FakeUser[],
 members: [] as FakeMember[],
 plans: [] as FakePlan[],
 versions: [] as FakeVersion[],
 expenses: [] as FakeExpense[],
 shareLinks: [] as FakeShareLink[],
 invitations: [] as Array<{ id: string; plan_id: string; role: string; token: string; expires_at: string }>,
 drafts: [] as FakeDraft[],
 userAiConfigs: new Map<string, FakeAiUserConfig[]>(),
 platformAiProfiles: [] as FakeAiPlatformConfig[],
 platformAiSettings: { daily_limit: 10, max_concurrency: 1, updated_at: null as string | null, updated_by: null as string | null },
 aiJobs: [] as FakeAiJob[],
 tokens: new Map<string, string>(),
 requests: [] as RecordedRequest[],
 offline: false,
 failNext: [] as FailRule[],
};

let savedFetch: typeof globalThis.fetch | null = null;
let seq = 0;
let aiJobDelayMs = 30;

/** 生成稳定自增 id。 */
function nextId(prefix: string): string {
 seq += 1;
 return `${prefix}_${seq}`;
}

/** 当前 ISO 时间。 */
function now(): string {
 return new Date().toISOString();
}

/* ── 响应工具 ─────────────────────────────────────────────────── */

/** 200/201 JSON 响应。 */
function json(body: unknown, status = 200): Response {
 return new Response(JSON.stringify(body), {
 status,
 headers: { 'content-type': 'application/json' },
 });
}

/** 服务端嵌套错误响应 `{ error: { code, message, details, request_id } }`。 */
function errorRes(status: number, code: string, message: string, details: unknown = {}): Response {
 return json({ error: { code, message, details, request_id: 'test' } }, status);
}

/** 无内容响应。 */
function noContent(): Response {
 return new Response(null, { status: 204 });
}

/* ── wire 映射（行 → 服务端视图） ──────────────────────────────── */

/** 由 token 解析当前用户 id。 */
function userFromAuth(auth: string | null): string | null {
 if (!auth) return null;
 const token = auth.replace(/^Bearer\s+/i, '');
 return state.tokens.get(token) ?? null;
}

/** 当前用户在某计划内的成员（active）。 */
function memberOf(planId: string, userId: string | null): FakeMember | undefined {
 if (!userId) return undefined;
 return state.members.find((m) => m.plan_id === planId && m.user_id === userId && m.status === 'active');
}

/** 计划的生效版本。 */
function activeVersion(planId: string): FakeVersion | undefined {
 return state.versions.find((v) => v.plan_id === planId && v.is_active);
}

/** 由假计划行构造行程编译上下文。 */
function planContextOf(plan: FakePlan) {
 return tripPlanContextFromPlan({
 title: plan.name,
 origin: plan.origin,
 destinations: plan.destinations,
 start_date: plan.start_date,
 end_date: plan.end_date,
 headcount: plan.headcount,
 budget_low_cents: plan.budget_low_cents,
 budget_high_cents: plan.budget_high_cents,
 });
}

/** 编译行程作者态（与真实服务端同一套 core 管线）。 */
function compileForPlan(trip: Trip, plan: FakePlan) {
 return compileStoredTrip(trip, planContextOf(plan));
}

/** 成员视图。 */
function memberView(m: FakeMember, selfId: string | null): Record<string, unknown> {
 const isMe = m.id === selfId;
 return {
 id: m.id,
 plan_id: m.plan_id,
 display_name: m.display_name,
 role: m.role,
 avatar: m.avatar ?? null,
 contact: m.contact,
 contact_value: m.contact_value ?? null,
 joined_at: m.joined_at,
 status: m.status,
 seq: m.seq,
 is_me: isMe,
 };
}

/** 版本列表与当前生效版本。 */
function versionSummary(v: FakeVersion): Record<string, unknown> {
 return {
 id: v.id,
 version_no: v.version_no,
 source: v.source,
 import_level: v.import_level ?? null,
 note: v.note ?? null,
 fingerprint: v.fingerprint,
 contract_version: v.contract_version,
 renderer_version: v.renderer_version,
 is_active: v.is_active,
 kind: v.kind ?? 'version',
 derived_from_version_id: v.derived_from_version_id ?? null,
 created_by: v.created_by ?? null,
 created_at: v.created_at,
 };
}

/** 版本详情与当前版本。 */
function versionDetail(v: FakeVersion): Record<string, unknown> {
 return { ...versionSummary(v), data: v.data, trip: v.trip, phases: v.phases, import_report: {} };
}

/** 计划详情视图（PlanView）。 */
function planView(plan: FakePlan, userId: string | null): Record<string, unknown> {
 const mine = memberOf(plan.id, userId);
 const memberCount = state.members.filter((m) => m.plan_id === plan.id && m.status === 'active').length;
 return {
 id: plan.id,
 name: plan.name,
 subtitle: plan.subtitle ?? null,
 origin: plan.origin,
 destinations: plan.destinations,
 headcount: plan.headcount,
 headcount_pending: 0,
 start_date: plan.start_date ?? null,
 end_date: plan.end_date ?? null,
 days: null,
 budget_low_cents: plan.budget_low_cents ?? null,
 budget_high_cents: plan.budget_high_cents ?? null,
 currency: 'CNY',
 roles: [],
 preferences: plan.preferences ?? {},
 must_visit: [],
 avoid: [],
 special_needs: null,
 notes: plan.notes ?? null,
 active_version_id: activeVersion(plan.id)?.id ?? null,
 status: plan.status,
 revision: plan.revision,
 member_count: memberCount,
 created_at: plan.created_at,
 updated_at: plan.updated_at,
 deleted_at: plan.deleted_at ?? null,
 my_role: mine?.role ?? null,
 };
}

/** 计划摘要视图（P01）。 */
function planSummary(plan: FakePlan, userId: string | null): Record<string, unknown> {
 const mine = memberOf(plan.id, userId);
 const versions = state.versions.filter((v) => v.plan_id === plan.id);
 const numbered = versions.filter((v) => (v.kind ?? 'version') === 'version');
 const active = activeVersion(plan.id);
 const latestNo = numbered.reduce((max, v) => Math.max(max, v.version_no), 0);
 // 支出：participant 只统计自己付款或参与的。
 const restrictId = mine?.role === 'participant' ? mine.id : null;
 const expenseTotal = state.expenses
 .filter((e) => e.plan_id === plan.id && !e.deleted_at)
 .filter((e) => !restrictId || e.payer_id === restrictId || e.participants.includes(restrictId))
 .reduce((sum, e) => sum + e.amount, 0);
 const budgetItems = (active?.data['budget_items'] as Array<{ low?: number; high?: number }> | undefined) ?? [];
 const validBudget = budgetItems.filter((i) => typeof i.low === 'number' && typeof i.high === 'number');
 // 团队合计均价 avgOf(Σlow, Σhigh)，**与人数无关**（人数只影响 per_person）——
 // 与服务端 `summarizeEstimateYuan`（`summarizeBudget(...).avg`）同口径。
 const totalLow = validBudget.reduce((s, i) => s + (i.low ?? 0), 0);
 const totalHigh = validBudget.reduce((s, i) => s + (i.high ?? 0), 0);
 const budgetEstimate = validBudget.length ? avgOf(totalLow, totalHigh) : 0;
 return {
 id: plan.id,
 name: plan.name,
 subtitle: plan.subtitle ?? null,
 origin: plan.origin,
 destinations: plan.destinations,
 start_date: plan.start_date ?? null,
 end_date: plan.end_date ?? null,
 days: null,
 headcount: plan.headcount,
 member_count: state.members.filter((m) => m.plan_id === plan.id && m.status === 'active').length,
 active_version_id: active?.id ?? null,
 status: plan.status,
 revision: plan.revision,
 created_at: plan.created_at,
 updated_at: plan.updated_at,
 my_role: mine?.role ?? 'participant',
 budget_low_cents: plan.budget_low_cents ?? null,
 budget_high_cents: plan.budget_high_cents ?? null,
 latest_version_no: latestNo,
 itinerary_version_count: numbered.length,
 expense_total_cents: expenseTotal,
 budget_estimate_yuan: budgetEstimate,
 };
}

/** 分享链接元信息视图。 */
function shareLinkView(link: FakeShareLink): Record<string, unknown> {
 return {
 id: link.id,
 plan_id: link.plan_id,
 token: link.token,
 include_budget: link.include_budget,
 show_members: link.show_members,
 include_notes: link.include_notes,
 expires_at: link.expires_at ?? null,
 has_password: link.has_password,
 max_views: link.max_views ?? null,
 view_count: link.view_count,
 revoked: link.revoked,
 created_at: link.created_at,
 created_by: link.created_by,
 revoked_at: link.revoked_at ?? null,
 mode: link.mode,
 frozen_version_id: link.frozen_version_id ?? null,
 show_map: link.show_map,
 };
}

/** 公开分享 DTO（物理隔离：仅行程域）。 */
function publicDto(plan: FakePlan, link: FakeShareLink): Record<string, unknown> {
 const frozen = link.mode === 'frozen' && link.frozen_version_id
 ? state.versions.find((v) => v.id === link.frozen_version_id)
 : undefined;
 const v = frozen ?? activeVersion(plan.id) ?? state.versions.find((x) => x.plan_id === plan.id);
 const trip = (v?.data ?? {}) as Record<string, unknown>;
 const meta = (trip['meta'] as Record<string, unknown>) ?? {};
 const includeNotes = link.include_notes;
 const stripNote = <T extends Record<string, unknown>>(arr: T[]): T[] =>
 includeNotes ? arr : arr.map((item) => {
 const copy = { ...item };
 delete copy['note'];
 return copy;
 });
 const includeBudget = link.include_budget;
 const days = Array.isArray(trip['days']) ? (trip['days'] as Array<Record<string, unknown>>) : [];
 const budget = Array.isArray(trip['budget_items'])
 ? (trip['budget_items'] as Array<Record<string, unknown>>)
 : [];
 const overviewRaw = (trip['overview'] as Record<string, unknown> | undefined) ?? { kpis: [], route: [], decisions: [] };
 const overview = includeBudget
 ? overviewRaw
 : {
 ...overviewRaw,
 kpis: Array.isArray(overviewRaw['kpis'])
 ? (overviewRaw['kpis'] as Array<Record<string, unknown>>).filter((kpi) => kpi['label'] !== '预算估算')
 : [],
 };
 const staysRaw = Array.isArray(trip['stays']) ? (trip['stays'] as Array<Record<string, unknown>>) : [];
 const stays = includeBudget
 ? staysRaw
 : staysRaw.map((stay) => {
 const copy = { ...stay };
 delete copy['price_range'];
 return copy;
 });
 const placeInfosRaw = (trip['place_infos'] as Record<string, Record<string, unknown>> | undefined) ?? {};
 const placeInfos = includeBudget
 ? placeInfosRaw
 : Object.fromEntries(
 Object.entries(placeInfosRaw).map(([key, info]) => {
 const copy = { ...info };
 if (typeof copy['ticket_note'] === 'string') {
 const note = copy['ticket_note']
 .split('；')
 .filter((part) => !/^门票约\s/.test(part.trim()))
 .join('；');
 if (note) copy['ticket_note'] = note;
 else delete copy['ticket_note'];
 }
 return [key, copy];
 }),
 );
 const ratingsRaw = (trip['ratings'] as Record<string, Record<string, unknown>> | undefined) ?? {};
 const ratings = includeBudget
 ? ratingsRaw
 : Object.fromEntries(
 Object.entries(ratingsRaw).map(([key, rating]) => {
 const copy = { ...rating };
 delete copy['ticket'];
 return [key, copy];
 }),
 );
 const segmentsRaw = Array.isArray(trip['segments']) ? (trip['segments'] as Array<Record<string, unknown>>) : [];
 const segments = includeBudget
 ? segmentsRaw
 : segmentsRaw.map((segment) => {
 const copy = { ...segment };
 delete copy['cost_text'];
 return copy;
 });
 const phasesRaw = Array.isArray(v?.phases) ? (v!.phases as Array<Record<string, unknown>>) : [];
 const phases = includeBudget
 ? phasesRaw
 : phasesRaw.map((phase) => {
 const copy = { ...phase };
 delete copy['budget_total_low'];
 delete copy['budget_total_high'];
 return copy;
 });
 const dto: Record<string, unknown> = {
 plan_public: {
 title: (trip['title'] as string) ?? plan.name,
 meta: {
 headcount: (meta['travelers'] as number) ?? plan.headcount,
 origin: (meta['origin'] as string) ?? plan.origin,
 destinations: (meta['destinations'] as string[]) ?? plan.destinations,
 ...(typeof meta['date_from'] === 'string' ? { start_date: meta['date_from'] } : {}),
 ...(typeof meta['date_to'] === 'string' ? { end_date: meta['date_to'] } : {}),
 days: (meta['days'] as number) ?? days.length,
 nights: (meta['nights'] as number) ?? Math.max(0, days.length - 1),
 },
 ...(link.show_members
 ? {
 members: state.members
 .filter((m) => m.plan_id === plan.id && m.status === 'active')
 .map((m) => ({ display_name: m.display_name })),
 }
 : {}),
 },
 itinerary: {
 contract_version: (trip['contract_version'] as string) ?? '2.0',
 renderer_version: (trip['renderer_version'] as string) ?? '1.3',
 title: (trip['title'] as string) ?? plan.name,
 meta: trip['meta'] ?? {},
 overview,
 stays,
 reminders: trip['reminders'] ?? [],
 days: stripNote(days),
 places: trip['places'] ?? [],
 place_infos: placeInfos,
 ratings,
 meals: trip['meals'] ?? {},
 segments,
 transit_details: trip['transit_details'] ?? {},
 phases,
 },
 public_meta: {
 share_id: link.id,
 generated_at: now(),
 includes_budget: link.include_budget,
 show_members: link.show_members,
 include_notes: includeNotes,
 show_map: link.show_map,
 renderer_version: (trip['renderer_version'] as string) ?? '1.3',
 contract_version: (trip['contract_version'] as string) ?? '2.0',
 read_only: true,
 },
 };
 if (link.include_budget) dto['budget_items'] = stripNote(budget);
 return dto;
}

/** 账单视图。 */
function expenseView(e: FakeExpense): Record<string, unknown> {
 return { ...e };
}

/** 草稿视图（与服务端一致：首版 diff 为 null；冲突时给出 conflict_diff）。 */
function draftView(d: FakeDraft): Record<string, unknown> {
 const versions = state.versions.filter((v) => v.plan_id === d.plan_id);
 const currentRow = activeVersion(d.plan_id) ?? versions.reduce<FakeVersion | undefined>(
   (latest, v) => (!latest || v.version_no > latest.version_no ? v : latest),
   undefined,
 );
 const conflict =
   d.base_version_id !== null && currentRow && d.base_version_id !== currentRow.id
     ? {
         base_version_id: d.base_version_id,
         current_version_id: currentRow.id,
         base_version_no: d.base_version_no,
         current_version_no: currentRow.version_no,
       }
     : null;
 const baseRow = d.base_version_id
   ? versions.find((v) => v.id === d.base_version_id)
   : undefined;
 const currentConflictRow = conflict ? currentRow : undefined;
 return {
 id: d.id,
 plan_id: d.plan_id,
 base_version_id: d.base_version_id,
 base_version_no: d.base_version_no,
 status: d.status,
 source_channel: d.source_channel,
 created_at: d.created_at,
 expires_at: d.expires_at,
 expired: d.expired,
 adopted_version_id: d.adopted_version_id,
 trip: d.trip,
 payload: d.payload,
 issues: d.issues,
 reply: d.reply,
 ai_reply: d.ai_reply ?? null,
 created_by: d.created_by,
 conflict,
 diff: baseRow ? diffTrips(baseRow.data, d.payload) : null,
 conflict_diff: currentConflictRow ? diffTrips(currentConflictRow.data, d.payload) : null,
 };
}

/** 个人 AI 配置视图（永不包含明文 Key）。 */
function fakeUserAiView(config: FakeAiUserConfig | undefined): Record<string, unknown> {
 if (!config) {
 return {
 configured: false,
 protocol: null,
 base_url: '',
 model: '',
 has_key: false,
 key_hint: null,
 reasoning_effort: 'provider_default',
 max_tokens_mode: 'auto',
 max_tokens: null,
 timeout_mode: 'auto',
 timeout_seconds: null,
 last_test: { ok: null, code: null, tested_at: null },
 };
 }
 return {
 configured: true,
 protocol: config.protocol,
 base_url: config.base_url,
 model: config.model,
 has_key: Boolean(config.api_key),
 key_hint: config.api_key.length >= 8 ? `••••${config.api_key.slice(-4)}` : '••••',
 reasoning_effort: config.reasoning_effort ?? 'provider_default',
 max_tokens_mode: config.max_tokens_mode ?? 'auto',
 max_tokens: config.max_tokens ?? null,
 timeout_mode: config.timeout_mode ?? 'auto',
 timeout_seconds: config.timeout_seconds ?? null,
 last_test: config.last_tested_at
 ? { ok: Boolean(config.last_test_ok), code: config.last_test_code ?? null, tested_at: config.last_tested_at }
 : { ok: null, code: null, tested_at: null },
 };
}

/** 平台 AI 配置视图。 */
function fakePlatformAiView(config: FakeAiPlatformConfig | null): Record<string, unknown> {
 if (!config) {
 return {
 configured: false,
 enabled: false,
 protocol: null,
 base_url: '',
 model: '',
 has_key: false,
 key_hint: null,
 reasoning_effort: 'provider_default',
 max_tokens_mode: 'auto',
 max_tokens: null,
 timeout_mode: 'auto',
 timeout_seconds: null,
 daily_limit: 10,
 max_concurrency: 1,
 last_test: { ok: null, code: null, tested_at: null },
 updated_at: null,
 updated_by: null,
 };
 }
 return {
 configured: true,
 enabled: config.enabled,
 protocol: config.protocol,
 base_url: config.base_url,
 model: config.model,
 has_key: Boolean(config.api_key),
 key_hint: config.api_key.length >= 8 ? `••••${config.api_key.slice(-4)}` : '••••',
 reasoning_effort: config.reasoning_effort ?? 'provider_default',
 max_tokens_mode: config.max_tokens_mode ?? 'auto',
 max_tokens: config.max_tokens ?? null,
 timeout_mode: config.timeout_mode ?? 'auto',
 timeout_seconds: config.timeout_seconds ?? null,
 daily_limit: config.daily_limit,
 max_concurrency: config.max_concurrency,
 last_test: config.last_tested_at
 ? { ok: Boolean(config.last_test_ok), code: config.last_test_code ?? null, tested_at: config.last_tested_at }
 : { ok: null, code: null, tested_at: null },
 updated_at: config.updated_at ?? null,
 updated_by: config.updated_by ?? null,
 };
}

/** 假连通测试：Key 以 bad 开头则模拟鉴权失败。 */
function fakeAiGenerationFields(
  body: Record<string, unknown>,
  existing?: FakeAiUserConfig | FakeAiPlatformConfig,
): {
  reasoning_effort: string;
  max_tokens_mode: string;
  max_tokens: number | null;
  timeout_mode: string;
  timeout_seconds: number | null;
} {
  const reasoning = body['reasoning_effort'] !== undefined ? body['reasoning_effort'] : existing?.reasoning_effort;
  const maxMode = body['max_tokens_mode'] !== undefined ? body['max_tokens_mode'] : existing?.max_tokens_mode;
  const timeoutMode = body['timeout_mode'] !== undefined ? body['timeout_mode'] : existing?.timeout_mode;
  const maxTokens = body['max_tokens'] !== undefined ? body['max_tokens'] : existing?.max_tokens;
  const timeoutSeconds = body['timeout_seconds'] !== undefined ? body['timeout_seconds'] : existing?.timeout_seconds;
  return {
    reasoning_effort:
      typeof reasoning === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(reasoning)
        ? reasoning
        : 'provider_default',
    max_tokens_mode: maxMode === 'unlimited' || maxMode === 'custom' ? maxMode : 'auto',
    max_tokens: typeof maxTokens === 'number' && Number.isInteger(maxTokens) ? maxTokens : null,
    timeout_mode: timeoutMode === 'unlimited' || timeoutMode === 'custom' ? timeoutMode : 'auto',
    timeout_seconds: typeof timeoutSeconds === 'number' && Number.isInteger(timeoutSeconds) ? timeoutSeconds : null,
  };
}

function fakeUserProfileView(userId: string, c: FakeAiUserConfig): Record<string, unknown> {
 return { ...fakeUserAiView(c), id: c.id ?? `aiconf_u_${userId}`, name: c.name ?? '配置 1', enabled: Boolean(c.enabled), created_at: c.created_at ?? null, updated_at: c.updated_at ?? null };
}
function fakePlatformProfileView(c: FakeAiPlatformConfig): Record<string, unknown> {
 return { ...fakePlatformAiView({ ...c, daily_limit: state.platformAiSettings.daily_limit, max_concurrency: state.platformAiSettings.max_concurrency }), id: c.id ?? 'aiconf_p', name: c.name ?? '默认配置', enabled: c.enabled, created_at: c.created_at ?? null, updated_at: c.updated_at ?? null, updated_by: c.updated_by ?? null };
}
function fakeAiTest(body: Record<string, unknown>, savedKey?: string): Record<string, unknown> {
 const key = typeof body['api_key'] === 'string' && body['api_key'].trim() ? body['api_key'].trim() : savedKey ?? '';
 if (!key) {
 return { ok: false, code: 'AI_KEY_MISSING', message: '请先填写 API Key', latency_ms: 0, tested_at: now() };
 }
 if (key.startsWith('bad')) {
 return {
 ok: false,
 code: 'AI_AUTH_FAILED',
 message: 'AI 服务鉴权失败，请检查 API Key',
 latency_ms: 5,
 tested_at: now(),
 };
 }
 return { ok: true, code: null, message: '连接成功', latency_ms: 5, tested_at: now() };
}

/** 任务视图。 */
function fakeAiJobView(job: FakeAiJob): Record<string, unknown> {
 return { ...job, model: job.source === 'platform' ? null : job.model };
}

/** 为计划生成一份假的行程作者态数据（AI 生成草稿用）。 */
function buildFakeGeneratedTripV1(plan: FakePlan, daysInput?: number): Trip {
 let days = 2;
 if (plan.start_date && plan.end_date) {
 const diff = Date.parse(`${plan.end_date}T00:00:00Z`) - Date.parse(`${plan.start_date}T00:00:00Z`);
 if (Number.isFinite(diff) && diff >= 0) days = Math.floor(diff / 86_400_000) + 1;
 } else if (typeof daysInput === 'number' && daysInput >= 1) {
 days = daysInput;
 }
 const origin = plan.origin || '出发地';
 const destName = plan.destinations[0] ?? '目的地';
 const places: Record<string, TripPlace> = {
 home: { name: origin, type: 'city', city: origin },
 dest: { name: destName, type: 'area', city: destName },
 stay: { name: `${destName}住宿片区`, type: 'area', city: destName },
 };
 const rail = (from: string, to: string): TripMove => ({
 mode: 'rail',
 how: `高铁 ${from}→${to}`,
 cost: { low: 100, high: 200, basis: 'per_person' },
 });
 const list: Trip['days'] = [];
 for (let i = 0; i < days; i++) {
 const dayNo = i + 1;
 const isLast = i === days - 1;
 if (!isLast) {
 const steps: TripStep[] = [
 {
 id: `d${dayNo}-1`,
 place: 'dest',
 slot: 'morning',
 do: i === 0 ? `${destName}游览` : `${destName}深度游览`,
 ...(i === 0 ? { move: rail(origin, destName) } : {}),
 },
 { id: `d${dayNo}-2`, place: 'stay', slot: 'evening', do: '入住休息' },
 ];
 list.push({
 title: i === 0 ? `抵达${destName}` : `第 ${dayNo} 天`,
 steps,
 meals: { dinner: { text: '当地晚餐', cost: { low: 50, high: 100, basis: 'per_person' } } },
 night: { area: 'stay', cost: { low: 150, high: 300, basis: 'per_group' } },
 });
 } else if (days === 1) {
 list.push({
 title: `往返${destName}`,
 steps: [
 { id: `d${dayNo}-1`, place: 'dest', slot: 'morning', do: `${destName}游览`, move: rail(origin, destName) },
 { id: `d${dayNo}-2`, place: 'home', slot: 'evening', do: `返回${origin}`, move: rail(destName, origin) },
 ],
 });
 } else {
 list.push({
 title: `返回${origin}`,
 steps: [
 { id: `d${dayNo}-1`, place: 'dest', slot: 'morning', do: `${destName}自由活动` },
 { id: `d${dayNo}-2`, place: 'home', slot: 'evening', do: `返回${origin}`, move: rail(destName, origin) },
 ],
 });
 }
 }
 return { v: 1, title: plan.name, places, days: list };
}

const FAKE_CATALOG_FETCHED_AT = '2026-12-23T08:44:00.000Z';
const fakeAiCatalogMeta: {
 origin: 'bundled' | 'cache' | 'remote';
 lastAttemptAt: string | null;
 lastError: string | null;
 refreshing: boolean;
 autoRefresh: { enabled: boolean; intervalHours: number };
} = {
 origin: 'cache',
 lastAttemptAt: null,
 lastError: null,
 refreshing: false,
 autoRefresh: { enabled: true, intervalHours: 24 },
};

function fakeAiCatalogView(): Record<string, unknown> {
 const { autoRefresh } = fakeAiCatalogMeta;
 return {
 catalog: {
  v: 1,
  source: 'https://models.dev/api.json',
  fetchedAt: FAKE_CATALOG_FETCHED_AT,
  signatures: ['effort:low,high,max'],
  providers: [
   {
    id: 'opencode-go',
    api: 'https://opencode.ai/inference/go/openai/v1',
    models: { 'deepseek-v4.1-flash': [0, 384000] },
   },
  ],
 },
 meta: {
  origin: fakeAiCatalogMeta.origin,
  source: 'https://models.dev/api.json',
  fetchedAt: FAKE_CATALOG_FETCHED_AT,
  providers: 1,
  models: 1,
  lastAttemptAt: fakeAiCatalogMeta.lastAttemptAt,
  lastError: fakeAiCatalogMeta.lastError,
  refreshing: fakeAiCatalogMeta.refreshing,
  autoRefresh: { ...autoRefresh },
  nextRefreshAt: autoRefresh.enabled
   ? new Date(Date.now() + autoRefresh.intervalHours * 3_600_000).toISOString()
   : null,
 },
 };
}

/** 个人 AI 配置子路由（已登录）。 */
function fakeUserAiRoute(ctx: Ctx): Response | null {
 const { method, path, body, userId } = ctx;
 if (!userId) return null;
 const list = () => state.userAiConfigs.get(userId) ?? [];
 const idOf = (c: FakeAiUserConfig) => c.id ?? `aiconf_u_${userId}`;
 const view = (c: FakeAiUserConfig) => fakeUserProfileView(userId, c);
 if (path === '/api/me/ai-configs' && method === 'GET') return json(list().map(view));
 if (path === '/api/me/ai-configs' && method === 'POST') {
  const apiKey = typeof body['api_key'] === 'string' ? body['api_key'].trim() : '';
  if (!apiKey) return errorRes(400, 'AI_KEY_MISSING', '首次配置必须填写 API Key');
  const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : `配置 ${list().length + 1}`;
  const c: FakeAiUserConfig = { id: nextId('aiconf_u'), name, enabled: false, created_at: now(), updated_at: now(), protocol: String(body['protocol'] ?? 'openai_chat'), base_url: String(body['base_url'] ?? '').replace(/\/+$/, ''), model: String(body['model'] ?? ''), api_key: apiKey, ...fakeAiGenerationFields(body) };
  state.userAiConfigs.set(userId, [...list(), c]);
  return json(view(c));
 }
 const one = /^\/api\/me\/ai-configs\/([^/]+)(?:\/(enable|disable))?$/.exec(path);
 if (one && one[1]) {
  const id = decodeURIComponent(one[1]);
  const action = one[2];
  const current = list();
  const existing = current.find((c) => idOf(c) === id);
  if (!existing) return errorRes(404, 'NOT_FOUND', 'AI 配置不存在');
  if (action === 'enable' && method === 'POST') {
   const next = current.map((c) => (idOf(c) === id ? { ...c, enabled: true, updated_at: now() } : { ...c, enabled: false }));
   state.userAiConfigs.set(userId, next);
   return json(view(next.find((c) => idOf(c) === id)!));
  }
  if (action === 'disable' && method === 'POST') {
   const next = current.map((c) => (idOf(c) === id ? { ...c, enabled: false, updated_at: now() } : c));
   state.userAiConfigs.set(userId, next);
   return json(view(next.find((c) => idOf(c) === id)!));
  }
  if (!action && method === 'PUT') {
   const apiKey = typeof body['api_key'] === 'string' ? body['api_key'].trim() : '';
   const updated: FakeAiUserConfig = { ...existing, name: typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : existing.name, protocol: String(body['protocol'] ?? existing.protocol), base_url: String(body['base_url'] ?? existing.base_url).replace(/\/+$/, ''), model: String(body['model'] ?? existing.model), api_key: apiKey || existing.api_key, updated_at: now(), last_tested_at: undefined, ...fakeAiGenerationFields(body, existing) };
   state.userAiConfigs.set(userId, current.map((c) => (idOf(c) === id ? updated : c)));
   return json(view(updated));
  }
  if (!action && method === 'DELETE') {
   state.userAiConfigs.set(userId, current.filter((c) => idOf(c) !== id));
   return noContent();
  }
 }
 if (path === '/api/me/ai-config/test' && method === 'POST') {
  const wanted = typeof body['config_id'] === 'string' ? body['config_id'] : null;
  const existing = wanted ? list().find((c) => idOf(c) === wanted) : list().find((c) => c.enabled);
  const result = fakeAiTest(body, existing?.api_key);
  if (existing && !(typeof body['api_key'] === 'string' && body['api_key'].trim())) {
   existing.last_tested_at = String(result['tested_at']);
   existing.last_test_ok = Boolean(result['ok']);
   existing.last_test_code = (result['code'] as string | null) ?? null;
  }
  return json(result);
 }
 if (path === '/api/ai-catalog' && method === 'GET') {
 return json(fakeAiCatalogView());
 }
 if (path === '/api/ai-catalog/refresh' && method === 'POST') {
 const user = state.users.find((u) => u.id === userId);
 if (!user || user.platform_role !== 'super_admin') {
  return errorRes(403, 'FORBIDDEN', '普通用户无权维护模型目录');
 }
 fakeAiCatalogMeta.origin = 'remote';
 fakeAiCatalogMeta.lastAttemptAt = now();
 fakeAiCatalogMeta.lastError = null;
 return json(fakeAiCatalogView());
 }
 return null;
}

/** 生成相关子路由（已登录）。 */
function fakeAiGenerationRoute(ctx: Ctx): Response | null {
 const { method, path, body, userId } = ctx;
 if (!userId) return null;

 const options = /^\/api\/plans\/([^/]+)\/ai-options$/.exec(path);
 if (options && method === 'GET') {
 const planId = options[1]!;
 const member = memberOf(planId, userId);
 if (!member) return errorRes(403, 'FORBIDDEN', '你不是该旅行的成员');
 const personal = (state.userAiConfigs.get(userId) ?? []).find((c) => c.enabled);
 const platform = state.platformAiProfiles.find((c) => c.enabled);
 const platformAvailable = Boolean(platform);
 const used = state.aiJobs.filter((j) => j.user_id === userId && j.source === 'platform').length;
 const remaining = platform && platformAvailable ? Math.max(0, state.platformAiSettings.daily_limit - used) : null;
 return json({
 personal_configured: Boolean(personal),
 personal_model: personal?.model ?? null,
 platform_available: platformAvailable,
 platform_remaining: remaining,
 default_source: personal ? 'personal' : platformAvailable ? 'platform' : null,
 can_generate: member.role === 'owner' || member.role === 'admin',
 max_days: 30,
 max_extra_requirements: 2000,
 geocoding_enabled: true,
 });
 }

 const create = /^\/api\/plans\/([^/]+)\/ai-generations$/.exec(path);
 if (create && method === 'POST') {
 const planId = create[1]!;
 const member = memberOf(planId, userId);
 if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
 return errorRes(403, 'FORBIDDEN', '只有计划拥有者或管理可以发起平台内生成');
 }
 const plan = state.plans.find((p) => p.id === planId);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 const source = String(body['source'] ?? '');
 if (source !== 'personal' && source !== 'platform') {
 return errorRes(400, 'VALIDATION_FAILED', '生成来源不合法');
 }
 const mutationId = String(body['client_mutation_id'] ?? '');
 const existing = state.aiJobs.find(
 (j) => j.user_id === userId && j.client_mutation_id === mutationId && mutationId !== '',
 );
 if (existing) return json(fakeAiJobView(existing));

 let model = '';
 let configId: string | null = null;
 if (source === 'personal') {
 const config = (state.userAiConfigs.get(userId) ?? []).find((c) => c.enabled);
 if (!config) return errorRes(409, 'AI_NOT_CONFIGURED', '尚未配置个人 AI 服务，请先到个人管理填写');
 if (state.aiJobs.some((j) => j.user_id === userId && j.source === 'personal' && (j.status === 'queued' || j.status === 'running'))) {
 return errorRes(409, 'AI_BUSY', '你还有生成任务在进行中，请等它结束');
 }
 model = config.model;
 configId = config.id ?? 'aiconf_u_legacy';
 } else {
 const config = state.platformAiProfiles.find((c) => c.enabled);
 if (!config) return errorRes(409, 'AI_NOT_CONFIGURED', '平台 AI 生成暂未开放');
 const used = state.aiJobs.filter((j) => j.user_id === userId && j.source === 'platform').length;
 if (used >= state.platformAiSettings.daily_limit) {
 return errorRes(429, 'AI_QUOTA_EXCEEDED', `今日平台生成次数已用完（每人每天 ${state.platformAiSettings.daily_limit} 次）`);
 }
 if (
 state.aiJobs.filter(
 (j) => j.user_id === userId && j.source === 'platform' && (j.status === 'queued' || j.status === 'running'),
 ).length >= state.platformAiSettings.max_concurrency
 ) {
 return errorRes(409, 'AI_BUSY', '你还有平台生成任务在进行中，请等它结束');
 }
 model = config.model;
 configId = config.id ?? 'aiconf_p';
 }
 if (plan.destinations.length === 0) {
 return errorRes(400, 'PLAN_INFO_INCOMPLETE', '请先在计划资料中填写至少一个目的地');
 }
 const jobId = nextId('aigen');
 const job: FakeAiJob = {
 id: jobId,
 plan_id: planId,
 user_id: userId,
 source,
 config_id: configId,
 model,
 client_mutation_id: mutationId,
 status: 'queued',
 draft_id: null,
 error_code: null,
 error_message: null,
 created_at: now(),
 started_at: null,
 finished_at: null,
 };
 state.aiJobs.push(job);
 const daysInput = typeof body['days'] === 'number' ? body['days'] : undefined;
 setTimeout(() => {
 if (job.status !== 'queued' && job.status !== 'running') return;
 job.status = 'running';
 job.started_at = now();
 setTimeout(() => {
 if (job.status !== 'running') return;
 const versions = state.versions.filter((v) => v.plan_id === planId);
 const requestedBaseId = typeof body['base_version_id'] === 'string' ? body['base_version_id'] : null;
 const baseVersion = requestedBaseId
   ? versions.find((v) => v.id === requestedBaseId)
   : activeVersion(planId);
 let generated: Trip;
 try {
 generated = compileForPlan(buildFakeGeneratedTripV1(plan, daysInput), plan).trip;
 } catch (error) {
 job.status = 'failed';
 job.error_code = 'AI_OUTPUT_INVALID';
 job.error_message = error instanceof Error ? error.message : '生成结果无效';
 job.finished_at = now();
 return;
 }
 const compiled = compileForPlan(generated, plan);
 const draft: FakeDraft = {
 id: nextId('draft'),
 plan_id: planId,
 base_version_id: baseVersion?.id ?? null,
 base_version_no: baseVersion?.version_no ?? 0,
 status: 'pending',
 source_channel: 'platform_ai',
 created_at: now(),
 expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
 expired: false,
 adopted_version_id: null,
 trip: compiled.trip,
 payload: compiled.view as unknown as Record<string, unknown>,
 issues: [],
 reply: null,
 created_by: member.id,
 };
 state.drafts.push(draft);
 job.draft_id = draft.id;
 job.status = 'succeeded';
 job.finished_at = now();
 }, Math.max(1, aiJobDelayMs));
 }, 1);
 return json(fakeAiJobView(job), 202);
 }

 const active = /^\/api\/plans\/([^/]+)\/ai-generations\/active$/.exec(path);
 if (active && method === 'GET') {
 const planId = active[1]!;
 const member = memberOf(planId, userId);
 if (!member) return errorRes(403, 'FORBIDDEN', '你不是该旅行的成员');
 const job = state.aiJobs.find(
 (j) =>
 j.user_id === userId &&
 j.plan_id === planId &&
 (j.status === 'queued' || j.status === 'running' || (j.status as string) === 'finalizing'),
 );
 return json({ job: job ? fakeAiJobView(job) : null });
 }

 const jobGet = /^\/api\/ai-generations\/([^/]+)$/.exec(path);
 if (jobGet && method === 'GET') {
 const job = state.aiJobs.find((j) => j.id === jobGet[1] && j.user_id === userId);
 if (!job) return errorRes(404, 'NOT_FOUND', '生成任务不存在');
 return json(fakeAiJobView(job));
 }
 const jobCancel = /^\/api\/ai-generations\/([^/]+)\/cancel$/.exec(path);
 if (jobCancel && method === 'POST') {
 const job = state.aiJobs.find((j) => j.id === jobCancel[1] && j.user_id === userId);
 if (!job) return errorRes(404, 'NOT_FOUND', '生成任务不存在');
 if (job.status === 'cancelled') return json(fakeAiJobView(job));
 if (job.status === 'succeeded' || job.status === 'failed') {
 return errorRes(409, 'AI_JOB_FINISHED', '任务已结束，无法取消');
 }
 job.status = 'cancelled';
 job.finished_at = now();
 return json(fakeAiJobView(job));
 }
 return null;
}

/* ── 路由 ─────────────────────────────────────────────────────── */

interface Ctx {
 method: string;
 path: string;
 query: Record<string, string>;
 body: Record<string, unknown>;
 userId: string | null;
 auth: string | null;
}

/** 从请求体里读字符串数组。 */
function asStringArray(value: unknown): string[] {
 return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 主路由：返回 Response。 */
async function route(ctx: Ctx): Promise<Response> {
 const { method, path, body, userId } = ctx;

 // 健康检查
 if (path === '/api/health' && method === 'GET') return json({ status: 'ok' });

 // ── 认证 ──
 if (path === '/api/auth/register' && method === 'POST') {
 const email = String(body['email'] ?? '');
 if (state.users.some((u) => u.email === email)) {
 return errorRes(409, 'EMAIL_TAKEN', '该邮箱已被注册');
 }
 const user: FakeUser = {
 id: nextId('u'),
 email,
 display_name: String(body['display_name'] ?? ''),
 platform_role: 'user',
 status: 'active',
 created_at: now(),
 };
 state.users.push(user);
 const token = `tok_${user.id}`;
 state.tokens.set(token, user.id);
 return json({ token, user }, 201);
 }
 if (path === '/api/auth/login' && method === 'POST') {
 const user = state.users.find((u) => u.email === String(body['email'] ?? ''));
 if (!user) return errorRes(401, 'INVALID_CREDENTIALS', '邮箱或密码不正确');
 const token = `tok_${user.id}`;
 state.tokens.set(token, user.id);
 return json({ token, user });
 }
 if (path === '/api/auth/logout' && method === 'POST') {
 if (ctx.auth) state.tokens.delete(ctx.auth.replace(/^Bearer\s+/i, ''));
 return noContent();
 }
 if (path === '/api/me' && method === 'GET') {
 if (!userId) return errorRes(401, 'UNAUTHORIZED', '未登录');
 const user = state.users.find((u) => u.id === userId);
 if (!user) return errorRes(401, 'UNAUTHORIZED', '未登录');
 if (user.status === 'banned') {
 return errorRes(
 403,
 'FORBIDDEN',
 `账号已被封禁${user.banned_until ? `（至 ${user.banned_until}）` : '（永久）'}`,
 { reason: 'account_banned', ...(user.banned_until ? { banned_until: user.banned_until } : {}) },
 );
 }
 const memberships = state.members.filter((m) => m.user_id === userId);
 return json({ user, memberships });
 }

 // ── 平台管理 ──
 if (path.startsWith('/api/admin/')) {
 const user = state.users.find((u) => u.id === userId);
 if (!user || user.platform_role !== 'super_admin') {
 return errorRes(403, 'FORBIDDEN', '普通用户无权访问平台管理接口');
 }
 return adminRoute(ctx);
 }

 // ── 草稿（采纳/打回不依赖 planId 前缀） ──
 const draftAdopt = /^\/api\/drafts\/([^/]+)\/adopt$/.exec(path);
 if (draftAdopt && method === 'POST') return adoptDraft(draftAdopt[1]!);
 const draftReject = /^\/api\/drafts\/([^/]+)\/reject$/.exec(path);
 if (draftReject && method === 'POST') {
 const d = state.drafts.find((x) => x.id === draftReject[1]);
 if (!d) return errorRes(404, 'NOT_FOUND', '草稿不存在');
 d.status = 'rejected';
 d.reply = typeof body['reply'] === 'string' ? body['reply'] : null;
 return json(draftView(d));
 }
 const draftGet = /^\/api\/drafts\/([^/]+)$/.exec(path);
 if (draftGet && method === 'GET') {
 const d = state.drafts.find((x) => x.id === draftGet[1]);
 if (!d) return errorRes(404, 'NOT_FOUND', '草稿不存在');
 return json(draftView(d));
 }

 // ── 公开分享（匿名） ──
 const pub = /^\/api\/public\/plans\/([^/]+)$/.exec(path);
 if (pub && method === 'GET') {
 const link = state.shareLinks.find((l) => l.token === pub[1]);
 if (!link) return errorRes(404, 'NOT_FOUND', '分享链接不存在');
 if (link.revoked) return errorRes(410, 'LINK_REVOKED', '分享链接已撤销');
 if (link.expires_at && new Date(link.expires_at).getTime() < Date.now()) {
 return errorRes(410, 'LINK_EXPIRED', '分享链接已过期');
 }
 if (link.has_password) {
 const pwd = ctx.query['_pwd'];
 if (pwd !== link.password) return errorRes(401, 'PASSWORD_REQUIRED', '该链接需要访问密码');
 }
 const plan = state.plans.find((p) => p.id === link.plan_id);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 link.view_count += 1;
 return json(publicDto(plan, link));
 }

 // ── 计划域（以下需登录） ──
 if (!userId) return errorRes(401, 'UNAUTHORIZED', '未登录');

 // 个人 AI 配置与平台内生成（仅登录用户）
 const userAiResponse = fakeUserAiRoute(ctx);
 if (userAiResponse) return userAiResponse;
 const generationResponse = fakeAiGenerationRoute(ctx);
 if (generationResponse) return generationResponse;

 if (path === '/api/plans' && method === 'GET') {
 const mine = state.members.filter((m) => m.user_id === userId && m.status === 'active').map((m) => m.plan_id);
 const list = state.plans
 .filter((p) => !p.deleted_at && (mine.includes(p.id) || p.owner_user_id === userId))
 .sort((a, b) => b.created_at.localeCompare(a.created_at))
 .map((p) => planSummary(p, userId));
 return json(list);
 }
 if (path === '/api/plans' && method === 'POST') {
 const created = createPlan(body, userId);
 return json(created, 201);
 }

 const planRestore = /^\/api\/plans\/([^/]+)\/restore$/.exec(path);
 if (planRestore && method === 'POST') {
 const plan = state.plans.find((p) => p.id === planRestore[1]);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 delete plan.deleted_at;
 plan.updated_at = now();
 return json(planView(plan, userId));
 }
 const planTransfer = /^\/api\/plans\/([^/]+)\/transfer-ownership$/.exec(path);
 if (planTransfer && method === 'POST') {
 const plan = state.plans.find((p) => p.id === planTransfer[1]);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 const target = state.members.find((m) => m.id === String(body['to_member_id'] ?? ''));
 if (!target) return errorRes(404, 'NOT_FOUND', '目标成员不存在');
 const owner = state.members.find((m) => m.plan_id === plan.id && m.role === 'owner');
 if (owner) owner.role = 'admin';
 target.role = 'owner';
 plan.owner_user_id = target.user_id;
 plan.updated_at = now();
 return json(planView(plan, userId));
 }

 // 草稿创建（plan 域）
 const draftsCreate = /^\/api\/plans\/([^/]+)\/drafts$/.exec(path);
 if (draftsCreate && method === 'POST') return createDraft(draftsCreate[1]!, body, userId);

 // 行程
 // 未绑定的测试服务端不暴露同步基线，供未绑定写路径回落到旧路由。
 const syncBaseline = /^\/api\/plans\/([^/]+)\/sync-commands\/baseline$/.exec(path);
 if (syncBaseline && method === 'GET') {
 return errorRes(409, 'CONFLICT', '计划尚未绑定', { reason: 'plan_not_bound' });
 }
 const itin = /^\/api\/plans\/([^/]+)\/itinerary$/.exec(path);
 if (itin && method === 'GET') {
 const planId = itin[1]!;
 const versions = state.versions
  .filter((v) => v.plan_id === planId && (v.kind ?? 'version') === 'version')
  .sort((a, b) => b.version_no - a.version_no);
 const active = activeVersion(planId);
 return json({
 versions: versions.map(versionSummary),
 active: active ? versionSummary(active) : null,
 data: active?.data ?? null,
 trip: active?.trip ?? null,
 phases: active?.phases ?? [],
 });
 }
 const itinVersion = /^\/api\/plans\/([^/]+)\/itinerary\/versions\/([^/]+)$/.exec(path);
 if (itinVersion && method === 'GET') {
 const v = state.versions.find((x) => x.plan_id === itinVersion[1] && x.id === itinVersion[2]);
 if (!v) return errorRes(404, 'NOT_FOUND', '行程版本不存在');
 return json(versionDetail(v));
 }
 if (itinVersion && method === 'DELETE') {
 const idx = state.versions.findIndex((x) => x.plan_id === itinVersion[1] && x.id === itinVersion[2]);
 if (idx >= 0) state.versions.splice(idx, 1);
 return noContent();
 }
 const itinCreate = /^\/api\/plans\/([^/]+)\/itinerary\/versions$/.exec(path);
 if (itinCreate && method === 'POST') return createVersion(itinCreate[1]!, body, userId);
 const phasesPut = /^\/api\/plans\/([^/]+)\/phases$/.exec(path);
 if (phasesPut && method === 'PUT') return json(Array.isArray(body['phases']) ? body['phases'] : []);

 // 成员
 const membersList = /^\/api\/plans\/([^/]+)\/members$/.exec(path);
 if (membersList && method === 'GET') {
 const planId = membersList[1]!;
 const selfMember = memberOf(planId, userId);
 const rows = state.members
 .filter((m) => m.plan_id === planId)
 .sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : a.seq - b.seq));
 return json(rows.map((m) => memberView(m, selfMember?.id ?? null)));
 }
 const inviteCreate = /^\/api\/plans\/([^/]+)\/members\/invitations$/.exec(path);
 if (inviteCreate && method === 'POST') {
 const token = `inv_${nextId('t')}`;
 const inv = {
 id: nextId('inv'),
 plan_id: inviteCreate[1]!,
 role: String(body['role'] ?? 'participant'),
 token,
 expires_at: new Date(Date.now() + 86400000).toISOString(),
 };
 state.invitations.push(inv);
 return json({ id: inv.id, token, url: `/invite/${token}`, expires_at: inv.expires_at }, 201);
 }
 const memberPatch = /^\/api\/plans\/([^/]+)\/members\/([^/]+)$/.exec(path);
 if (memberPatch && method === 'PATCH') {
 const m = state.members.find((x) => x.plan_id === memberPatch[1] && x.id === memberPatch[2]);
 if (!m) return errorRes(404, 'NOT_FOUND', '成员不存在');
 m.role = (body['role'] as FakeMember['role']) ?? m.role;
 return json(memberView(m, memberOf(m.plan_id, userId)?.id ?? null));
 }
 if (memberPatch && method === 'DELETE') {
 const m = state.members.find((x) => x.plan_id === memberPatch[1] && x.id === memberPatch[2]);
 if (m) m.status = 'exited';
 return noContent();
 }

 // 账单
 const expList = /^\/api\/plans\/([^/]+)\/expenses$/.exec(path);
 if (expList && method === 'GET') return json(listExpenses(expList[1]!, userId));
 if (expList && method === 'POST') return createExpense(expList[1]!, body);
 const expSummary = /^\/api\/plans\/([^/]+)\/expenses\/summary$/.exec(path);
 if (expSummary && method === 'GET') return json({ groups: [] });
 const expMine = /^\/api\/plans\/([^/]+)\/expenses\/mine$/.exec(path);
 if (expMine && method === 'GET') return json({ balances: [], my_expenses: [], to_pay: 0, to_receive: 0 });
 const settlement = /^\/api\/plans\/([^/]+)\/settlement$/.exec(path);
 if (settlement && method === 'GET') {
 return json({ balances: [], transfers: [], member_count: 0 });
 }
 const expRestore = /^\/api\/plans\/([^/]+)\/expenses\/([^/]+)\/restore$/.exec(path);
 if (expRestore && method === 'POST') {
 const e = state.expenses.find((x) => x.plan_id === expRestore[1] && x.id === expRestore[2]);
 if (!e) return errorRes(404, 'NOT_FOUND', '账单不存在');
 delete e.deleted_at;
 e.revision += 1;
 return json(expenseView(e));
 }
 const expItem = /^\/api\/plans\/([^/]+)\/expenses\/([^/]+)$/.exec(path);
 if (expItem && method === 'PATCH') {
 const e = state.expenses.find((x) => x.plan_id === expItem[1] && x.id === expItem[2]);
 if (!e) return errorRes(404, 'NOT_FOUND', '账单不存在');
 Object.assign(e, pickExpenseWrite(body), { revision: e.revision + 1, updated_at: now() });
 return json(expenseView(e));
 }
 if (expItem && method === 'DELETE') {
 const e = state.expenses.find((x) => x.plan_id === expItem[1] && x.id === expItem[2]);
 if (e) e.deleted_at = now();
 return noContent();
 }

 // 分享链接：管理角色看/撤销全部；其他成员可创建，只看/撤销自己创建的。
 const shareList = /^\/api\/plans\/([^/]+)\/share-links$/.exec(path);
 if (shareList && method === 'GET') {
 const self = memberOf(shareList[1]!, userId);
 if (!self) return errorRes(403, 'FORBIDDEN', '你不是该旅行的成员');
 const canManageAll = self.role === 'owner' || self.role === 'admin';
 return json(
 state.shareLinks
 .filter((l) => l.plan_id === shareList[1] && (canManageAll || l.created_by === self.id))
 .map(shareLinkView),
 );
 }
 if (shareList && method === 'POST') {
 const self = memberOf(shareList[1]!, userId);
 if (!self) return errorRes(403, 'FORBIDDEN', '你不是该旅行的成员');
 const canManageAll = self.role === 'owner' || self.role === 'admin';
 const effectiveBody = canManageAll ? body : { ...body, show_members: false };
 return createShareLink(shareList[1]!, effectiveBody, self.id);
 }
 const shareRevoke = /^\/api\/plans\/([^/]+)\/share-links\/([^/]+)$/.exec(path);
 if (shareRevoke && method === 'DELETE') {
 const self = memberOf(shareRevoke[1]!, userId);
 if (!self) return errorRes(403, 'FORBIDDEN', '你不是该旅行的成员');
 const l = state.shareLinks.find((x) => x.plan_id === shareRevoke[1] && x.id === shareRevoke[2]);
 if (!l) return errorRes(404, 'NOT_FOUND', '分享链接不存在');
 const canManageAll = self.role === 'owner' || self.role === 'admin';
 if (!canManageAll && l.created_by !== self.id) {
 return errorRes(403, 'FORBIDDEN', '只能撤销自己创建的分享链接');
 }
 l.revoked = true;
 l.revoked_at = now();
 return noContent();
 }

 // 计划详情 / 更新 / 删除（放最后，避免吞掉子路由）
 const planItem = /^\/api\/plans\/([^/]+)$/.exec(path);
 if (planItem) {
 const plan = state.plans.find((p) => p.id === planItem[1]);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 if (method === 'GET') return json(planView(plan, userId));
 if (method === 'PATCH') {
 applyPlanPatch(plan, body);
 return json(planView(plan, userId));
 }
 if (method === 'DELETE') {
 plan.deleted_at = now();
 return noContent();
 }
 }

 return errorRes(404, 'NOT_FOUND', `接口不存在：${method} ${path}`);
}

/* ── 业务小工具 ───────────────────────────────────────────────── */

/** 从创建请求体落地一个计划 + owner 成员。 */
function createPlan(body: Record<string, unknown>, userId: string): Record<string, unknown> {
 const id = nextId('plan');
 const preferences = (body['preferences'] as FakePlan['preferences']) ?? {};
 const plan: FakePlan = {
 id,
 owner_user_id: userId,
 name: String(body['name'] ?? '未命名计划'),
 origin: String(body['origin'] ?? ''),
 destinations: asStringArray(body['destinations']),
 headcount: typeof body['headcount'] === 'number' ? body['headcount'] : 1,
 ...(typeof body['start_date'] === 'string' && body['start_date'] ? { start_date: body['start_date'] } : {}),
 ...(typeof body['end_date'] === 'string' && body['end_date'] ? { end_date: body['end_date'] } : {}),
 ...(typeof body['budget_low_cents'] === 'number' ? { budget_low_cents: body['budget_low_cents'] } : {}),
 ...(typeof body['budget_high_cents'] === 'number' ? { budget_high_cents: body['budget_high_cents'] } : {}),
 ...(typeof body['notes'] === 'string' ? { notes: body['notes'] } : {}),
 preferences,
 revision: 1,
 status: 'active',
 created_at: now(),
 updated_at: now(),
 };
 state.plans.push(plan);
 const user = state.users.find((u) => u.id === userId);
 state.members.push({
 id: nextId('mem'),
 plan_id: id,
 user_id: userId,
 display_name: user?.display_name ?? '我',
 role: 'owner',
 contact: 'none',
 joined_at: now(),
 status: 'active',
 seq: 1,
 });
 return planView(plan, userId);
}

/** 应用计划补丁（wire 字段名）。 */
function applyPlanPatch(plan: FakePlan, body: Record<string, unknown>): void {
 if (typeof body['name'] === 'string') plan.name = body['name'];
 if (typeof body['origin'] === 'string') plan.origin = body['origin'];
 if (Array.isArray(body['destinations'])) plan.destinations = asStringArray(body['destinations']);
 if (typeof body['headcount'] === 'number') plan.headcount = body['headcount'];
 if (typeof body['start_date'] === 'string') plan.start_date = body['start_date'];
 if (typeof body['end_date'] === 'string') plan.end_date = body['end_date'];
 if (typeof body['notes'] === 'string') plan.notes = body['notes'];
 if (typeof body['budget_low_cents'] === 'number') plan.budget_low_cents = body['budget_low_cents'];
 if (typeof body['budget_high_cents'] === 'number') plan.budget_high_cents = body['budget_high_cents'];
 if (body['preferences'] && typeof body['preferences'] === 'object') {
 plan.preferences = body['preferences'] as FakePlan['preferences'];
 }
 plan.revision += 1;
 plan.updated_at = now();
}

/** 新建行程版本：接受 ops（相对基准作者态）或整份行程 payload。 */
function createVersion(planId: string, body: Record<string, unknown>, userId: string): Response {
 const plan = state.plans.find((p) => p.id === planId);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 const versions = state.versions.filter((v) => v.plan_id === planId);
 const ops = Array.isArray(body['ops']) ? (body['ops'] as TripOp[]) : null;
 const payload = body['payload'];
 let baseTrip: Trip | null = null;
 if (ops) {
 const requestedBaseId = typeof body['base_version_id'] === 'string' ? body['base_version_id'] : null;
 const base = requestedBaseId ? versions.find((v) => v.id === requestedBaseId) : activeVersion(planId);
 if (!base?.trip) return errorRes(409, 'CONFLICT', '基准版本没有可用的行程作者态');
 try {
 baseTrip = applyTripOps(base.trip, ops);
 } catch (error) {
 return errorRes(400, 'VALIDATION_FAILED', error instanceof TripOpError ? error.message : '补丁无法应用');
 }
 } else if (isTripV1(payload)) {
 baseTrip = payload;
 } else {
 return errorRes(400, 'VALIDATION_FAILED', '请求必须提供行程 payload 或 ops 补丁');
 }
 let compiled: ReturnType<typeof compileForPlan>;
 try {
 compiled = compileForPlan(baseTrip, plan);
 } catch (error) {
 return errorRes(400, 'VALIDATION_FAILED', error instanceof Error ? error.message : '行程校验未通过');
 }
 const kind: 'version' | 'snapshot' = body['kind'] === 'snapshot' ? 'snapshot' : 'version';
 const requestedBaseId = typeof body['base_version_id'] === 'string' ? body['base_version_id'] : null;
 const requestedBase = requestedBaseId ? versions.find((v) => v.id === requestedBaseId) : activeVersion(planId);
 const baselineId =
  requestedBase && (requestedBase.kind ?? 'version') === 'snapshot'
   ? (requestedBase.derived_from_version_id ?? null)
   : (requestedBase?.id ?? null);
 if (kind === 'snapshot' && baselineId === null) {
  return errorRes(400, 'VALIDATION_FAILED', '快照必须基于一个编号版本（snapshot_requires_version）');
 }
 const numbered = versions.filter((v) => (v.kind ?? 'version') === 'version');
 const maxNo = numbered.reduce((m, v) => Math.max(m, v.version_no), 0);
 const fingerprint = fingerprintTripData(compiled.view);
 // 内容与当前生效编号版本相同：快照直接回到基线；编号版本不重复生成。
 const active = activeVersion(planId);
 if (active && (active.kind ?? 'version') === 'version' && active.fingerprint === fingerprint) {
  versions.forEach((v) => { v.is_active = v.id === active.id; });
  plan.updated_at = now();
  return json(versionDetail(active), 200);
 }
 versions.forEach((v) => { v.is_active = false; });
 const created: FakeVersion = {
  id: nextId('itin'),
  plan_id: planId,
  version_no: kind === 'snapshot' ? 0 : maxNo + 1,
  kind,
  ...(baselineId ? { derived_from_version_id: baselineId } : {}),
  source: (body['source'] as FakeVersion['source']) ?? 'import',
  ...(typeof body['import_level'] === 'string' ? { import_level: body['import_level'] as 'L0' | 'L1' | 'L2' } : {}),
  ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
  fingerprint,
  contract_version: String(compiled.view.contract_version),
  renderer_version: String(compiled.view.renderer_version),
  is_active: true,
  created_by: userId,
  created_at: now(),
  data: compiled.view as unknown as Record<string, unknown>,
  phases: compiled.phases,
  trip: compiled.trip,
 };
 // 快照不进编号版本历史：只保留当前生效快照和最近一条历史快照。
 if (kind === 'snapshot') {
  const snapshots = state.versions
   .filter((v) => v.plan_id === planId && v.kind === 'snapshot' && !v.is_active)
   .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  const stale = new Set(snapshots.slice(1).map((v) => v.id));
  state.versions = state.versions.filter((v) => !stale.has(v.id));
 }
 state.versions.push(created);
 plan.updated_at = now();
 return json(versionDetail(created), 201);
}

/** 创建草稿：只接受行程作者态，payload 由服务端编译。 */
function createDraft(planId: string, body: Record<string, unknown>, userId: string): Response {
 const plan = state.plans.find((p) => p.id === planId);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 const versions = state.versions.filter((v) => v.plan_id === planId);
 const requestedBaseId = typeof body['base_version_id'] === 'string' ? body['base_version_id'] : null;
 const base = requestedBaseId
   ? versions.find((v) => v.id === requestedBaseId)
   : activeVersion(planId);
 if (requestedBaseId && !base) {
   return errorRes(409, 'CONFLICT', '草稿基准版本不存在');
 }
 const input = body['trip'];
 if (!isTripV1(input)) return errorRes(400, 'VALIDATION_FAILED', '草稿必须提供行程作者态 trip');
 let compiled: ReturnType<typeof compileForPlan>;
 try {
 compiled = compileForPlan(input, plan);
 } catch (error) {
 return errorRes(400, 'VALIDATION_FAILED', error instanceof Error ? error.message : '行程校验未通过');
 }
 const aiReply =
  typeof body['ai_reply'] === 'string' && body['ai_reply'].trim()
   ? body['ai_reply'].trim().slice(0, 2000)
   : null;
 const draft: FakeDraft = {
 id: nextId('draft'),
 plan_id: planId,
 base_version_id: base?.id ?? null,
 base_version_no: base?.version_no ?? 0,
 status: 'pending',
 source_channel: String(body['source_channel'] ?? 'manual'),
 created_at: now(),
 expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
 expired: false,
 adopted_version_id: null,
 trip: compiled.trip,
 payload: compiled.view as unknown as Record<string, unknown>,
 issues: Array.isArray(body['issues']) ? (body['issues'] as FakeDraft['issues']) : [],
 reply: null,
 ai_reply: aiReply,
 created_by: userId,
 };
 state.drafts.push(draft);
 return json(draftView(draft), 201);
}

/** 采纳草稿 → 落新版本（source=ai）。 */
function adoptDraft(draftId: string): Response {
 const d = state.drafts.find((x) => x.id === draftId);
 if (!d) return errorRes(404, 'NOT_FOUND', '草稿不存在');
 const plan = state.plans.find((p) => p.id === d.plan_id);
 if (!plan) return errorRes(404, 'NOT_FOUND', '计划不存在');
 let compiled: ReturnType<typeof compileForPlan>;
 try {
 compiled = compileForPlan(d.trip, plan);
 } catch (error) {
 return errorRes(400, 'VALIDATION_FAILED', error instanceof Error ? error.message : '行程校验未通过');
 }
 const maxNo = state.versions.filter((v) => v.plan_id === d.plan_id).reduce((m, v) => Math.max(m, v.version_no), 0);
 state.versions.filter((v) => v.plan_id === d.plan_id).forEach((v) => { v.is_active = false; });
 const created: FakeVersion = {
 id: nextId('itin'),
 plan_id: d.plan_id,
 version_no: maxNo + 1,
 source: d.source_channel === 'manual' ? 'manual' : 'ai',
 fingerprint: `fp_${maxNo + 1}`,
 contract_version: String(compiled.view.contract_version),
 renderer_version: String(compiled.view.renderer_version),
 is_active: true,
 created_by: d.created_by,
 created_at: now(),
 data: compiled.view as unknown as Record<string, unknown>,
 phases: compiled.phases,
 trip: compiled.trip,
 };
 state.versions.push(created);
 d.status = 'adopted';
 d.adopted_version_id = created.id;
 return json({ draft: draftView(d), version: versionDetail(created) });
}

/** 列出账单（participant 裁剪）。 */
function listExpenses(planId: string, userId: string): Record<string, unknown>[] {
 const self = memberOf(planId, userId);
 return state.expenses
 .filter((e) => e.plan_id === planId && !e.deleted_at)
 .filter((e) => {
 if (self?.role !== 'participant') return true;
 return e.payer_id === self.id || e.participants.includes(self.id);
 })
 .map(expenseView);
}

/** 账单写字段白名单。 */
function pickExpenseWrite(body: Record<string, unknown>): Partial<FakeExpense> {
 const out: Partial<FakeExpense> = {};
 const keys: Array<keyof FakeExpense> = [
 'occurred_on', 'phase_id', 'phase_auto', 'category', 'payment_method', 'payer_id',
 'amount', 'currency', 'fx_rate', 'unit_basis', 'unit_price', 'quantity', 'split_mode',
 'participants', 'shares', 'note', 'related_expense_id', 'budget_item_id', 'node_key',
 ];
 for (const key of keys) {
 if (body[key] !== undefined) {
 (out as Record<string, unknown>)[key] = body[key];
 }
 }
 return out;
}

/** 创建账单。 */
function createExpense(planId: string, body: Record<string, unknown>): Response {
 const write = pickExpenseWrite(body);
 const amount = typeof write.amount === 'number' ? write.amount : 0;
 const expense: FakeExpense = {
 id: nextId('exp'),
 plan_id: planId,
 occurred_on: String(write.occurred_on ?? now().slice(0, 10)),
 ...(write.phase_id !== undefined ? { phase_id: write.phase_id } : {}),
 phase_auto: write.phase_auto ?? true,
 category: String(write.category ?? '其他'),
 payment_method: String(write.payment_method ?? '未指定'),
 payer_id: String(write.payer_id ?? ''),
 amount,
 amount_cny: amount,
 currency: String(write.currency ?? 'CNY'),
 ...(typeof write.fx_rate === 'number' ? { fx_rate: write.fx_rate } : {}),
 unit_basis: String(write.unit_basis ?? 'per_group'),
 ...(typeof write.unit_price === 'number' ? { unit_price: write.unit_price } : {}),
 ...(typeof write.quantity === 'number' ? { quantity: write.quantity } : {}),
 split_mode: String(write.split_mode ?? 'equal'),
 participants: Array.isArray(write.participants) ? write.participants : [],
 shares: (write.shares as Record<string, number>) ?? {},
 ...(typeof write.note === 'string' ? { note: write.note } : {}),
 receipts: [],
 ...(typeof write.related_expense_id === 'string' ? { related_expense_id: write.related_expense_id } : {}),
  ...(write.budget_item_id !== undefined ? { budget_item_id: write.budget_item_id as string | null } : {}),
  ...(write.node_key !== undefined ? { node_key: write.node_key as string | null } : {}),
 revision: 1,
 created_at: now(),
 updated_at: now(),
 };
 state.expenses.push(expense);
 return json(expenseView(expense), 201);
}

/** 创建分享链接。 */
function createShareLink(planId: string, body: Record<string, unknown>, createdBy: string): Response {
 const id = nextId('share');
 const token = `share_${id}`;
 const active = activeVersion(planId);
 const mode = body['mode'] === 'frozen' ? 'frozen' : 'latest';
 const expiry =
 typeof body['expires_at'] === 'string'
 ? body['expires_at']
 : body['expires_at'] === null
 ? undefined
 : new Date(Date.now() + 7 * 86_400_000).toISOString();
 const link: FakeShareLink = {
 id,
 plan_id: planId,
 token,
 include_budget: body['include_budget'] !== false,
 show_members: body['show_members'] === true,
 include_notes: body['include_notes'] !== false,
 ...(expiry ? { expires_at: expiry } : {}),
 has_password: typeof body['password'] === 'string' && body['password'].length > 0,
 ...(typeof body['password'] === 'string' ? { password: body['password'] } : {}),
 ...(typeof body['max_views'] === 'number' ? { max_views: body['max_views'] } : {}),
 view_count: 0,
 revoked: false,
 created_at: now(),
 created_by: createdBy,
 mode,
 frozen_version_id: mode === 'frozen' ? active?.id ?? null : null,
 show_map: body['show_map'] !== false,
 };
 state.shareLinks.push(link);
 return json(
 { id, token, url: `/s/${token}`, expires_at: link.expires_at ?? null },
 201,
 );
}

/** 平台管理子路由。 */
function adminRoute(ctx: Ctx): Response {
 const { method, path } = ctx;
 if (path === '/api/admin/plans' && method === 'GET') {
 const items = state.plans.map((p) => ({
 id: p.id,
 name: p.name,
 owner: { id: p.owner_user_id, display_name: state.users.find((u) => u.id === p.owner_user_id)?.display_name ?? '' },
 created_at: p.created_at,
 member_count: state.members.filter((m) => m.plan_id === p.id && m.status === 'active').length,
 itinerary_version_count: state.versions.filter((v) => v.plan_id === p.id).length,
 status: p.deleted_at ? 'archived' : 'active',
 }));
 return json({ items, total: items.length, page: 1, pageSize: 20 });
 }
 if (path === '/api/admin/users' && method === 'GET') {
 const items = state.users.map((u) => ({
 id: u.id,
 display_name: u.display_name,
 email_masked: u.email.replace(/^(.).*(@.*)$/, '$1***$2'),
 platform_role: u.platform_role,
 status: u.status,
 ...(u.banned_until ? { banned_until: u.banned_until } : {}),
 created_at: u.created_at,
 plan_count: 0,
 }));
 return json({ items, total: items.length, page: 1, pageSize: 20 });
 }
 if (path === '/api/admin/audit-logs' && method === 'GET') {
 return json({ items: [], total: 0, page: 1, pageSize: 20 });
 }
 const settingsView = () => json(state.platformAiSettings);
 if (path === '/api/admin/ai-settings' && method === 'GET') return settingsView();
 if (path === '/api/admin/ai-settings' && method === 'PUT') {
  const daily = ctx.body['daily_limit'];
  const conc = ctx.body['max_concurrency'];
  if (typeof daily !== 'number' || !Number.isInteger(daily) || daily < 1 || daily > 100) return errorRes(400, 'VALIDATION_FAILED', '每日次数不合法');
  if (typeof conc !== 'number' || !Number.isInteger(conc) || conc < 1 || conc > 5) return errorRes(400, 'VALIDATION_FAILED', '并发数不合法');
  state.platformAiSettings = { daily_limit: daily, max_concurrency: conc, updated_at: now(), updated_by: ctx.userId };
  return settingsView();
 }
 if (path === '/api/admin/ai-catalog/auto-refresh' && method === 'PUT') {
  const enabled = ctx.body['enabled'];
  const intervalHours = ctx.body['intervalHours'];
  if (typeof enabled !== 'boolean') return errorRes(400, 'VALIDATION_FAILED', '自动更新开关无效');
  if (typeof intervalHours !== 'number' || !Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 168) {
   return errorRes(400, 'VALIDATION_FAILED', '自动更新间隔需为 1–168 之间的整数小时');
  }
  fakeAiCatalogMeta.autoRefresh = { enabled, intervalHours };
  return json(fakeAiCatalogView());
 }
 const list = () => state.platformAiProfiles;
 const idOf = (c: FakeAiPlatformConfig) => c.id ?? 'aiconf_p';
 if (path === '/api/admin/ai-configs' && method === 'GET') return json(list().map(fakePlatformProfileView));
 if (path === '/api/admin/ai-configs' && method === 'POST') {
  const apiKey = typeof ctx.body['api_key'] === 'string' ? ctx.body['api_key'].trim() : '';
  if (!apiKey) return errorRes(400, 'AI_KEY_MISSING', '首次配置必须填写 API Key');
  const name = typeof ctx.body['name'] === 'string' && ctx.body['name'].trim() ? ctx.body['name'].trim() : `配置 ${list().length + 1}`;
  const c: FakeAiPlatformConfig = { id: nextId('aiconf_p'), name, enabled: false, created_at: now(), updated_at: now(), updated_by: ctx.userId, protocol: String(ctx.body['protocol'] ?? 'openai_chat'), base_url: String(ctx.body['base_url'] ?? '').replace(/\/+$/, ''), model: String(ctx.body['model'] ?? ''), api_key: apiKey, daily_limit: 10, max_concurrency: 1, ...fakeAiGenerationFields(ctx.body) };
  state.platformAiProfiles = [...list(), c];
  return json(fakePlatformProfileView(c));
 }
 const one = /^\/api\/admin\/ai-configs\/([^/]+)(?:\/(enable|disable))?$/.exec(path);
 if (one && one[1]) {
  const id = decodeURIComponent(one[1]);
  const action = one[2];
  const current = list();
  const existing = current.find((c) => idOf(c) === id);
  if (!existing) return errorRes(404, 'NOT_FOUND', 'AI 配置不存在');
  if (action === 'enable' && method === 'POST') {
   const next = current.map((c) => (idOf(c) === id ? { ...c, enabled: true, updated_at: now(), updated_by: ctx.userId } : { ...c, enabled: false }));
   state.platformAiProfiles = next;
   return json(fakePlatformProfileView(next.find((c) => idOf(c) === id)!));
  }
  if (action === 'disable' && method === 'POST') {
   const next = current.map((c) => (idOf(c) === id ? { ...c, enabled: false, updated_at: now(), updated_by: ctx.userId } : c));
   state.platformAiProfiles = next;
   return json(fakePlatformProfileView(next.find((c) => idOf(c) === id)!));
  }
  if (!action && method === 'PUT') {
   const apiKey = typeof ctx.body['api_key'] === 'string' ? ctx.body['api_key'].trim() : '';
   const updated: FakeAiPlatformConfig = { ...existing, name: typeof ctx.body['name'] === 'string' && ctx.body['name'].trim() ? ctx.body['name'].trim() : existing.name, protocol: String(ctx.body['protocol'] ?? existing.protocol), base_url: String(ctx.body['base_url'] ?? existing.base_url).replace(/\/+$/, ''), model: String(ctx.body['model'] ?? existing.model), api_key: apiKey || existing.api_key, updated_at: now(), updated_by: ctx.userId, last_tested_at: undefined, ...fakeAiGenerationFields(ctx.body, existing) };
   state.platformAiProfiles = current.map((c) => (idOf(c) === id ? updated : c));
   return json(fakePlatformProfileView(updated));
  }
  if (!action && method === 'DELETE') {
   state.platformAiProfiles = current.filter((c) => idOf(c) !== id);
   return noContent();
  }
 }
 if (path === '/api/admin/ai-config/test' && method === 'POST') {
  const wanted = typeof ctx.body['config_id'] === 'string' ? ctx.body['config_id'] : null;
  const existing = wanted ? list().find((c) => idOf(c) === wanted) : list().find((c) => c.enabled);
  const result = fakeAiTest(ctx.body, existing?.api_key);
  if (existing && !(typeof ctx.body['api_key'] === 'string' && ctx.body['api_key'].trim())) {
   existing.last_tested_at = String(result['tested_at']);
   existing.last_test_ok = Boolean(result['ok']);
   existing.last_test_code = (result['code'] as string | null) ?? null;
  }
  return json(result);
 }
 const ban = /^\/api\/admin\/users\/([^/]+)\/ban$/.exec(path);
 if (ban && method === 'POST') {
 const u = state.users.find((x) => x.id === ban[1]);
 if (u) u.status = 'banned';
 return json({ id: ban[1], status: 'banned' });
 }
 const unban = /^\/api\/admin\/users\/([^/]+)\/unban$/.exec(path);
 if (unban && method === 'POST') {
 const u = state.users.find((x) => x.id === unban[1]);
 if (u) u.status = 'active';
 return json({ id: unban[1], status: 'active' });
 }
 const grant = /^\/api\/admin\/users\/([^/]+)\/grant-superadmin$/.exec(path);
 if (grant && method === 'POST') {
 const u = state.users.find((x) => x.id === grant[1]);
 if (u) u.platform_role = 'super_admin';
 return json({ id: grant[1], platform_role: 'super_admin' });
 }
 const revoke = /^\/api\/admin\/users\/([^/]+)\/revoke-superadmin$/.exec(path);
 if (revoke && method === 'POST') {
 const u = state.users.find((x) => x.id === revoke[1]);
 if (u) u.platform_role = 'user';
 return json({ id: revoke[1], platform_role: 'user' });
 }
 const reset = /^\/api\/admin\/users\/([^/]+)\/password-reset$/.exec(path);
 if (reset && method === 'POST') return json({ reset_sent: true, expires_in: 1800, reset_token: 'reset-token-123' });
 return errorRes(404, 'NOT_FOUND', '接口不存在');
}

/* ── fetch 拦截 ───────────────────────────────────────────────── */

/** 解析 URL 查询参数。 */
function parseQuery(url: URL): Record<string, string> {
 const out: Record<string, string> = {};
 url.searchParams.forEach((value, key) => {
 out[key] = value;
 });
 return out;
}

/** 读出请求头里的 Authorization。 */
function readAuth(init: RequestInit | undefined): string | null {
 const headers = init?.headers;
 if (!headers) return null;
 if (headers instanceof Headers) return headers.get('authorization');
 if (Array.isArray(headers)) {
 const found = headers.find(([k]) => k.toLowerCase() === 'authorization');
 return found ? found[1] : null;
 }
 const record = headers as Record<string, string>;
 const key = Object.keys(record).find((k) => k.toLowerCase() === 'authorization');
 return key ? record[key] ?? null : null;
}

/** 拦截器实现。 */
async function handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
 const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
 const url = new URL(rawUrl, 'http://localhost');
 const path = url.pathname;
 const method = (init?.method ?? 'GET').toUpperCase();
 const query = parseQuery(url);
 const auth = readAuth(init);
 let body: Record<string, unknown> = {};
 if (typeof init?.body === 'string' && init.body) {
 try {
 body = JSON.parse(init.body) as Record<string, unknown>;
 } catch {
 body = {};
 }
 }
 state.requests.push({ method, path, body, query, auth });

 if (state.offline) {
 throw new TypeError('fetch failed: offline');
 }

 // 一次性失败注入（先匹配先返回，用后即焚）。
 const ruleIndex = state.failNext.findIndex((r) => r.matcher({ method, path }));
 if (ruleIndex >= 0) {
 const rule = state.failNext[ruleIndex]!;
 state.failNext.splice(ruleIndex, 1);
 return errorRes(rule.status, rule.code, rule.message);
 }

 const ctx: Ctx = { method, path, query, body, userId: userFromAuth(auth), auth };
 return route(ctx);
}

/* ── 公共 API ─────────────────────────────────────────────────── */

export const fakeServer = {
 /** 安装 fetch 拦截。 */
 install(): void {
 if (savedFetch) return;
 savedFetch = globalThis.fetch;
 globalThis.fetch = handleFetch as typeof globalThis.fetch;
 },
 /** 还原 fetch。 */
 uninstall(): void {
 if (savedFetch) {
 globalThis.fetch = savedFetch;
 savedFetch = null;
 }
 },
 /** 清空全部状态与调用记录。 */
 reset(): void {
 state.users = [];
 state.members = [];
 state.plans = [];
 state.versions = [];
 state.expenses = [];
 state.shareLinks = [];
 state.invitations = [];
 state.drafts = [];
 state.userAiConfigs = new Map();
 state.platformAiProfiles = [];
 state.platformAiSettings = { daily_limit: 10, max_concurrency: 1, updated_at: null, updated_by: null };
 state.aiJobs = [];
 fakeAiCatalogMeta.origin = 'cache';
 fakeAiCatalogMeta.lastAttemptAt = null;
 fakeAiCatalogMeta.lastError = null;
 fakeAiCatalogMeta.refreshing = false;
 fakeAiCatalogMeta.autoRefresh = { enabled: true, intervalHours: 24 };
 state.tokens.clear();
 state.requests = [];
 state.offline = false;
 state.failNext = [];
 seq = 0;
 aiJobDelayMs = 30;
 },
 /** 调整假生成任务的耗时（取消 / 轮询测试用）。 */
 setAiJobDelay(ms: number): void {
 aiJobDelayMs = Math.max(1, ms);
 },
 /** 直接落数据（页面测试用，不走鉴权）。 */
 seed(input: SeedInput): void {
 if (input.users) state.users.push(...input.users);
 if (input.members) state.members.push(...input.members);
 if (input.plans) state.plans.push(...input.plans);
 if (input.versions) state.versions.push(...input.versions);
 if (input.expenses) state.expenses.push(...input.expenses);
 if (input.shareLinks) state.shareLinks.push(...input.shareLinks);
 if (input.drafts) state.drafts.push(...input.drafts);
 if (input.invitations) {
 state.invitations.push(...input.invitations.map((inv) => ({ id: inv.id ?? nextId('inv'), ...inv })));
 }
 },
 /** 内部签发 token 并返回会话（测试再自行 `persistSession`）。 */
 loginAs(email: string): { token: string; user: FakeUser } {
 let user = state.users.find((u) => u.email === email);
 if (!user) {
 user = {
 id: nextId('u'),
 email,
 display_name: email.split('@')[0] ?? email,
 platform_role: 'user',
 status: 'active',
 created_at: now(),
 };
 state.users.push(user);
 }
 const token = `tok_${user.id}`;
 state.tokens.set(token, user.id);
 return { token, user };
 },
 /** 直接发一个用户（供 seed 前置）。 */
 addUser(user: FakeUser): void {
 state.users.push(user);
 },
 /** 读状态（只读快照）。 */
 get state(): Readonly<typeof state> {
 return state;
 },
 /** 请求记录。 */
 get requests(): RecordedRequest[] {
 return state.requests;
 },
 /** 让下一次匹配的请求返回指定错误（一次性）。 */
 failNext(
 matcher: (req: { method: string; path: string }) => boolean,
 fail: { status: number; code: string; message: string },
 ): void {
 state.failNext.push({ matcher, ...fail });
 },
 /** 开关离线（fetch reject → ApiError.status 0）。 */
 setOffline(offline: boolean): void {
 state.offline = offline;
 },
};

export default fakeServer;
