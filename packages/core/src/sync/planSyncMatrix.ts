/**
 * “计划类型 × 路由 × 能力”矩阵（纯规则，服务端与两端界面共用）。
 *
 * 两种计划类型：
 * - `local`：尚未进入账号计划库的本地空间计划（离线本地）；
 * - `bound`：已进入账号计划库的已同步计划（离线副本 + 服务端命令层独占写入）。
 *
 * 账号自有的活跃计划默认进入个人同步库；协作与公开分享和入库正交。
 * 协作成员通过共享副本获得只读/按角色写入能力，不进入成员个人计划库。
 * 服务端以计划绑定标记为唯一判定依据；本矩阵用于让界面与路由守卫共享同一份规则，
 * 服务端仍必须在每个写入口重新校验。所有新增写路由默认需要显式加入白名单。
 */

export type PlanSyncKind = 'local' | 'bound';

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
  | 'temporaryDraftAiGeneration'
  | 'draftAiAdoption'
  | 'mcpPlatformAiFormalWrite'
  | 'planPurge'
  | 'projectionRead';

export interface PlanSyncRouteAccess {
  readonly decision: PlanSyncDecision;
  /**
   * `true` 表示已绑定计划的命令层写入必须携带 `base_revision_id` 基线令牌；
   * 显式 `false` 或缺省表示命令层白名单例外（如程序化 MCP/AI 写回，不要求基线）。
   */
  readonly requiresBaseline?: boolean;
  /** 拒绝时返回给客户端的稳定错误码。 */
  readonly code?: 'PLAN_BOUND_COMMAND_ONLY';
  readonly note?: string;
}

export const PLAN_SYNC_KIND_LABELS: Readonly<Record<PlanSyncKind, string>> = {
  local: '未绑定本地计划',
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
const COMMAND_ONLY_WITH_BASELINE: PlanSyncRouteAccess = {
  decision: 'command_only',
  requiresBaseline: true,
};

/** 行 = 能力/路由，列 = 计划类型。 */
export const PLAN_SYNC_ROUTE_MATRIX: Readonly<
  Record<PlanSyncRoute, Readonly<Record<PlanSyncKind, PlanSyncRouteAccess>>>
> = {
  localCoreReadWrite: {
    local: ALLOWED,
    bound: { decision: 'allowed', note: '账号计划库的离线副本' },
  },
  onlineCollaborationInvite: {
    local: NOT_APPLICABLE,
    bound: { decision: 'allowed', note: '邀请与接受保持可用；已绑定计划接受邀请走命令层' },
  },
  accountMemberChange: {
    local: NOT_APPLICABLE,
    bound: { decision: 'allowed', note: '由成员服务在已绑定计划上转命令层处理' },
  },
  ownershipTransfer: {
    local: NOT_APPLICABLE,
    bound: {
      decision: 'online_only',
      note: '在线 owner 发起，服务端单事务执行计划库迁移（日志/快照/投影/blob/配额/epoch/审计）',
    },
  },
  publicShareCreate: {
    local: NOT_APPLICABLE,
    bound: { decision: 'allowed', note: '公开分享与同步解耦，不阻止入库也不因入库被关闭' },
  },
  fieldGroupWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  anonymousMemberWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  itineraryVersionWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  expenseWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  attachmentWrite: {
    local: { decision: 'allowed', note: '本地服务直接写入' },
    bound: COMMAND_ONLY_WITH_BASELINE,
  },
  temporaryDraftAiGeneration: {
    local: ALLOWED,
    bound: { decision: 'allowed', note: '允许临时草稿与生成，不写回计划' },
  },
  draftAiAdoption: {
    local: { decision: 'allowed', note: '本地服务采纳' },
    bound: { ...COMMAND_ONLY_WITH_BASELINE, note: '仅命令层单事务采纳' },
  },
  mcpPlatformAiFormalWrite: {
    local: NOT_APPLICABLE,
    bound: {
      decision: 'command_only',
      requiresBaseline: false,
      note: '首版仅支持读取与 version.create / draft.adopt 命令写回（按目标计划有效成员身份解析 actor）；程序化入口显式 baseline.skip，不要求 base_revision_id，并发冲突由 expected_active_version_id 检测、重放由 client_mutation_id 幂等键控制',
    },
  },
  planPurge: {
    local: { decision: 'allowed', note: '仅本地删除' },
    bound: {
      decision: 'online_only',
      note: '仅在线 owner 二次确认（同步命令 purge 或统一 purge 路由）；先经引用预检，存在未撤销冻结分享或草稿版本引用时拒绝',
    },
  },
  projectionRead: {
    local: NOT_APPLICABLE,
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
