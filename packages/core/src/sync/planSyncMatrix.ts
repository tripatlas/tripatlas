/**
 * “计划类型 × 路由 × 能力”矩阵（纯规则，服务端与两端界面共用）。
 *
 * 三种计划类型：
 * - `local`：尚未绑定账号计划库的本地空间计划（离线本地）；
 * - `onlineOnly`：账号里的在线计划，但未进入同步库（在线专用，保留现有协作与分享）；
 * - `bound`：已进入账号计划库的已同步计划（离线副本 + 服务端命令层独占写入）。
 *
 * 服务端以计划绑定标记为唯一判定依据；本矩阵用于让界面与路由守卫共享同一份规则，
 * 服务端仍必须在每个写入口重新校验。所有新增写路由默认需要显式加入白名单。
 */

export type PlanSyncKind = 'local' | 'onlineOnly' | 'bound';

export type PlanSyncDecision =
  /** 直接允许（本地服务或已同步计划的离线副本读写）。 */
  | 'allowed'
  /** 该类型计划不适用此能力。 */
  | 'not_applicable'
  /** 保持现有在线路径行为。 */
  | 'existing_behavior'
  /** 只能走服务端命令层（已绑定计划需要携带基线令牌）。 */
  | 'command_only'
  /** 仅允许在线专用流程（首版指在线 owner 二次确认的整计划清除）。 */
  | 'online_only'
  /** 明确拒绝。 */
  | 'denied';

export type PlanSyncRoute =
  | 'localCoreReadWrite'
  | 'onlineCollaborationInvite'
  | 'accountMemberChange'
  | 'ownershipTransfer'
  | 'publicShareCreate'
  | 'fieldGroupWrite'
  | 'anonymousMemberWrite'
  | 'itineraryVersionWrite'
  | 'expenseWrite'
  | 'attachmentWrite'
  | 'legacySyncPush'
  | 'temporaryDraftAiGeneration'
  | 'draftAiAdoption'
  | 'mcpPlatformAiFormalWrite'
  | 'planPurge'
  | 'projectionRead';

export interface PlanSyncRouteAccess {
  readonly decision: PlanSyncDecision;
  /** 已绑定计划的命令层写入必须携带基线令牌。 */
  readonly requiresBaseline?: boolean;
  /** 拒绝时返回给客户端的稳定错误码。 */
  readonly code?: 'PLAN_BOUND_COMMAND_ONLY';
  readonly note?: string;
}

export const PLAN_SYNC_KIND_LABELS: Readonly<Record<PlanSyncKind, string>> = {
  local: '未绑定本地计划',
  onlineOnly: '未入同步库的在线计划（在线专用）',
  bound: '已绑定计划（已同步计划）',
};

export const PLAN_SYNC_ROUTE_LABELS: Readonly<Record<PlanSyncRoute, string>> = {
  localCoreReadWrite: '本地核心离线读写',
  onlineCollaborationInvite: '在线协作与邀请（创建与接受）',
  accountMemberChange: '账号成员变更',
  ownershipTransfer: '所有权转移',
  publicShareCreate: '公开分享创建',
  fieldGroupWrite: '计划资料字段组写入',
  anonymousMemberWrite: '匿名成员写入',
  itineraryVersionWrite: '行程版本写入',
  expenseWrite: '账单写入',
  attachmentWrite: '附件写入',
  legacySyncPush: '旧 /api/sync 推送',
  temporaryDraftAiGeneration: '草稿与 AI 临时生成',
  draftAiAdoption: '草稿与 AI 正式采纳',
  mcpPlatformAiFormalWrite: 'MCP 与平台 AI 正式写回',
  planPurge: '彻底删除整计划',
  projectionRead: '投影只读与管理视图',
};

export const PLAN_SYNC_DECISION_LABELS: Readonly<Record<PlanSyncDecision, string>> = {
  allowed: '允许',
  not_applicable: '不适用',
  existing_behavior: '保持现有行为',
  command_only: '仅命令层（带基线令牌）',
  online_only: '仅在线流程',
  denied: '拒绝',
};

const ALLOWED: PlanSyncRouteAccess = { decision: 'allowed' };
const NOT_APPLICABLE: PlanSyncRouteAccess = { decision: 'not_applicable' };
const EXISTING: PlanSyncRouteAccess = { decision: 'existing_behavior' };
const COMMAND_ONLY_WITH_BASELINE: PlanSyncRouteAccess = {
  decision: 'command_only',
  requiresBaseline: true,
};
const DENIED_COMMAND_ONLY: PlanSyncRouteAccess = {
  decision: 'denied',
  code: 'PLAN_BOUND_COMMAND_ONLY',
};

/** 行 = 能力/路由，列 = 计划类型。 */
export const PLAN_SYNC_ROUTE_MATRIX: Readonly<
  Record<PlanSyncRoute, Readonly<Record<PlanSyncKind, PlanSyncRouteAccess>>>
> = {
  localCoreReadWrite: {
    local: ALLOWED,
    onlineOnly: NOT_APPLICABLE,
    bound: { decision: 'allowed', note: '账号计划库的离线副本' },
  },
  onlineCollaborationInvite: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: { ...DENIED_COMMAND_ONLY, note: '邀请创建与接受均拒绝；绑定前已签发邀请在绑定时作废或接受时拒绝' },
  },
  accountMemberChange: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: DENIED_COMMAND_ONLY,
  },
  ownershipTransfer: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: DENIED_COMMAND_ONLY,
  },
  publicShareCreate: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: DENIED_COMMAND_ONLY,
  },
  fieldGroupWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    onlineOnly: EXISTING,
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  anonymousMemberWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    onlineOnly: EXISTING,
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  itineraryVersionWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    onlineOnly: EXISTING,
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  expenseWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    onlineOnly: EXISTING,
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  attachmentWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    onlineOnly: EXISTING,
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  legacySyncPush: {
    local: NOT_APPLICABLE,
    onlineOnly: { decision: 'not_applicable', note: '不用于此类计划' },
    bound: { decision: 'denied', code: 'PLAN_BOUND_COMMAND_ONLY', note: '绑定前旧同步数据不导入新库' },
  },
  temporaryDraftAiGeneration: {
    local: ALLOWED,
    onlineOnly: EXISTING,
    bound: { decision: 'allowed', note: '允许临时草稿与生成，不写回计划' },
  },
  draftAiAdoption: {
    local: { decision: 'allowed', note: '本地服务采纳' },
    onlineOnly: EXISTING,
    bound: { ...COMMAND_ONLY_WITH_BASELINE, note: '仅命令层单事务采纳' },
  },
  mcpPlatformAiFormalWrite: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: { decision: 'denied', code: 'PLAN_BOUND_COMMAND_ONLY', note: '首版关闭已同步计划的正式写回' },
  },
  planPurge: {
    local: { decision: 'allowed', note: '仅本地删除' },
    onlineOnly: EXISTING,
    bound: { decision: 'online_only', note: '仅在线 owner 二次确认的库级清除' },
  },
  projectionRead: {
    local: NOT_APPLICABLE,
    onlineOnly: EXISTING,
    bound: { decision: 'allowed', note: '由投影与只读模型提供' },
  },
};

/** 查询某个计划类型在指定路由/能力上的访问规则。 */
export function getPlanSyncRouteAccess(route: PlanSyncRoute, kind: PlanSyncKind): PlanSyncRouteAccess {
  return PLAN_SYNC_ROUTE_MATRIX[route][kind];
}

/** 判断该计划类型与路由是否必须由服务端命令层处理。 */
export function requiresPlanSyncCommandLayer(route: PlanSyncRoute, kind: PlanSyncKind): boolean {
  return getPlanSyncRouteAccess(route, kind).decision === 'command_only';
}

/** 把矩阵决策转换为给用户/界面的一句话说明。 */
export function describePlanSyncRouteAccess(route: PlanSyncRoute, kind: PlanSyncKind): string {
  const access = getPlanSyncRouteAccess(route, kind);
  const base = PLAN_SYNC_DECISION_LABELS[access.decision];
  return access.note ? `${base}：${access.note}` : base;
}
