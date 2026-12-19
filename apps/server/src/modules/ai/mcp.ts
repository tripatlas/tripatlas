/**
 * 公开 MCP 端点（`POST /api/mcp`）。
 *
 * 鉴权：每个用户在账户页生成自己的连接令牌，通过 `Authorization: Bearer <token>` 认证。
 * 权限：令牌只标识用户；每次工具调用按计划成员关系与能力校验，不绑定单一计划。
 * 安全不变量：读写均按计划成员关系与有效角色鉴权；已绑定计划的正式写回
 * （create_version / adopt_draft）仅经命令层执行并复用配额、幂等、审计与冲突错误。 */
import { Router, type Request, type Response } from 'express';

import { buildTripDataGuide } from '@tripatlas/core/ai';
import { createEmptyTrip } from '@tripatlas/core/contract';
import { summarizeTripDiff } from '@tripatlas/core/edit';
import { parseImport } from '@tripatlas/core/parser';

import { writeAudit } from '../../lib/audit.js';
import { hasCapability } from '../../lib/capabilities.js';
import { AppError } from '../../lib/errors.js';
import { extractBearer } from '../../middleware/auth.js';
import { loadMembership } from '../../middleware/rbac.js';
import { SyncLibraryRepository } from '../syncLibrary/repository.js';
import {
  executeBoundDraftAdoptForMember,
  executeBoundVersionCreateForMember,
} from '../syncLibrary/commandRoutes.js';
import {
  adoptDraft,
  createDraft,
  getDraft,
  type DraftActor,
  type DraftSourceChannel,
  type DraftView,
} from '../drafts/service.js';
import { createVersion, getItinerary } from '../itinerary/service.js';
import { buildPlanSnapshot } from './generationService.js';
import type { AiDeps } from './routes.js';
import {
  isMcpEnabled,
  mcpDisabledError,
  mcpUnauthorizedError,
  resolveMcpToken,
  type McpTokenUser,
} from './mcpConfig.js';

/** 服务端自报名称。 */
const MCP_SERVER_NAME = 'tripatlas-itinerary';

/** 服务端自报版本（与 app 的版本保持同步，不直接 import 以避免循环依赖）。 */
const MCP_SERVER_VERSION = '0.3.1';

/** 支持的 MCP 协议版本（按客户端请求回退到默认）。 */
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const MCP_PROTOCOL_VERSION = '2025-03-26';

/** 给模型的简短使用指引。 */
const MCP_INSTRUCTIONS = [
  'TripAtlas 行程助手：只读写行程数据，不读取或修改账单、结算与成员隐私。',
  '推荐流程：先调用 list_trips 找到目标旅行，再用 get_trip 读取当前生效版本；',
  '若计划还没有行程，get_trip 会返回计划资料、TripData 写作规范与空骨架，请按规范从零生成完整行程；',
  '按用户要求生成或修改完整 TripData：草稿流程调用 create_draft（base_version_id 填 get_trip 返回的 version_id；旧字段 base_version_no 仍兼容，首版为 0），由用户在平台确认采纳；',
  '用户明确要求直接写回正式行程时调用 create_version（提供 base_version_id 与 expected_active_version_id 以检测并发冲突，可带 client_mutation_id 幂等键）；已采纳草稿前可调用 adopt_draft（可带 expected_active_version_id 与 client_mutation_id）；',
  '已绑定同步空间的计划由命令层写入：create_version 对应 version.create，adopt_draft 对应 draft.adopt，按目标计划当前有效成员身份校验权限并复用配额、幂等回执、审计与冲突错误。',
  '不要只输出 HTML 或整段 JSON 而不调用工具；不要声称草稿或版本已生效，除非工具已成功返回。',
].join('');

/** 工具清单。 */
export const MCP_TOOL_NAMES = [
  'list_trips',
  'get_trip',
  'create_draft',
  'create_version',
  'adopt_draft',
  'check_draft',
] as const;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_DRAFT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const WRITE_FORMAL = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const MCP_TOOLS = [
  {
    name: 'list_trips',
    title: '列出我的旅行',
    description: '列出当前账号可访问的有效旅行（计划 id、标题、当前版本号与我的角色）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: 'get_trip',
    title: '读取行程或生成资料',
    description:
      '读取指定旅行当前生效版本的完整行程数据与版本号；若计划还没有行程，返回计划基础信息（plan）、TripData 写作规范（guide）与空骨架（skeleton），供从零生成后提交草稿。只有一个可访问旅行时可省略 plan_id。',
    inputSchema: {
      type: 'object',
      properties: { plan_id: { type: 'string', description: '旅行 id（可省略，仅在只有一个可访问旅行时生效）' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'create_draft',
    title: '提交行程草稿',
    description:
      '提交一份完整行程草稿供用户在平台确认（计划尚无行程时即首版草稿，base_version_id 传 get_trip 返回的 version_id；旧字段 base_version_no 仍兼容，首版为 0）；不会直接修改正式行程。',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: '旅行 id（只有一个可访问旅行时可省略）' },
        payload: { type: 'object', description: '完整 TripData（与 get_trip 返回的 data 同构；空计划按 guide / skeleton 生成，包含全部行程日）' },
        base_version_id: { type: 'string', description: '草稿基于的版本 ID（使用 get_trip 返回的 version_id；首版省略或 null）' },
        base_version_no: { type: 'number', description: '兼容字段：草稿基于的版本号（使用 get_trip 返回的 version_no；首版为 0）' },
        source_channel: { type: 'string', description: '来源标记，默认 ai_mcp' },
        client_mutation_id: { type: 'string', description: '幂等键，重复提交同一键返回同一草稿' },
      },
      required: ['payload'],
      additionalProperties: false,
    },
    annotations: WRITE_DRAFT,
  },
  {
    name: 'create_version',
    title: '正式写回行程版本',
    description:
      '把完整 TripData 直接写回为新的生效行程版本（source 默认 ai）。已绑定同步空间的计划经命令层 version.create 写入；通过 expected_active_version_id 检测并发冲突，client_mutation_id 作为幂等键。',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: '旅行 id（只有一个可访问旅行时可省略）' },
        payload: { type: 'object', description: '完整 TripData（与 get_trip 返回的 data 同构）' },
        base_version_id: { type: 'string', nullable: true, description: '派生来源版本 ID（首版省略或 null）' },
        expected_active_version_id: {
          type: 'string',
          nullable: true,
          description: '期望的当前生效版本 ID；与当前不一致时返回冲突错误（首版为 null）',
        },
        note: { type: 'string', nullable: true, description: '版本备注' },
        client_mutation_id: { type: 'string', description: '幂等键，重复提交同一键返回同一版本' },
      },
      required: ['payload'],
      additionalProperties: false,
    },
    annotations: WRITE_FORMAL,
  },
  {
    name: 'adopt_draft',
    title: '正式采纳草稿',
    description:
      '把待确认草稿整份采纳为新的生效行程版本。已绑定同步空间的计划经命令层 draft.adopt 写入；expected_active_version_id 用于并发冲突检测，client_mutation_id 作为幂等键。',
    inputSchema: {
      type: 'object',
      properties: {
        draft_id: { type: 'string', description: '草稿 id' },
        expected_active_version_id: {
          type: 'string',
          nullable: true,
          description: '期望的当前生效版本 ID；与当前不一致时返回冲突错误',
        },
        client_mutation_id: { type: 'string', description: '幂等键，重复提交同一键返回同一采纳结果' },
      },
      required: ['draft_id'],
      additionalProperties: false,
    },
    annotations: WRITE_FORMAL,
  },
  {
    name: 'check_draft',
    title: '查看草稿状态',
    description: '查看草稿状态、版本冲突与改动摘要，返回供用户打开的评审地址。',
    inputSchema: {
      type: 'object',
      properties: { draft_id: { type: 'string', description: '草稿 id' } },
      required: ['draft_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
] as const;

/** 工具级失败。 */
class ToolFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolFault';
  }
}

/** JSON-RPC 协议级错误。 */
class JsonRpcFault extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'JsonRpcFault';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readOptionalInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 0 ? rounded : undefined;
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolResult(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolError(message: string): Record<string, unknown> {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function actorOf(user: McpTokenUser, req: Request): DraftActor {
  return {
    userId: user.userId,
    platformRole: user.platformRole,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId,
  };
}

/** 校验计划成员关系与能力。 */
async function requirePlanAccess(
  deps: AiDeps,
  user: McpTokenUser,
  planId: string,
  capability: 'itinerary:read' | 'itinerary:write',
): Promise<void> {
  const loaded = await loadMembership(deps, planId, user.userId);
  if (!loaded || loaded.plan.deleted_at) {
    throw new ToolFault('旅行不存在，或你不是该旅行的成员');
  }
  if (!hasCapability(loaded.member.role, capability)) {
    throw new ToolFault('当前账号在该旅行中没有执行此操作的权限');
  }
}

/** 解析工具目标计划：显式指定，或在仅有一个可访问旅行时自动选中。 */
async function resolvePlanId(
  deps: AiDeps,
  user: McpTokenUser,
  requested: unknown,
  capability: 'itinerary:read' | 'itinerary:write',
): Promise<string> {
  const asked = readString(requested);
  if (asked) {
    await requirePlanAccess(deps, user, asked, capability);
    return asked;
  }
  const plans = await deps.plans.listForUser(user.userId);
  if (plans.length === 1) {
    await requirePlanAccess(deps, user, plans[0]!.id, capability);
    return plans[0]!.id;
  }
  throw new ToolFault(
    plans.length === 0
      ? '当前账号还没有可访问的旅行'
      : '请传入 plan_id（可先调用 list_trips 查看可用旅行）',
  );
}

function reviewPath(planId: string, draftId: string): string {
  return `/plans/${encodeURIComponent(planId)}/drafts/${encodeURIComponent(draftId)}`;
}

/** `list_trips` 实现。 */
async function toolListTrips(deps: AiDeps, user: McpTokenUser): Promise<Record<string, unknown>> {
  const plans = await deps.plans.listForUser(user.userId);
  const roles = new Map((await deps.members.listByUser(user.userId)).map((row) => [row.plan_id, row.role]));
  const trips: Array<Record<string, unknown>> = [];
  for (const plan of plans) {
    const role = roles.get(plan.id);
    if (!role) continue;
    const active = await deps.itinerary.findActive(plan.id);
    trips.push({
      plan_id: plan.id,
      title: plan.name,
      role,
      version_id: active?.id ?? null,
      version_no: active?.version_no ?? 0,
      start_date: plan.start_date,
      end_date: plan.end_date,
    });
  }
  return { trips };
}

/** `get_trip` 实现。 */
async function toolGetTrip(
  deps: AiDeps,
  user: McpTokenUser,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const planId = await resolvePlanId(deps, user, args['plan_id'], 'itinerary:read');
  const plan = await deps.plans.findById(planId);
  if (!plan) throw new ToolFault('旅行不存在，或你不是该旅行的成员');
  const view = await getItinerary(deps, planId);
  if (view.active && view.data) {
    return {
      plan_id: planId,
      title: plan.name,
      has_active_trip: true,
      version_id: view.active.id,
      version_no: view.active.version_no,
      data: view.data,
    };
  }
  // 空计划：返回计划资料、写作规范与空骨架，让外部 AI 能从零生成首版草稿。
  // 计划资料不全时 buildPlanSnapshot 抛出带中文提示的 AppError（由 callTool 转成工具错误）。
  const planSnapshot = buildPlanSnapshot(plan);
  return {
    plan_id: planId,
    title: plan.name,
    has_active_trip: false,
    version_id: null,
    version_no: 0,
    data: null,
    plan: planSnapshot,
    skeleton: createEmptyTrip(planSnapshot.title),
    guide: buildTripDataGuide(),
  };
}

/** 校验草稿载荷并补出问题清单。 */
function validateDraftPayload(
  payload: Record<string, unknown>,
  currentDayCount: number | null,
): { payload: Record<string, unknown>; issues: Array<{ code: string; message: string; fields?: string[] }> } {
  if (Object.keys(payload).length === 0) throw new ToolFault('草稿载荷不能为空');
  const parsed = parseImport(JSON.stringify({ trip: payload }));
  const firstBlocking = parsed.issues.find((issue) => issue.severity === 'blocking');
  if (!parsed.recognizable || parsed.level === 'L3' || parsed.level === 'L2' || !parsed.payload?.trip) {
    throw new ToolFault(firstBlocking?.message ?? '行程数据不完整或格式不正确，未创建草稿');
  }
  const trip = parsed.payload.trip as unknown as Record<string, unknown>;
  const days = Array.isArray(trip['days']) ? trip['days'] : [];
  if (days.length === 0) throw new ToolFault('行程数据缺少行程日，未创建草稿');
  if (currentDayCount !== null && days.length !== currentDayCount) {
    throw new ToolFault(
      `行程天数为 ${days.length} 天，与要求的 ${currentDayCount} 天不一致；请返回完整行程`,
    );
  }
  const issues = parsed.issues.map((issue) => ({
    code: issue.code,
    message: issue.message,
  }));
  return { payload: trip, issues };
}

/** `create_draft` 实现（只写草稿，不落版本）。 */
async function toolCreateDraft(
  deps: AiDeps,
  user: McpTokenUser,
  req: Request,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const planId = await resolvePlanId(deps, user, args['plan_id'], 'itinerary:write');
  const rawPayload = isRecord(args['payload']) ? args['payload'] : null;
  if (!rawPayload) throw new ToolFault('草稿载荷不能为空');

  const current = await deps.itinerary.findActive(planId);
  let expectedDayCount: number | null = current
    ? (() => {
        try {
          const parsed = JSON.parse(current.data_json) as { days?: unknown };
          return Array.isArray(parsed.days) ? parsed.days.length : null;
        } catch {
          return null;
        }
      })()
    : null;
  if (!current) {
    // 首版草稿：天数与计划资料保持一致；计划资料不完整时不在这里拦截，交给草稿校验。
    const plan = await deps.plans.findById(planId);
    if (plan) {
      try {
        expectedDayCount = buildPlanSnapshot(plan).days;
      } catch {
        expectedDayCount = null;
      }
    }
  }
  const validated = validateDraftPayload(rawPayload, expectedDayCount);

  const sourceChannel: DraftSourceChannel = 'ai_mcp';
  const input = {
    payload: validated.payload,
    source_channel: sourceChannel,
    issues: validated.issues,
  } as {
    payload: Record<string, unknown>;
    source_channel: DraftSourceChannel;
    issues: Array<{ code: string; message: string; fields?: string[] }>;
    base_version_id?: string;
    base_version_no?: number;
    client_mutation_id?: string;
  };
  const baseVersionId = readString(args['base_version_id']);
  if (baseVersionId) input.base_version_id = baseVersionId;
  const baseVersionNo = readOptionalInt(args['base_version_no']);
  if (baseVersionNo !== undefined) input.base_version_no = baseVersionNo;
  const mutationId = readString(args['client_mutation_id']);
  if (mutationId) input.client_mutation_id = mutationId;

  const created = await createDraft(deps, planId, actorOf(user, req), input);
  const view: DraftView = await getDraft(deps, created.id);
  return {
    draft_id: created.id,
    plan_id: planId,
    base_version_id: created.base_version_id,
    base_version_no: created.base_version_no,
    status: created.status,
    review_path: reviewPath(planId, created.id),
    conflict: created.conflict,
    diff_summary: summarizeTripDiff(view.diff),
    diff: view.diff,
  };
}

function readOptionalNullableString(args: Record<string, unknown>, key: string): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key)) return undefined;
  const value = args[key];
  if (value === null) return null;
  if (typeof value !== 'string') throw new ToolFault(`${key} 必须是字符串或 null`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function programmaticCommandFields(
  user: McpTokenUser,
  req: Request,
  planId: string,
  idempotencyKey?: string,
): {
  planId: string;
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
  idempotencyKey?: string;
} {
  return {
    planId,
    userId: user.userId,
    platformRole: user.platformRole,
    ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId ?? null,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

/** `create_version` 实现：正式写回行程版本（已绑定计划经同步命令层）。 */
async function toolCreateVersion(
  deps: AiDeps,
  user: McpTokenUser,
  req: Request,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const planId = await resolvePlanId(deps, user, args['plan_id'], 'itinerary:write');
  const rawPayload = isRecord(args['payload']) ? args['payload'] : null;
  if (!rawPayload) throw new ToolFault('行程载荷不能为空');

  const current = await deps.itinerary.findActive(planId);
  let expectedDayCount: number | null = current
    ? (() => {
        try {
          const parsed = JSON.parse(current.data_json) as { days?: unknown };
          return Array.isArray(parsed.days) ? parsed.days.length : null;
        } catch {
          return null;
        }
      })()
    : null;
  if (!current) {
    const plan = await deps.plans.findById(planId);
    if (plan) {
      try {
        expectedDayCount = buildPlanSnapshot(plan).days;
      } catch {
        expectedDayCount = null;
      }
    }
  }
  const validated = validateDraftPayload(rawPayload, expectedDayCount);
  const baseVersionId = readOptionalNullableString(args, 'base_version_id');
  const expectedActive = readOptionalNullableString(args, 'expected_active_version_id');
  const mutationId = readString(args['client_mutation_id']);
  const note = readOptionalNullableString(args, 'note');
  const commonPayload = {
    payload: validated.payload,
    source: 'ai',
    import_level: 'L0',
    import_report: { issues: validated.issues },
    ...(baseVersionId !== undefined ? { base_version_id: baseVersionId } : {}),
    ...(expectedActive !== undefined ? { expected_active_version_id: expectedActive } : {}),
    ...(note !== undefined ? { note } : {}),
  };

  const binding = await new SyncLibraryRepository(deps.db).findBindingByPlan(planId);
  if (binding) {
    const result = await executeBoundVersionCreateForMember(
      { db: deps.db, config: deps.config, logger: deps.logger, members: deps.members },
      {
        ...programmaticCommandFields(user, req, planId, mutationId || undefined),
        payload: commonPayload,
      },
    );
    const versionId = String(result['version_id'] ?? '');
    const row = versionId ? await deps.itinerary.findByPlanAndId(planId, versionId) : undefined;
    return {
      plan_id: planId,
      version_id: versionId,
      active_version_id: String(result['active_version_id'] ?? versionId),
      version_no: row?.version_no ?? null,
      source: 'ai',
      write_path: 'bound_command',
      library_id: result['library_id'] ?? null,
      epoch: result['epoch'] ?? null,
      library_seq: result['library_seq'] ?? null,
      op_id: result['op_id'] ?? null,
    };
  }

  const view = await createVersion(deps, planId, user.userId, {
    payload: validated.payload,
    source: 'ai',
    import_level: 'L0',
    import_report: { issues: validated.issues },
    ...(baseVersionId !== undefined ? { base_version_id: baseVersionId } : {}),
    ...(expectedActive !== undefined ? { expected_active_version_id: expectedActive } : {}),
    ...(note !== undefined && note !== null ? { note } : {}),
    ...(mutationId ? { client_mutation_id: mutationId } : {}),
  });
  return {
    plan_id: planId,
    version_id: view.id,
    active_version_id: view.id,
    version_no: view.version_no,
    source: view.source,
    write_path: 'online',
  };
}

/** `adopt_draft` 实现：整份采纳草稿（已绑定计划经同步命令层）。 */
async function toolAdoptDraft(
  deps: AiDeps,
  user: McpTokenUser,
  req: Request,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const draftId = readString(args['draft_id']);
  if (!draftId) throw new ToolFault('缺少草稿 id');
  const draft = await getDraft(deps, draftId);
  await requirePlanAccess(deps, user, draft.plan_id, 'itinerary:write');
  const planId = draft.plan_id;
  const expectedActive = readOptionalNullableString(args, 'expected_active_version_id');
  const mutationId = readString(args['client_mutation_id']);
  const payload = {
    draft_id: draftId,
    ...(expectedActive !== undefined ? { expected_active_version_id: expectedActive } : {}),
  };

  const binding = await new SyncLibraryRepository(deps.db).findBindingByPlan(planId);
  if (binding) {
    const result = await executeBoundDraftAdoptForMember(
      { db: deps.db, config: deps.config, logger: deps.logger, members: deps.members },
      {
        ...programmaticCommandFields(user, req, planId, mutationId || `mcp-adopt:${draftId}`),
        payload,
      },
    );
    const versionId = String(result['version_id'] ?? '');
    const row = versionId ? await deps.itinerary.findByPlanAndId(planId, versionId) : undefined;
    return {
      plan_id: planId,
      draft_id: draftId,
      version_id: versionId,
      active_version_id: String(result['active_version_id'] ?? versionId),
      version_no: row?.version_no ?? null,
      status: 'adopted',
      write_path: 'bound_command',
      library_id: result['library_id'] ?? null,
      epoch: result['epoch'] ?? null,
      library_seq: result['library_seq'] ?? null,
      op_id: result['op_id'] ?? null,
    };
  }

  const adopted = await adoptDraft(deps, draftId, actorOf(user, req));
  return {
    plan_id: planId,
    draft_id: draftId,
    version_id: adopted.version.id,
    active_version_id: adopted.version.id,
    version_no: adopted.version.version_no,
    status: adopted.draft.status,
    write_path: 'online',
  };
}

/** `check_draft` 实现（只读状态与影响摘要，不回传完整载荷）。 */
async function toolCheckDraft(
  deps: AiDeps,
  user: McpTokenUser,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const draftId = readString(args['draft_id']);
  if (!draftId) throw new ToolFault('缺少草稿 id');
  const draft = await getDraft(deps, draftId);
  await requirePlanAccess(deps, user, draft.plan_id, 'itinerary:read');
  return {
    draft_id: draft.id,
    plan_id: draft.plan_id,
    status: draft.status,
    base_version_id: draft.base_version_id,
    base_version_no: draft.base_version_no,
    expires_at: draft.expires_at,
    conflict: draft.conflict,
    diff_summary: summarizeTripDiff(draft.diff),
    diff: draft.diff,
    conflict_diff: draft.conflict_diff,
    review_path: reviewPath(draft.plan_id, draft.id),
  };
}

/** 写一条工具调用审计（失败只记日志，不阻断工具结果）。 */
async function auditToolCall(
  deps: AiDeps,
  req: Request,
  user: McpTokenUser,
  tool: string,
  planId: string | null,
  result: 'success' | 'failed',
): Promise<void> {
  try {
    await writeAudit(deps.db, {
      actorUserId: user.userId,
      actorRole: user.platformRole,
      action: 'mcp.tool_call',
      targetType: planId ? 'plan' : 'system',
      targetId: planId ?? user.userId,
      result,
      afterSnapshot: { tool, plan_id: planId },
      reason: null,
      ip: req.ip ?? 'unknown',
      userAgent: req.header('user-agent') ?? null,
      requestId: req.requestId,
    });
  } catch (error) {
    deps.logger.warn('mcp.audit_failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 提取计划 id（审计与错误返回用）。 */
function planIdFromArgs(args: Record<string, unknown>): string | null {
  const planId = readString(args['plan_id']);
  return planId || null;
}

/** 执行 `tools/call`。 */
async function callTool(
  deps: AiDeps,
  user: McpTokenUser,
  req: Request,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const name = readString(params['name']);
  if (!name) throw new JsonRpcFault(-32602, '缺少工具名');
  if (!(MCP_TOOL_NAMES as readonly string[]).includes(name)) {
    throw new JsonRpcFault(-32602, `未知工具：${name}`);
  }
  const args = isRecord(params['arguments']) ? params['arguments'] : {};
  let planId = planIdFromArgs(args);

  try {
    let payload: Record<string, unknown>;
    switch (name) {
      case 'list_trips':
        payload = await toolListTrips(deps, user);
        break;
      case 'get_trip':
        payload = await toolGetTrip(deps, user, args);
        planId = String(payload['plan_id'] ?? '') || planId;
        break;
      case 'create_draft':
        payload = await toolCreateDraft(deps, user, req, args);
        planId = String(payload['plan_id'] ?? '') || planId;
        break;
      case 'create_version':
        payload = await toolCreateVersion(deps, user, req, args);
        planId = String(payload['plan_id'] ?? '') || planId;
        break;
      case 'adopt_draft':
        payload = await toolAdoptDraft(deps, user, req, args);
        planId = String(payload['plan_id'] ?? '') || planId;
        break;
      case 'check_draft': {
        payload = await toolCheckDraft(deps, user, args);
        planId = String(payload['plan_id'] ?? '') || planId;
        break;
      }
      default:
        throw new JsonRpcFault(-32602, `未知工具：${name}`);
    }
    await auditToolCall(deps, req, user, name, planId, 'success');
    return toolResult(payload);
  } catch (error) {
    if (error instanceof ToolFault) {
      await auditToolCall(deps, req, user, name, planId, 'failed');
      return toolError(error.message);
    }
    if (error instanceof AppError) {
      await auditToolCall(deps, req, user, name, planId, 'failed');
      return toolError(error.message);
    }
    throw error;
  }
}

/** 选择协商后的协议版本。 */
function negotiateProtocol(params: Record<string, unknown>): string {
  const requested = readString(params['protocolVersion']);
  if (requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested;
  return MCP_PROTOCOL_VERSION;
}

/** 方法分发。 */
async function dispatch(
  deps: AiDeps,
  user: McpTokenUser,
  req: Request,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: negotiateProtocol(params),
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        instructions: MCP_INSTRUCTIONS,
      };
    case 'ping':
      return {};
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'tools/list':
      return { tools: MCP_TOOLS };
    case 'tools/call':
      return callTool(deps, user, req, params);
    default:
      throw new JsonRpcFault(-32601, `未知方法：${method}`);
  }
}

/** 创建公开 MCP 路由（挂在 `/api/mcp`）。 */
export function createMcpRouter(deps: AiDeps): Router {
  const router = Router();
  const rateWindows = new Map<string, { start: number; count: number }>();

  router.options('/', (_req: Request, res: Response) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.status(204).end();
  });

  router.post('/', async (req: Request, res: Response) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);
    const state = await isMcpEnabled(deps.db);
    if (!state.enabled) {
      const error = mcpDisabledError();
      res.status(503).json({ error: { code: error.code, message: error.message } });
      return;
    }

    const token = extractBearer(req);
    const user = token ? await resolveMcpToken(deps.db, token) : null;
    if (!user) {
      const error = mcpUnauthorizedError();
      res.status(401).json({ error: { code: error.code, message: error.message } });
      return;
    }

    const now = Date.now();
    const window = rateWindows.get(user.userId);
    if (!window || now - window.start >= 60_000) {
      rateWindows.set(user.userId, { start: now, count: 1 });
    } else {
      window.count += 1;
      if (window.count > state.rateLimit) {
        res.set('Retry-After', String(Math.ceil((60_000 - (now - window.start)) / 1000)));
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } });
        return;
      }
    }

    const body: unknown = req.body;
    const isNotification = isRecord(body) && body['id'] === undefined;
    if (!isRecord(body) || typeof body['method'] !== 'string') {
      res.status(200).json(jsonRpcError(isRecord(body) ? body['id'] : null, -32600, '无效的请求'));
      return;
    }

    const id = body['id'] ?? null;
    const method = body['method'];
    const params = isRecord(body['params']) ? body['params'] : {};

    try {
      const result = await dispatch(deps, user, req, method, params);
      if (result === null || isNotification) {
        res.status(202).end();
        return;
      }
      res.status(200).json({ jsonrpc: '2.0', id, result });
    } catch (error) {
      if (error instanceof JsonRpcFault) {
        res.status(200).json(jsonRpcError(id, error.code, error.message));
        return;
      }
      deps.logger.error('mcp.internal_error', {
        requestId: req.requestId,
        message: error instanceof Error ? error.message : String(error),
      });
      res.status(200).json(jsonRpcError(id, -32603, '服务内部错误'));
    }
  });

  return router;
}
