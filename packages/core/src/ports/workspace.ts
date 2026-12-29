import type {
  AiConfigRecord,
  AiJobInput,
  AiJobRecord,
  AttachmentMeta,
  DraftRecord,
  ExpenseRecord,
  ItineraryVersionDetail,
  MemberView,
  Plan,
  TemplateRecord,
  WorkspaceInfo,
} from '../domain/types.js';
import type { OperatorBindingProvider } from '../services/operatorContext.js';

export interface PlanRepository {
  list(includeDeleted?: boolean): Promise<Plan[]>;
  findById(id: string): Promise<Plan | undefined>;
  insert(plan: Plan): Promise<void>;
  update(plan: Plan): Promise<void>;
}

export interface MemberRepository {
  listByPlan(planId: string): Promise<MemberView[]>;
  findById(planId: string, memberId: string): Promise<MemberView | undefined>;
  insert(member: MemberView): Promise<void>;
  update(member: MemberView): Promise<void>;
}

export interface ItineraryRepository {
  /** 未删除的编号版本（快照、存档不在其中），按 version_no 降序。 */
  listByPlan(planId: string): Promise<ItineraryVersionDetail[]>;
  /** 未删除的未归档快照，最新在前。 */
  listSnapshots(planId: string): Promise<ItineraryVersionDetail[]>;
  /** 未删除的存档（命名 + 自动），最新在前。 */
  listArchives(planId: string): Promise<ItineraryVersionDetail[]>;
  findById(planId: string, versionId: string): Promise<ItineraryVersionDetail | undefined>;
  findActive(planId: string): Promise<ItineraryVersionDetail | undefined>;
  /** 仅统计编号版本的最大编号（墓碑保留编号，不复用）。 */
  maxVersionNo(planId: string): Promise<number>;
  insert(version: ItineraryVersionDetail): Promise<void>;
  /** 更新存档元数据（自动存档保留为命名存档）。 */
  update(version: ItineraryVersionDetail): Promise<void>;
  /** 设置或清除计划的唯一生效版本指针。 */
  setActiveVersion(planId: string, versionId: string | null): Promise<void>;
  deleteById(planId: string, versionId: string): Promise<void>;
}

export interface ExpenseRepository {
  listByPlan(planId: string, includeDeleted?: boolean): Promise<ExpenseRecord[]>;
  listSettlementByPlan(planId: string): Promise<{ records: ExpenseRecord[]; complete: boolean }>;
  findById(planId: string, expenseId: string): Promise<ExpenseRecord | undefined>;
  insert(expense: ExpenseRecord): Promise<void>;
  update(expense: ExpenseRecord): Promise<void>;
}

export interface DraftRepository {
  listByPlan(planId: string): Promise<DraftRecord[]>;
  findById(id: string): Promise<DraftRecord | undefined>;
  insert(draft: DraftRecord): Promise<void>;
  update(draft: DraftRecord): Promise<void>;
}

export interface TemplateRepository {
  list(): Promise<TemplateRecord[]>;
  findById(id: string): Promise<TemplateRecord | undefined>;
  insert(template: TemplateRecord): Promise<void>;
  update(template: TemplateRecord): Promise<void>;
  deleteById(id: string): Promise<void>;
}

export interface AiRepository {
  listConfigs(): Promise<AiConfigRecord[]>;
  getConfigById(id: string): Promise<AiConfigRecord | undefined>;
  getConfig(): Promise<AiConfigRecord | undefined>;
  createConfig(config: AiConfigRecord): Promise<void>;
  updateConfig(config: AiConfigRecord): Promise<void>;
  deleteConfig(id: string): Promise<void>;
  clearEnabledConfigs(): Promise<void>;
  setConfigEnabled(id: string, enabled: boolean): Promise<void>;
  findJob(id: string): Promise<AiJobRecord | undefined>;
  findJobByMutation(planId: string, mutationId: string): Promise<{ job: AiJobRecord; input: AiJobInput } | undefined>;
  insertJob(job: AiJobRecord, input: AiJobInput, mutationId?: string): Promise<void>;
  updateJob(job: AiJobRecord): Promise<void>;
  listJobs(planId: string): Promise<AiJobRecord[]>;
}

export interface AttachmentRepository {
  listAll(): Promise<AttachmentMeta[]>;
  listByPlan(planId: string): Promise<AttachmentMeta[]>;
  listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]>;
  findById(id: string): Promise<AttachmentMeta | undefined>;
  insert(attachment: AttachmentMeta): Promise<void>;
  deleteById(id: string): Promise<void>;
}

export interface MetaRepository {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

/**
 * 平台无关的本地工作空间仓储端口。
 * 生产实现：`@tripatlas/local-data` 的 SQLite 仓储；测试可用内存实现。
 * 事务回调内拿到的是同一个事务内的仓储集合，必须在回调内完成所有读写。
 */
/** 将本地清空及提交后收尾作为一次可恢复操作。 */
export interface WorkspaceResetPort {
  clear(workspace?: WorkspaceInfo): Promise<void>;
}

export interface WorkspaceStore {
  readonly meta: MetaRepository;
  readonly plans: PlanRepository;
  readonly members: MemberRepository;
  readonly itinerary: ItineraryRepository;
  readonly expenses: ExpenseRepository;
  readonly drafts: DraftRepository;
  readonly templates: TemplateRepository;
  readonly ai: AiRepository;
  readonly attachments: AttachmentRepository;
  /**
   * 与当前仓储（含事务）共用同一执行器的操作者绑定读取器。
   * 事务内校验权限时必须优先使用它，避免经外部驱动队列二次取连接造成重入等待。
   */
  readonly operatorBinding?: OperatorBindingProvider;
  transaction<T>(work: (tx: WorkspaceStore) => Promise<T>): Promise<T>;
  /** 清空全部业务表（保留表结构），用于恢复备份前的替换。 */
  clearAll(): Promise<void>;
}
