import type {
  Expense,
  ExpenseCategory,
  MemberRole,
  Phase,
  TripData,
} from '@tripatlas/core/types';
import type { AiProtocol, PlatformPromptPlan } from '@tripatlas/core/ai';
import type { PlanOperatorAccess } from '../services/operatorContext.js';
import type { AiMaxTokensMode, AiReasoningEffort, AiTimeoutMode } from '../contracts/ai.js';
import type { Trip, TripCoords, TripEditScope, TripOp } from '../trip/index.js';

export type { Expense, ExpenseCategory, MemberRole, Phase, Trip, TripData, TripEditScope, TripOp };
export type { AiProtocol, PlatformPromptPlan };
export type { AiMaxTokensMode, AiReasoningEffort, AiTimeoutMode };

export type ItineraryVersionSource = 'manual' | 'import' | 'ai' | 'restore';
export type ItineraryImportLevel = 'L0' | 'L1' | 'L2' | 'L3';

export interface PlanForm {
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: Record<string, unknown>;
  accommodation_standard?: string;
  member_roles?: string[];
  notes?: string;
  /** 计划出发地坐标（地理编码/离线行政区中心解析后按计划持久化）。 */
  origin_coords?: TripCoords | null;
}

export interface Plan extends PlanForm {
  id: string;
  owner_user_id: string;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
  revision: number;
}

export interface PlanSummary extends Plan {
  my_role: MemberRole;
  member_count: number;
  itinerary_version_count: number;
  latest_version_no: number;
  latest_active_version_id?: string;
  latest_version_title?: string;
  expense_total_cents: number;
  budget_estimate_yuan: number;
  /** 计划级操作者上下文：角色、只读状态与可执行操作（UI 只消费，不复制资格矩阵）。 */
  access?: PlanOperatorAccess;
}

export interface MemberView {
  id: string;
  planId: string;
  userId?: string;
  displayName: string;
  role: MemberRole;
  avatarUrl?: string;
  contactType: 'phone' | 'email' | 'none';
  contactValue?: string;
  joinedAt: string;
  seq: number;
  status: 'active' | 'left';
}

/** 版本行种类：编号版本是用户可理解的历史里程碑；快照是未封存的当前内容。 */
export type ItineraryVersionKind = 'version' | 'snapshot';

export interface ItineraryVersionSummary {
  id: string;
  planId: string;
  kind?: ItineraryVersionKind;
  /** 编号版本从 1 递增；快照不占编号，固定为 0。 */
  versionNo: number;
  /** 展示顺序（默认等于 versionNo，展示与历史兼容用，不承担唯一性）。 */
  displayOrder?: number;
  source: ItineraryVersionSource;
  /** 仅编号版本出现在摘要列表；快照通过生效版本详情读取。 */
  importLevel?: ItineraryImportLevel;
  fingerprint: string;
  contractVersion: string;
  rendererVersion: string;
  /** 派生自哪个版本（补丁/重算/恢复等产生的新版本）。 */
  derivedFromVersionId?: string;
  /** 墓碑时间；墓碑版本不参与常规列表与查询。 */
  deletedAt?: string;
  isActive: boolean;
  createdBy?: string;
  note?: string;
  createdAt: string;
  title: string;
  dayCount: number;
}

export interface ItineraryVersionDetail extends ItineraryVersionSummary {
  /** 行程作者态（唯一真源）。 */
  trip: Trip;
  /** 编译后的只读视图。 */
  data: TripData;
  phases: Phase[];
  importReport?: unknown;
}

export interface ItineraryBundle {
  planId: string;
  versions: ItineraryVersionSummary[];
  active: ItineraryVersionSummary | null;
  activeDetail: ItineraryVersionDetail | null;
}

export interface SaveItineraryVersionInput {
  /** 整份行程作者态（导入 / 回退等）；与 ops 二选一。 */
  trip?: Trip;
  /** 相对于基准版本（baseVersionId 或当前生效版本）的语义操作。 */
  ops?: TripOp[];
  source?: ItineraryVersionSource;
  importLevel?: ItineraryImportLevel;
  note?: string;
  importReport?: unknown;
  /** 派生来源版本 ID（ops 的基准版本、采纳草稿或回退版本时记录）。 */
  baseVersionId?: string | null;
  /** 写入种类：缺省 version 生成编号版本；snapshot 只更新未封存的当前内容。 */
  mode?: 'version' | 'snapshot';
  /** 乐观并发：仅当当前生效行等于该值时才允许写入。 */
  expectedActiveVersionId?: string | null;
}

export interface ExpenseInput {
  occurred_on: string;
  phase_id?: string | null;
  phase_auto?: boolean;
  category: Expense['category'];
  payment_method: Expense['payment_method'];
  payer_id: string;
  amount: number;
  currency?: string;
  fx_rate?: number | null;
  unit_basis: Expense['unit_basis'];
  unit_price?: number | null;
  quantity?: number | null;
  split_mode: Expense['split_mode'];
  participants: string[];
  shares?: Record<string, number>;
  ratios?: Record<string, number>;
  note?: string | null;
  related_expense_id?: string | null;
  budget_item_id?: string | null;
  node_key?: string | null;
}

export interface ExpenseRecord extends Expense {
  planId: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  revision: number;
}

export interface ExpensePatch {
  occurred_on?: string;
  phase_id?: string | null;
  phase_auto?: boolean;
  category?: Expense['category'];
  payment_method?: Expense['payment_method'];
  payer_id?: string;
  amount?: number;
  currency?: string;
  fx_rate?: number | null;
  unit_basis?: Expense['unit_basis'];
  unit_price?: number | null;
  quantity?: number | null;
  split_mode?: Expense['split_mode'];
  participants?: string[];
  shares?: Record<string, number>;
  ratios?: Record<string, number>;
  note?: string | null;
  related_expense_id?: string | null;
  budget_item_id?: string | null;
  node_key?: string | null;
}

export interface ExpenseWithPhase extends ExpenseRecord {
  is_cross_phase_day?: boolean;
  out_of_trip?: boolean;
}

export interface DraftRecord {
  id: string;
  planId: string;
  /** 基准版本 ID；首版草稿为 null。 */
  baseVersionId: string | null;
  /** 基准版本号（仅用于展示）。 */
  baseVersionNo: number;
  /** 行程作者态（唯一真源）。 */
  trip: Trip;
  /** 编译后的只读视图（展示 / 对比用）。 */
  payload: TripData;
  issues?: unknown;
  /** AI 提交草稿时附带的修改说明（可选）。 */
  aiReply?: string | null;
  sourceChannel: string;
  status: 'pending' | 'adopted' | 'rejected' | 'discarded';
  createdAt: string;
  adoptedVersionId?: string;
}

export interface TemplateRecord {
  id: string;
  name: string;
  /** 模板的行程作者态。 */
  trip: Trip;
  /** 编译后的只读视图（模板列表展示用）。 */
  data: TripData;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  createdAt: string;
  mode: 'local';
}

export interface AiConfigView extends AiGenerationState {
  id: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  keyHint: string | null;
  updatedAt: string | null;
}

export interface AiConfigInput extends Partial<AiGenerationState> {
  name?: string;
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface AiConfigRecord extends AiGenerationState {
  id: string;
  name: string;
  enabled: boolean;
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiGenerationState {
  reasoningEffort: AiReasoningEffort;
  maxTokensMode: AiMaxTokensMode;
  maxTokens: number | null;
  timeoutMode: AiTimeoutMode;
  timeoutSeconds: number | null;
}

export interface AiConnectionTestView {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  detail: string;
}

export type AiJobStatus = 'running' | 'succeeded' | 'failed';
export type AiJobMode = 'create' | 'edit';

export interface AiJobRecord {
  id: string;
  planId: string;
  mode: AiJobMode;
  status: AiJobStatus;
  configId: string | null;
  model: string;
  draftId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface AiJobInput {
  mode?: AiJobMode;
  baseVersionId?: string;
  days?: number;
  extraRequirements?: string;
  /** 编辑范围：整份或按天；不传时为整份。 */
  scope?: TripEditScope;
  clientMutationId?: string;
}

export interface AiJobResult {
  job: AiJobRecord;
  draft: DraftRecord | null;
}

/** 本地附件元数据；文件内容由 AttachmentFileStore 保存在私有目录。 */
export interface AttachmentMeta {
  id: string;
  planId: string;
  expenseId?: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  /** 内容 SHA-256（64 位小写十六进制）。 */
  sha256?: string;
  createdAt: string;
  /** 墓碑时间；墓碑附件不参与常规列表。 */
  deletedAt?: string;
}

export interface AttachmentInput {
  planId: string;
  expenseId?: string;
  fileName: string;
  mimeType?: string;
  bytes: Uint8Array;
}

export interface AttachmentContent {
  attachment: AttachmentMeta;
  bytes: Uint8Array;
}

export interface ImportResult {
  ok: boolean;
  trip?: TripData;
  issues: import('../trip/validate.js').TripIssue[];
  summary?: string;
  message: string;
}

export interface WorkspaceSnapshot {
  format: 'tripatlas-local-backup';
  /** v1 旧格式长期可导入；v2 增加 missingFiles 显式记录“元数据有、内容未下载”的附件。 */
  formatVersion: 2;
  exportedAt: string;
  workspace: WorkspaceInfo;
  tables: Record<string, Array<Record<string, unknown>>>;
  /** 附件文件内容（attachment id -> Base64），与 attachments 表一起构成完整快照。 */
  files?: Record<string, string>;
  /** v2：元数据存在但内容尚未下载 / 当前缺失的附件 id 列表（显式记录，不默认报错）。 */
  missingFiles?: string[];
}

export interface RestoreResult {
  restored: true;
  plans: number;
  expenses: number;
  versions: number;
  attachments?: number;
  /** v2 恢复时内容未随备份提供的附件元数据数量（仅元数据，不可读取内容）。 */
  missingAttachments?: number;
}

export interface BackupFileInfo {
  name: string;
  createdAt: string;
  sizeBytes: number;
}

/** 本地数据层的备份/恢复端口，由 local-data 注入。 */
export interface WorkspaceBackupPort {
  exportSnapshot(): Promise<WorkspaceSnapshot>;
  importSnapshot(snapshot: unknown): Promise<RestoreResult>;
}

export interface WorkspaceDeps {
  workspaceName?: string;
  ownerDisplayName?: string;
  defaultAi?: { protocol: AiProtocol; baseUrl: string; model: string; apiKey?: string };
}
