import type { AiProtocol } from '@tripatlas/core/ai';

import type { WorkspaceBackupPort } from '../domain/types.js';
import type { AiTransport } from '../ports/ai.js';
import type { AttachmentFileStore } from '../ports/attachments.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { PlaceGeocoderPort } from '../ports/geocoder.js';
import type { SecretStore } from '../ports/platform.js';
import type { WorkspaceResetPort, WorkspaceStore } from '../ports/workspace.js';
import { createAiService, type AiService } from './aiService.js';
import { createAttachmentService, type AttachmentService } from './attachmentService.js';
import { createDraftService, type DraftService } from './draftService.js';
import { createExpenseService, type ExpenseService } from './expenseService.js';
import { createItineraryService, type ItineraryService } from './itineraryService.js';
import { createMemberService, type MemberService } from './memberService.js';
import type { OperatorBindingProvider } from './operatorContext.js';
import { createPlanService, type PlanService } from './planService.js';
import {
  createDataService,
  createRoutePlanService,
  createTemplateService,
  createWorkspaceService,
  type DataService,
  type MaintenancePort,
  type TemplateService,
  type WorkspaceService,
} from './workspaceAdminServices.js';

export interface WorkspaceApp {
  readonly workspace: WorkspaceService;
  readonly plans: PlanService;
  readonly createPlanFromRoute: ReturnType<typeof createRoutePlanService>;
  readonly members: MemberService;
  readonly itinerary: ItineraryService;
  readonly expenses: ExpenseService;
  readonly drafts: DraftService;
  readonly templates: TemplateService;
  readonly ai: AiService;
  readonly attachments: AttachmentService;
  readonly data: DataService;
}

const UNAVAILABLE_FILES: AttachmentFileStore = {
  async put() { throw new Error('当前平台未配置附件文件存储'); },
  async get() { throw new Error('当前平台未配置附件文件存储'); },
  async delete() { throw new Error('当前平台未配置附件文件存储'); },
  async listIds() { throw new Error('当前平台未配置附件文件存储'); },
};

export interface WorkspaceAppDeps {
  readonly store: WorkspaceStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly secrets: SecretStore;
  readonly transport: AiTransport;
  readonly backup: WorkspaceBackupPort;
  /** 附件文件存储（应用私有目录）；未注入时附件能力不可用且无法备份/恢复带附件的快照。 */
  readonly files?: AttachmentFileStore;
  readonly workspaceName?: string;
  readonly ownerDisplayName?: string;
  readonly defaultAi?: { protocol: AiProtocol; baseUrl: string; model: string; apiKey?: string };
  /** 空间操作者绑定提供器（本地 SQLite 读取 sync_binding / sync_member_links）；未注入 = 未绑定本地 owner。 */
  readonly operatorBinding?: OperatorBindingProvider;
  /** 维护闸门：备份/恢复/清空/绑定/解绑/迁移期间独占并取消在途同步。 */
  readonly maintenance?: MaintenancePort;
  /** 可选地理编码器（本地/移动端未配置或离线时缺省 null，坐标保持未定位）。 */
  readonly placeGeocoder?: PlaceGeocoderPort | null;
  readonly geocodingMinConfidence?: number;
  readonly workspaceReset?: WorkspaceResetPort;
  /** @deprecated 改用 workspaceReset 和支持持久收尾的备份端口；最早在 2.0.0 移除。 */
  readonly prepareSyncCredentialCleanup?: () => Promise<() => Promise<void>>;
}

/**
 * 组合平台无关的业务核心。
 * 同一套用例可被 App 本地模式（SQLite + 直连模型）与后续 Web/服务端适配层复用。
 */
export function createWorkspaceApp(deps: WorkspaceAppDeps): WorkspaceApp {
  const files = deps.files;
  const operatorBinding = deps.operatorBinding;
  const maintenance = deps.maintenance;
  const backup: WorkspaceBackupPort = maintenance
    ? {
        exportSnapshot: () => maintenance.runExclusive('backup', () => deps.backup.exportSnapshot()),
        importSnapshot: (snapshot) =>
          maintenance.runExclusive('restore', () => deps.backup.importSnapshot(snapshot)),
      }
    : deps.backup;
  const plans = createPlanService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    ownerDisplayName: deps.ownerDisplayName ?? '我',
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const members = createMemberService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const itinerary = createItineraryService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    ...(operatorBinding ? { operatorBinding } : {}),
    ...(deps.placeGeocoder !== undefined ? { placeGeocoder: deps.placeGeocoder } : {}),
    ...(deps.geocodingMinConfidence !== undefined
      ? { geocodingMinConfidence: deps.geocodingMinConfidence }
      : {}),
  });
  const expenses = createExpenseService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const drafts = createDraftService({ store: deps.store, itinerary, clock: deps.clock });
  const templates = createTemplateService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    plans,
    itinerary,
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const createPlanFromRoute = createRoutePlanService({
    store: deps.store,
    plans,
    itinerary,
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const ai = createAiService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    secrets: deps.secrets,
    transport: deps.transport,
    ...(deps.defaultAi ? { defaultAi: deps.defaultAi } : {}),
    ...(deps.placeGeocoder !== undefined ? { placeGeocoder: deps.placeGeocoder } : {}),
    ...(deps.geocodingMinConfidence !== undefined
      ? { geocodingMinConfidence: deps.geocodingMinConfidence }
      : {}),
  });
  const attachments = createAttachmentService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    files: files ?? UNAVAILABLE_FILES,
    ...(operatorBinding ? { operatorBinding } : {}),
  });
  const workspace = createWorkspaceService({
    store: deps.store,
    clock: deps.clock,
    ids: deps.ids,
    ...(files ? { files } : {}),
    ...(deps.workspaceName ? { workspaceName: deps.workspaceName } : {}),
    ...(maintenance ? { maintenance } : {}),
    ...(operatorBinding ? { operatorBinding } : {}),
    ...(deps.workspaceReset ? { workspaceReset: deps.workspaceReset } : {}),
    ...(!deps.workspaceReset && deps.prepareSyncCredentialCleanup
      ? { prepareSyncCredentialCleanup: deps.prepareSyncCredentialCleanup }
      : {}),
  });
  const data = createDataService({
    store: deps.store,
    clock: deps.clock,
    itinerary,
    backup,
    ...(files ? { files } : {}),
    ...(maintenance ? { maintenance } : {}),
    ...(operatorBinding ? { operatorBinding } : {}),
    ...(deps.workspaceReset ? { workspaceReset: deps.workspaceReset } : {}),
    ...(!deps.workspaceReset && deps.prepareSyncCredentialCleanup
      ? { prepareSyncCredentialCleanup: deps.prepareSyncCredentialCleanup }
      : {}),
    ...(deps.placeGeocoder !== undefined ? { placeGeocoder: deps.placeGeocoder } : {}),
    ...(deps.geocodingMinConfidence !== undefined
      ? { geocodingMinConfidence: deps.geocodingMinConfidence }
      : {}),
  });
  return { workspace, plans, createPlanFromRoute, members, itinerary, expenses, drafts, templates, ai, attachments, data };
}
