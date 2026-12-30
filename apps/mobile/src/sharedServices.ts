/**
 * 移动端本地宿主适配器（Android/iOS 共用）：把 `@tripatlas/core` 的 WorkspaceApp
 * 适配成共享 UI 的应用服务契约。共享 UI 只感知 `OnlineServices`，本地数据仍走核心服务与 SQLite。
 */

import {
  DRAFT_TTL_DAYS,
  buildDraftConflict,
  computeDraftPlanSync,
  countDraftReviewIssues,
  isDraftExpired,
  isDraftReviewIssue,
  planDayCount,
  mergeTripIssues,
  prepareStoredTrip,
  requireConfirmedSettlement,
  type AttachmentMeta,
  type DraftIssue,
  type DraftRecord,
  type DraftStatus as CoreDraftStatus,
  type ExpenseInput,
  type ExpensePatch,
  type ExpenseWithPhase,
  type ItineraryVersionDetail as CoreVersionDetail,
  type ItineraryVersionSummary as CoreVersionSummary,
  type MemberView,
  type Plan,
  type PlanForm as CorePlanForm,
  type SyncPort,
  type WorkspaceApp,
  type WorkspaceStore,
} from '@tripatlas/core';
import { AI_GENERATION_LIMITS } from '@tripatlas/core/ai';
import { diffTrips } from '@tripatlas/core/edit';
import {
  OnlineApiError,
  type AiConfigInput,
  type AiConfigProfileInput,
  type AiConfigProfileView,
  type AiConfigTestInput,
  type AiConnectionTestView,
  type AiGenerationJob,
  type OnlineItineraryBundle,
  type OnlineDeletedPlanSummary,
  type OnlineMember,
  type OnlinePlanDetail,
  type OnlinePlanForm,
  type OnlinePlanSummary,
  type OnlineServices,
  type OnlineSyncConflict,
  type OnlineSyncConflictResolution,
} from '@tripatlas/core/contracts';
import { readConfirmedAnonymousMembers, recordAnonymousMemberDirectory } from '@tripatlas/local-data';

/** 适配器依赖：核心工作空间、底层仓储（草稿写入）与可选同步端口。 */
export interface LocalUiServicesDeps {
  app: WorkspaceApp;
  store: WorkspaceStore;
  sync?: SyncPort;
  /** 注册表切换后、宿主重载前，旧服务仍指向原来的数据库。 */
  openedSpace?: { id: string; readActiveId: () => Promise<string | null> };
}

/** 远端目录只补成员类型，列表与其他字段仍以本地投影为准。 */
export interface LocalUiServices extends OnlineServices {
  listMembersWithDirectory(
    planId: string,
    readDirectory: () => Promise<ReadonlyMap<string, boolean> | undefined>,
  ): ReturnType<OnlineServices['members']['listMembers']>;
}

const DRAFT_TTL_MS = DRAFT_TTL_DAYS * 86_400_000;

function tagsOf(preferences: Record<string, unknown> | undefined): string[] {
  const tags = preferences?.['tags'];
  return Array.isArray(tags) ? tags.map(String) : [];
}

function toCorePlanForm(form: OnlinePlanForm): CorePlanForm {
  return {
    title: form.title,
    origin: form.origin,
    destinations: [...form.destinations],
    ...(form.date_from !== undefined ? { date_from: form.date_from } : {}),
    ...(form.date_to !== undefined ? { date_to: form.date_to } : {}),
    travelers: form.travelers,
    ...(form.budget_min !== undefined ? { budget_min: form.budget_min } : {}),
    ...(form.budget_max !== undefined ? { budget_max: form.budget_max } : {}),
    preferences: { tags: [...form.preferences] },
    ...(form.accommodation_standard !== undefined
      ? { accommodation_standard: form.accommodation_standard }
      : {}),
    ...(form.member_roles !== undefined ? { member_roles: [...form.member_roles] } : {}),
    ...(form.notes !== undefined ? { notes: form.notes } : {}),
  };
}

function toUiPlanDetail(plan: Plan, syncBound = false): OnlinePlanDetail {
  return {
    id: plan.id,
    owner_user_id: plan.owner_user_id,
    title: plan.title,
    origin: plan.origin,
    destinations: plan.destinations,
    ...(plan.date_from ? { date_from: plan.date_from } : {}),
    ...(plan.date_to ? { date_to: plan.date_to } : {}),
    travelers: plan.travelers,
    ...(plan.budget_min !== undefined ? { budget_min: plan.budget_min } : {}),
    ...(plan.budget_max !== undefined ? { budget_max: plan.budget_max } : {}),
    preferences: tagsOf(plan.preferences),
    accommodation_standard: plan.accommodation_standard ?? '',
    member_roles: plan.member_roles ? [...plan.member_roles] : [],
    notes: plan.notes ?? '',
    sync_bound: syncBound,
    revision: plan.revision,
  };
}

function toUiPlan(plan: Plan, syncBound = false): import('@tripatlas/core/contracts').Plan {
  return {
    ...toUiPlanDetail(plan, syncBound),
    accommodation_standard: plan.accommodation_standard ?? '',
    member_roles: plan.member_roles ? [...plan.member_roles] : [],
    notes: plan.notes ?? '',
    preferences: tagsOf(plan.preferences),
    owner_user_id: plan.owner_user_id,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    ...(plan.deleted_at ? { deleted_at: plan.deleted_at } : {}),
    sync_bound: syncBound,
    revision: plan.revision,
  };
}

function toUiMember(member: MemberView, isAnonymous: boolean): import('@tripatlas/core/contracts').Member {
  return {
    id: member.id,
    user_id: member.userId ?? '',
    plan_id: member.planId,
    display_name: member.displayName,
    role: member.role,
    contact: member.contactType,
    joined_at: member.joinedAt,
    status: member.status === 'left' ? 'exited' : 'active',
    is_anonymous: isAnonymous,
    seq: member.seq,
  };
}

function toUiVersionSummary(version: CoreVersionSummary): import('@tripatlas/core/contracts').ItineraryVersionSummary {
  return {
    id: version.id,
    kind: version.kind ?? 'version',
    version_no: version.versionNo,
    ...(version.derivedFromVersionId ? { derived_from_version_id: version.derivedFromVersionId } : {}),
    ...(version.archiveKind ? { archive_kind: version.archiveKind } : {}),
    ...(version.archiveName ? { archive_name: version.archiveName } : {}),
    ...(version.archiveTrigger ? { archive_trigger: version.archiveTrigger } : {}),
    source: version.source,
    ...(version.importLevel ? { import_level: version.importLevel } : {}),
    ...(version.note ? { note: version.note } : {}),
    created_at: version.createdAt,
    is_active: version.isActive,
    fingerprint: version.fingerprint,
    contract_version: version.contractVersion,
    renderer_version: version.rendererVersion,
    created_by: version.createdBy ?? null,
  };
}

function toUiVersionDetail(version: CoreVersionDetail): import('@tripatlas/core/contracts').ItineraryVersionDetail {
  return {
    ...toUiVersionSummary(version),
    plan_id: version.planId,
    trip: version.trip,
    data: version.data,
    phases: version.phases,
  };
}

function toExpenseInput(expense: import('@tripatlas/core/types').Expense): ExpenseInput {
  return {
    occurred_on: expense.occurred_on,
    phase_id: expense.phase_id ?? null,
    phase_auto: expense.phase_auto,
    category: expense.category,
    payment_method: expense.payment_method,
    payer_id: expense.payer_id,
    amount: expense.amount,
    currency: expense.currency ?? 'CNY',
    fx_rate: expense.fx_rate ?? null,
    unit_basis: expense.unit_basis,
    unit_price: expense.unit_price ?? null,
    quantity: expense.quantity ?? null,
    split_mode: expense.split_mode,
    participants: [...expense.participants],
    shares: { ...expense.shares },
    note: expense.note ?? null,
    related_expense_id: expense.related_expense_id ?? null,
    budget_item_id: expense.budget_item_id ?? null,
    node_key: expense.node_key ?? null,
  };
}

function toExpensePatch(expense: Partial<import('@tripatlas/core/types').Expense>): ExpensePatch {
  const patch: ExpensePatch = {};
  if (expense.occurred_on !== undefined) patch.occurred_on = expense.occurred_on;
  if (expense.phase_id !== undefined) patch.phase_id = expense.phase_id ?? null;
  if (expense.phase_auto !== undefined) patch.phase_auto = expense.phase_auto;
  if (expense.category !== undefined) patch.category = expense.category;
  if (expense.payment_method !== undefined) patch.payment_method = expense.payment_method;
  if (expense.payer_id !== undefined) patch.payer_id = expense.payer_id;
  if (expense.amount !== undefined) patch.amount = expense.amount;
  if (expense.currency !== undefined) patch.currency = expense.currency;
  if (expense.fx_rate !== undefined) patch.fx_rate = expense.fx_rate ?? null;
  if (expense.unit_basis !== undefined) patch.unit_basis = expense.unit_basis;
  if (expense.unit_price !== undefined) patch.unit_price = expense.unit_price ?? null;
  if (expense.quantity !== undefined) patch.quantity = expense.quantity ?? null;
  if (expense.split_mode !== undefined) patch.split_mode = expense.split_mode;
  if (expense.participants !== undefined) patch.participants = [...expense.participants];
  if (expense.shares !== undefined) patch.shares = { ...expense.shares };
  if (expense.note !== undefined) patch.note = expense.note ?? null;
  if (expense.related_expense_id !== undefined) {
    patch.related_expense_id = expense.related_expense_id ?? null;
  }
  if (expense.budget_item_id !== undefined) patch.budget_item_id = expense.budget_item_id ?? null;
  if (expense.node_key !== undefined) patch.node_key = expense.node_key ?? null;
  return patch;
}

function stripExpense(record: ExpenseWithPhase): import('@tripatlas/core/types').Expense {
  const {
    planId: _planId,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    deletedAt: _deletedAt,
    revision: _revision,
    is_cross_phase_day: _crossPhaseDay,
    out_of_trip: _outOfTrip,
    ...expense
  } = record;
  return expense;
}

function attachmentToReceipt(meta: AttachmentMeta): import('@tripatlas/core/contracts').Receipt {
  return {
    id: meta.id,
    plan_id: meta.planId,
    expense_id: meta.expenseId ?? '',
    mime: meta.mimeType,
    size_bytes: meta.byteSize,
    created_at: meta.createdAt,
  };
}

function toAiConfigInput(input: AiConfigProfileInput | AiConfigInput): {
  name?: string;
  protocol: import('@tripatlas/core').AiProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  reasoningEffort?: import('@tripatlas/core/contracts/ai').AiReasoningEffort;
  maxTokensMode?: import('@tripatlas/core/contracts/ai').AiMaxTokensMode;
  maxTokens?: number | null;
  timeoutMode?: import('@tripatlas/core/contracts/ai').AiTimeoutMode;
  timeoutSeconds?: number | null;
} {
  return {
    ...('name' in input && input.name !== undefined ? { name: input.name } : {}),
    protocol: input.protocol,
    baseUrl: input.base_url,
    model: input.model,
    ...(input.api_key ? { apiKey: input.api_key } : {}),
    ...(input.reasoning_effort !== undefined ? { reasoningEffort: input.reasoning_effort } : {}),
    ...(input.max_tokens_mode !== undefined ? { maxTokensMode: input.max_tokens_mode } : {}),
    ...(input.max_tokens !== undefined ? { maxTokens: input.max_tokens } : {}),
    ...(input.timeout_mode !== undefined ? { timeoutMode: input.timeout_mode } : {}),
    ...(input.timeout_seconds !== undefined ? { timeoutSeconds: input.timeout_seconds } : {}),
  };
}

function toAiConfigBaseView(view: Awaited<ReturnType<WorkspaceApp['ai']['getConfig']>>): Omit<
  AiConfigProfileView,
  'id' | 'name' | 'enabled' | 'created_at' | 'updated_at'
> {
  return {
    configured: view.configured,
    protocol: view.configured ? view.protocol : null,
    base_url: view.baseUrl,
    model: view.model,
    has_key: view.keyHint !== null,
    key_hint: view.keyHint,
    reasoning_effort: view.reasoningEffort,
    max_tokens_mode: view.maxTokensMode,
    max_tokens: view.maxTokens,
    timeout_mode: view.timeoutMode,
    timeout_seconds: view.timeoutSeconds,
    last_test: { ok: null, code: null, tested_at: null },
  };
}

function toAiConfigProfileView(view: Awaited<ReturnType<WorkspaceApp['ai']['getConfig']>>): AiConfigProfileView {
  return {
    ...toAiConfigBaseView(view),
    id: view.id,
    name: view.name,
    enabled: view.enabled,
    created_at: view.updatedAt,
    updated_at: view.updatedAt,
  };
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

/** 创建本地共享 UI 服务实现。 */
export function createLocalUiServices({ app, store, sync, openedSpace }: LocalUiServicesDeps): LocalUiServices {
  async function withOpenedSpace<T>(run: () => Promise<T>): Promise<T> {
    if (openedSpace && await openedSpace.readActiveId() !== openedSpace.id) {
      throw new Error('当前空间已变化，请重新打开应用后再操作。');
    }
    return run();
  }
  const localStore = new Map<string, string>();
  const sessionStore = new Map<string, string>();
  const aiJobs = new Map<string, AiGenerationJob>();
  const pendingMemberDirectories = new Map<string, symbol>();

  async function isSyncBoundPlan(planId: string): Promise<boolean> {
    if (!sync) return false;
    try {
      const status = await sync.readStatus();
      return status.binding === 'bound' || status.sharedPlanIds?.includes(planId) === true;
    } catch {
      return false;
    }
  }

  async function withReceipts(
    planId: string,
    expense: import('@tripatlas/core/types').Expense,
  ): Promise<import('@tripatlas/core/types').Expense> {
    try {
      const attachments = await app.attachments.listByExpense(planId, expense.id);
      const ids = attachments.map((item) => item.id);
      return { ...expense, receipts: ids.length > 0 ? ids : expense.receipts ?? [] };
    } catch {
      return expense;
    }
  }

  async function mapExpense(planId: string, record: ExpenseWithPhase): Promise<import('@tripatlas/core/types').Expense> {
    return withReceipts(planId, stripExpense(record));
  }

  function toDraftSummary(record: DraftRecord, now = new Date().toISOString()): import('@tripatlas/core/contracts').DraftSummary {
    const createdMs = Date.parse(record.createdAt);
    const fallbackExpiresAt = Number.isFinite(createdMs)
      ? new Date(createdMs + DRAFT_TTL_MS).toISOString()
      : record.createdAt;
    const expiresAt = record.expiresAt ?? fallbackExpiresAt;
    const issues = Array.isArray(record.issues) ? (record.issues as DraftIssue[]) : [];
    const payload = record.payload;
    return {
      id: record.id,
      plan_id: record.planId,
      title: payload?.title,
      base_version_id: record.baseVersionId,
      base_version_no: record.baseVersionNo,
      status: record.status,
      source_channel: record.sourceChannel as import('@tripatlas/core/contracts').DraftSourceChannel,
      created_at: record.createdAt,
      updated_at: record.updatedAt ?? record.createdAt,
      expires_at: expiresAt,
      reply: record.reply ?? null,
      expired: isDraftExpired(record.status, expiresAt, now),
      adopted_version_id: record.adoptedVersionId ?? null,
      issues_count: countDraftReviewIssues(issues),
      trip_summary: {
        days: payload?.days?.length ?? 0,
        places: payload?.places?.length ?? 0,
        budget_items: payload?.budget_items?.length ?? 0,
      },
    };
  }

  async function toDraftView(record: DraftRecord): Promise<import('@tripatlas/core/contracts').DraftView> {
    const issues = Array.isArray(record.issues) ? (record.issues as DraftIssue[]) : [];
    const active = await app.itinerary.getActive(record.planId).catch(() => null);
    const base = record.baseVersionId
      ? await app.itinerary.getVersion(record.planId, record.baseVersionId).catch(() => null)
      : null;
    const conflict = active
      ? buildDraftConflict(
          record.baseVersionId,
          active.id,
          record.baseVersionNo,
          active.versionNo ?? 0,
        )
      : null;
    const baseDetail = base;
    const currentDetail =
      conflict && active
        ? await app.itinerary.getVersion(record.planId, active.id).catch(() => null)
        : null;
    const diff = baseDetail ? diffTrips(baseDetail.data, record.payload) : null;
    const conflictDiff = currentDetail ? diffTrips(currentDetail.data, record.payload) : null;
    const plan = await app.plans.get(record.planId).catch(() => null);
    let planSync: import('@tripatlas/core/contracts').DraftView['plan_sync'] = null;
    if (plan) {
      let daysBefore = planDayCount({ start_date: plan.date_from, end_date: plan.date_to });
      if (active) {
        const activeDetail =
          currentDetail ?? (await app.itinerary.getVersion(record.planId, active.id).catch(() => null));
        daysBefore = activeDetail ? activeDetail.trip.days.length : (active.dayCount ?? 0);
      }
      const sync = computeDraftPlanSync(
        { start_date: plan.date_from, end_date: plan.date_to },
        daysBefore,
        record.trip.days.length,
      ).sync;
      planSync = sync.will_update ? sync : null;
    }
    return {
      ...toDraftSummary(record),
      payload: record.payload,
      trip: record.trip,
      issues,
      reply: record.reply ?? null,
      ai_reply: record.aiReply ?? null,
      created_by: null,
      conflict,
      diff,
      conflict_diff: conflictDiff,
      plan_sync: planSync,
    };
  }

  async function requireDraft(draftId: string): Promise<DraftRecord> {
    return app.drafts.get(draftId);
  }

  function fallbackUnavailable(action: string): never {
    throw new Error(`本地模式未连接服务端，无法${action}`);
  }

  const plans: OnlineServices['plans'] = {
    async createPlan(form) {
      const plan = await app.plans.create(toCorePlanForm(form));
      return { id: plan.id };
    },
    createFromRoute: (input) => withOpenedSpace(async () => {
      const plan = await app.createPlanFromRoute(input);
      return { id: plan.id };
    }),
    async listPlans(sort = 'created_at') {
      const list = await app.plans.list();
      const mapped: OnlinePlanSummary[] = list.map((plan) => ({
        id: plan.id,
        title: plan.title,
        origin: plan.origin,
        destinations: plan.destinations,
        ...(plan.date_from ? { date_from: plan.date_from } : {}),
        ...(plan.date_to ? { date_to: plan.date_to } : {}),
        travelers: plan.travelers,
        ...(plan.budget_min !== undefined ? { budget_min: plan.budget_min } : {}),
        ...(plan.budget_max !== undefined ? { budget_max: plan.budget_max } : {}),
        my_role: plan.my_role,
        latest_version_no: plan.latest_version_no,
        expense_total_cents: plan.expense_total_cents,
        budget_estimate_yuan: plan.budget_estimate_yuan,
      }));
      if (sort === 'start_date') {
        mapped.sort((a, b) => (a.date_from ?? '9999-12-31').localeCompare(b.date_from ?? '9999-12-31'));
      }
      return mapped;
    },
    async listDeletedPlans() {
      const list = await app.plans.list(true);
      return list
        .filter((plan) => Boolean(plan.deleted_at) && plan.my_role === 'owner')
        .map<OnlineDeletedPlanSummary>((plan) => ({
          id: plan.id,
          title: plan.title,
          deleted_at: plan.deleted_at ?? '',
        }))
        .sort((a, b) => b.deleted_at.localeCompare(a.deleted_at));
    },
    async getPlan(planId) {
      const plan = await app.plans.get(planId);
      return plan ? toUiPlanDetail(plan, await isSyncBoundPlan(planId)) : undefined;
    },
    async getPlanRecord(planId) {
      const plan = await app.plans.get(planId);
      return plan ? toUiPlan(plan, await isSyncBoundPlan(planId)) : undefined;
    },
    async updatePlan(planId, patch) {
      const corePatch: Partial<CorePlanForm> = {};
      if (patch.title !== undefined) corePatch.title = patch.title;
      if (patch.origin !== undefined) corePatch.origin = patch.origin;
      if (patch.destinations !== undefined) corePatch.destinations = [...patch.destinations];
      if (patch.date_from !== undefined) corePatch.date_from = patch.date_from;
      if (patch.date_to !== undefined) corePatch.date_to = patch.date_to;
      if (patch.travelers !== undefined) corePatch.travelers = patch.travelers;
      if ('budget_min' in patch) corePatch.budget_min = patch.budget_min;
      if ('budget_max' in patch) corePatch.budget_max = patch.budget_max;
      if (patch.preferences !== undefined) corePatch.preferences = { tags: [...patch.preferences] };
      if (patch.accommodation_standard !== undefined) {
        corePatch.accommodation_standard = patch.accommodation_standard;
      }
      if (patch.member_roles !== undefined) corePatch.member_roles = [...patch.member_roles];
      if (patch.notes !== undefined) corePatch.notes = patch.notes;
      await app.plans.update(planId, corePatch);
    },
    async deletePlan(planId) {
      await app.plans.delete(planId);
    },
    async restorePlan(planId) {
      await app.plans.restore(planId);
    },
    async transferOwnership(planId, toMemberId) {
      await app.members.transferOwnership(planId, toMemberId);
    },
    async listSyncConflicts(planId) {
      if (!sync) return [];
      const views = await sync.listConflicts();
      return views
        .filter((view) => view.planId === planId)
        .map<OnlineSyncConflict>((view) => ({
          conflictId: view.conflictId,
          planId: view.planId,
          register: view.register,
          candidates: view.candidates.map((candidate) => ({
            opId: candidate.opId,
            origin: candidate.origin ?? { replicaId: 'local', replicaSeq: 0 },
            value: candidate.value,
            ...(candidate.valueHash ? { valueHash: candidate.valueHash } : {}),
          })),
          resolvable: view.canResolve,
          ...(view.canResolve ? {} : { unresolvableReasonText: view.resolutionHint }),
        }));
    },
    async resolveSyncConflict(planId, conflictId, resolution: OnlineSyncConflictResolution) {
      if (!sync) throw new Error('本地模式尚未绑定同步空间');
      const views = await sync.listConflicts();
      const view = views.find((item) => item.conflictId === conflictId && item.planId === planId);
      if (!view) throw new Error('同步冲突不存在或已解决');
      const chosen =
        resolution.value !== undefined
          ? { value: resolution.value }
          : { candidateId: resolution.candidateId ?? '' };
      await sync.resolveConflict({
        planId,
        register: view.register,
        conflictId,
        resolvedCandidateIds: view.candidates.map((candidate) => candidate.opId),
        chosen,
      });
    },
  };

  async function isBoundMemberDirectory(planId: string): Promise<boolean> {
    if (!store.operatorBinding) return isSyncBoundPlan(planId);
    const binding = await store.operatorBinding();
    return binding.state === 'bound' || Object.hasOwn(binding.sharedMemberIdByPlan ?? {}, planId);
  }

  async function listMembersWithDirectory(
    planId: string,
    readDirectory?: () => Promise<ReadonlyMap<string, boolean> | undefined>,
  ): ReturnType<OnlineServices['members']['listMembers']> {
    return withOpenedSpace(async () => {
      const localMembers = (await app.members.list(planId)).filter((member) => member.status !== 'left');
      if (localMembers.length === 0) return [];
      if (!await isBoundMemberDirectory(planId)) {
        return localMembers.map((member) => toUiMember(member, !member.userId));
      }

      // 个人库只同步成员档案，未带 userId 的条目并不一定是匿名成员。
      const request = Symbol();
      if (readDirectory) pendingMemberDirectories.set(planId, request);
      try {
        const directory = await readDirectory?.().catch(() => undefined);
        return await withOpenedSpace(async () => {
          if (directory && !await isBoundMemberDirectory(planId)) {
            return (await app.members.list(planId))
              .filter((member) => member.status !== 'left')
              .map((member) => toUiMember(member, !member.userId));
          }
          const confirmed = directory && pendingMemberDirectories.get(planId) === request
            ? await store.transaction((tx) => pendingMemberDirectories.get(planId) === request
                ? recordAnonymousMemberDirectory(tx.meta, planId, directory)
                : readConfirmedAnonymousMembers(tx.meta, planId))
            : await readConfirmedAnonymousMembers(store.meta, planId);
          return localMembers.map((member) => toUiMember(member, !member.userId && confirmed.has(member.id)));
        });
      } finally {
        if (pendingMemberDirectories.get(planId) === request) pendingMemberDirectories.delete(planId);
      }
    });
  }

  async function assertLocalMemberEditable(planId: string, memberId: string): Promise<void> {
    if (!await isBoundMemberDirectory(planId)) return;
    const confirmed = await readConfirmedAnonymousMembers(store.meta, planId);
    if (!confirmed.has(memberId)) {
      throw new OnlineApiError(403, '该成员未确认为匿名成员，请联网后通过团队管理操作', 'FORBIDDEN');
    }
  }

  const members: OnlineServices['members'] = {
    listMembers: (planId) => listMembersWithDirectory(planId),
    async inviteMember() {
      return fallbackUnavailable('生成邀请链接');
    },
    async previewInvitation() {
      throw new OnlineApiError(503, '当前离线或未绑定账号计划库，无法预览邀请', 'OFFLINE');
    },
    async acceptInvitation(): Promise<OnlineMember> {
      return fallbackUnavailable('接受邀请');
    },
    async updateMemberRole(planId, memberId, role) {
      if (role === 'owner') throw new Error('请使用转移所有权，不能直接把成员改为拥有者');
      await assertLocalMemberEditable(planId, memberId);
      await app.members.update(planId, memberId, { role });
    },
    async removeMember(planId, memberId) {
      await assertLocalMemberEditable(planId, memberId);
      await app.members.remove(planId, memberId);
    },
    async addAnonymousMember(planId, input) {
      const created = await app.members.add(planId, {
        displayName: input.displayName,
        ...(input.role ? { role: input.role } : {}),
      });
      if (input.seq !== undefined) {
        await app.members.update(planId, created.id, { seq: input.seq });
      }
    },
    async updateAnonymousMember(planId, memberId, patch) {
      await assertLocalMemberEditable(planId, memberId);
      await app.members.update(planId, memberId, {
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.seq !== undefined ? { seq: patch.seq } : {}),
      });
    },
    async removeAnonymousMember(planId, memberId) {
      await assertLocalMemberEditable(planId, memberId);
      await app.members.remove(planId, memberId);
    },
  };

  const itinerary: OnlineServices['itinerary'] = {
    async listVersions(planId) {
      return (await app.itinerary.listVersions(planId)).map(toUiVersionSummary);
    },
    async getItineraryBundle(planId): Promise<OnlineItineraryBundle> {
      const bundle = await app.itinerary.getBundle(planId);
      return {
        versions: bundle.versions.map(toUiVersionSummary),
        active: bundle.active ? toUiVersionSummary(bundle.active) : null,
        activeDetail: bundle.activeDetail ? toUiVersionDetail(bundle.activeDetail) : null,
      };
    },
    async getVersionDetail(planId, versionId) {
      return toUiVersionDetail(await app.itinerary.getVersion(planId, versionId));
    },
    async getActiveItinerary(planId) {
      const active = await app.itinerary.getActive(planId);
      return active ? toUiVersionDetail(active) : null;
    },
    async saveItineraryVersion(input) {
      const saved = await app.itinerary.saveVersion(input.planId, {
        ...(input.trip !== undefined ? { trip: input.trip } : {}),
        ...(input.ops !== undefined ? { ops: input.ops } : {}),
        ...(input.baseVersionId !== undefined ? { baseVersionId: input.baseVersionId } : {}),
        source: input.source,
        ...(input.importLevel ? { importLevel: input.importLevel } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.expectedActiveVersionId !== undefined
          ? { expectedActiveVersionId: input.expectedActiveVersionId }
          : {}),
      });
      return toUiVersionDetail(saved);
    },
    async listArchives(planId) {
      return (await app.itinerary.listArchives(planId)).map(toUiVersionSummary);
    },
    async createArchive(planId, input) {
      return toUiVersionDetail(await app.itinerary.createArchive(planId, input));
    },
    async promoteArchive(planId, archiveId, name) {
      return toUiVersionDetail(await app.itinerary.promoteAutoArchive(planId, archiveId, name));
    },
    async restoreArchive(planId, archiveId) {
      const restored = await app.itinerary.restoreArchive(planId, archiveId);
      return {
        version: toUiVersionDetail(restored.version),
        auto_archive_id: restored.autoArchiveId,
      };
    },
    async deleteArchive(planId, archiveId) {
      await app.itinerary.deleteArchive(planId, archiveId);
    },
    async restoreItineraryVersion(planId, from) {
      return toUiVersionDetail(await app.itinerary.restoreVersion(planId, from.id));
    },
    async saveItineraryPhases(planId) {
      const active = await app.itinerary.getActive(planId);
      if (!active) throw new Error('当前计划还没有可编辑的行程');
      const saved = await app.itinerary.saveVersion(planId, {
        trip: active.trip,
        source: 'manual',
        note: '更新行程阶段',
      });
      return { versionId: saved.id, activeVersionId: saved.id };
    },
    async activateItineraryVersion(planId, versionId) {
      const restored = await app.itinerary.restoreVersion(planId, versionId);
      return { versionId: restored.id, activeVersionId: restored.id };
    },
    async deleteItineraryVersion(planId, versionId) {
      await app.itinerary.deleteVersion(planId, versionId);
      const active = await app.itinerary.getActive(planId);
      return { versionId, activeVersionId: active?.id ?? null };
    },
  };

  async function filterExpenses(
    planId: string,
    query?: import('@tripatlas/core/contracts').ExpenseQuery,
  ): Promise<import('@tripatlas/core/types').Expense[]> {
    const records = await app.expenses.list(planId);
    let list = records.map(stripExpense);
    if (query?.from) list = list.filter((expense) => expense.occurred_on >= query.from!);
    if (query?.to) list = list.filter((expense) => expense.occurred_on <= query.to!);
    if (query?.phase) list = list.filter((expense) => expense.phase_id === query.phase);
    if (query?.category) list = list.filter((expense) => expense.category === query.category);
    if (query?.method) list = list.filter((expense) => expense.payment_method === query.method);
    if (query?.member) {
      list = list.filter(
        (expense) =>
          expense.payer_id === query.member || expense.participants.includes(query.member!),
      );
    }
    if (query?.page !== undefined || query?.pageSize !== undefined) {
      const page = Math.max(1, query.page ?? 1);
      const pageSize = Math.max(1, query.pageSize ?? 20);
      list = list.slice((page - 1) * pageSize, page * pageSize);
    }
    return Promise.all(list.map((expense) => withReceipts(planId, expense)));
  }

  const expenses: OnlineServices['expenses'] = {
    async listExpenses(planId, query) {
      return filterExpenses(planId, query);
    },
    async listExpensesAll(planId, query) {
      return filterExpenses(planId, query);
    },
    async getSettlementBalances(planId) {
      const view = await app.expenses.settlement(planId);
      requireConfirmedSettlement(view.complete, view.settlement.balanced);
      return view.members
        .filter((member) => member.status === 'active')
        .map((member) => ({
          member_id: member.id,
          due: view.settlement.due[member.id] ?? 0,
          paid: view.settlement.paid[member.id] ?? 0,
          net: view.settlement.net[member.id] ?? 0,
        }));
    },
    async getSettlementSnapshot(planId) {
      return app.expenses.settlementSnapshot(planId);
    },
    async createExpense(planId, expense, mutationId?: string) {
      const created = await app.expenses.create(planId, toExpenseInput(expense), mutationId);
      return mapExpense(planId, created);
    },
    async updateExpense(planId, expenseId, patch) {
      const updated = await app.expenses.update(planId, expenseId, toExpensePatch(patch));
      return mapExpense(planId, updated);
    },
    async deleteExpense(planId, expenseId) {
      await app.expenses.delete(planId, expenseId);
    },
    async restoreExpense(planId, expenseId) {
      return mapExpense(planId, await app.expenses.restore(planId, expenseId));
    },
    async uploadReceipt(planId, expenseId, files) {
      const created: import('@tripatlas/core/contracts').Receipt[] = [];
      for (const file of files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const meta = await app.attachments.add({
          planId,
          expenseId,
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          bytes,
        });
        created.push(attachmentToReceipt(meta));
      }
      return created;
    },
    async downloadReceipt(receiptId) {
      const content = await app.attachments.read(receiptId);
      const copy = new Uint8Array(content.bytes.byteLength);
      copy.set(content.bytes);
      return new Blob([copy.buffer], { type: content.attachment.mimeType });
    },
    async deleteReceipt(_planId, _expenseId, attachmentId) {
      await app.attachments.remove(attachmentId);
    },
  };

  const drafts: OnlineServices['drafts'] = {
    async listDrafts(planId, status = 'all') {
      const records = await app.drafts.list(planId, status === 'all' ? 'all' : (status as CoreDraftStatus));
      const now = new Date().toISOString();
      return records.map((record) => toDraftSummary(record, now));
    },
    async getDraft(draftId) {
      return toDraftView(await requireDraft(draftId));
    },
    async createDraft(planId, body) {
      const now = new Date().toISOString();
      const plan = await app.plans.get(planId);
      if (!plan) throw new Error('计划不存在或已被删除');
      const active = await app.itinerary.getActive(planId).catch(() => null);
      let baseVersionId: string | null;
      let baseVersionNo: number;
      let base: Awaited<ReturnType<typeof app.itinerary.getVersion>> | null = null;
      if (body.base_version_id !== undefined && body.base_version_id !== null) {
        base = await app.itinerary.getVersion(planId, body.base_version_id).catch(() => null);
        if (!base) throw new Error('草稿基准版本不存在');
        baseVersionId = base.id;
        baseVersionNo = base.versionNo ?? 0;
      } else {
        baseVersionId = active?.id ?? null;
        baseVersionNo = active?.versionNo ?? 0;
      }
      let prepared: ReturnType<typeof prepareStoredTrip>;
      try {
        prepared = prepareStoredTrip(body.trip, plan);
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : '草稿内容不是有效的行程数据');
      }
      const aiReply =
        typeof body.ai_reply === 'string' && body.ai_reply.trim() ? body.ai_reply.trim().slice(0, 2000) : null;
      const record: DraftRecord = {
        id: newId('draft'),
        planId,
        baseVersionId,
        baseVersionNo,
        trip: prepared.trip,
        payload: prepared.view,
        issues: mergeTripIssues(body.issues, prepared.diagnostics.issues),
        ...(aiReply ? { aiReply } : {}),
        sourceChannel: body.source_channel,
        status: 'pending',
        createdAt: now,
      };
      await store.drafts.insert(record);
      const summary = toDraftSummary(record, now);
      const conflict = buildDraftConflict(
        baseVersionId,
        active?.id ?? null,
        baseVersionNo,
        active?.versionNo ?? 0,
      );
      return { ...summary, conflict };
    },
    async adoptDraft(draftId) {
      const version = await app.drafts.adopt(draftId);
      const draft = await toDraftView(await requireDraft(draftId));
      return { draft, version: toUiVersionDetail(version) };
    },
    async updateDraft(draftId, trip) {
      return toDraftView(await app.drafts.update(draftId, trip));
    },
    async previewDraftApply(draftId, input) {
      const preview = await app.drafts.previewApply(draftId, input);
      return {
        draft_id: preview.draftId,
        base_version_id: preview.baseVersionId,
        current_version_id: preview.currentVersionId,
        merged_trip: preview.mergedTrip,
        identical_to_current: preview.identicalToCurrent,
        conflicts: preview.conflicts,
        unresolved_paths: preview.unresolvedPaths,
        no_base: preview.noBase,
      };
    },
    async applyDraft(draftId, input) {
      const result = await app.drafts.apply(draftId, input);
      return {
        draft: await toDraftView(result.draft),
        version: toUiVersionDetail(result.version),
        auto_archive_id: result.autoArchiveId,
        conflicts: result.conflicts,
        identical_to_current: result.identicalToCurrent,
      };
    },
    async rejectDraft(draftId, reply) {
      const rejected = await app.drafts.reject(draftId);
      const view = await toDraftView(rejected);
      return { ...view, reply: reply ?? null };
    },
    async discardDraft(draftId) {
      const discarded = await app.drafts.discard(draftId);
      return toDraftView(discarded);
    },
    async geocodeDraft(draftId, input) {
      const draft = await requireDraft(draftId);
      const createdMs = Date.parse(draft.createdAt);
      const expiresAt = Number.isFinite(createdMs)
        ? new Date(createdMs + DRAFT_TTL_MS).toISOString()
        : draft.createdAt;
      if (isDraftExpired(draft.status, expiresAt, new Date().toISOString())) throw new Error('草稿已过期');
      if (draft.status !== 'pending') throw new Error('只有待确认的草稿可以补全坐标或重新解析');
      const plan = await app.plans.get(draft.planId);
      if (!plan) throw new Error('计划不存在或已被删除');
      const trip = {
        ...draft.trip,
        places: Object.fromEntries(
          Object.entries(draft.trip.places).map(([key, place]) => [key, { ...place }]),
        ),
      };
      if (input.action === 'set_coords') {
        const place = trip.places[input.place_key];
        if (!place) throw new Error(`草稿里没有地点「${input.place_key}」`);
        place.coords = { lat: input.lat, lng: input.lng, crs: 'gcj02', precision: 'exact', source: 'manual' };
      } else if (input.action === 'clear_coords') {
        const place = trip.places[input.place_key];
        if (!place) throw new Error(`草稿里没有地点「${input.place_key}」`);
        delete place.coords;
      } else if (input.action === 'resolve_place') {
        // 本地模式没有服务端地理编码器：目标地点若是手动 / 导入坐标则保留，其余清除且不联网。
        const place = trip.places[input.place_key];
        if (!place) throw new Error(`草稿里没有地点「${input.place_key}」`);
        const source = place.coords?.source;
        if (source !== 'manual' && source !== 'import') {
          delete place.coords;
        }
      } else if (input.action === 'resolve_approximate') {
        // 本地模式没有服务端地理编码器：保留原坐标，不联网覆盖。
      } else {
        // 本地模式没有服务端地理编码器：重新解析只清掉可再生的解析结果，保留手动 / 导入坐标。
        for (const place of Object.values(trip.places)) {
          if (place.coords && (place.coords.source === 'provider' || place.coords.source === 'offline_admin')) {
            delete place.coords;
          }
        }
      }
      const beforePlaces = new Map(
        Object.entries(draft.trip.places)
          .filter(([key]) => !key.startsWith('__'))
          .map(([key, place]) => [key, { name: place.name, source: place.coords?.source }]),
      );
      const prepared = prepareStoredTrip(trip, plan);
      const outcomes: Array<import('@tripatlas/core/contracts').DraftGeometryOutcome> = [];
      const placesReport: import('@tripatlas/core/contracts').DraftGeometryPlaceResult[] = [];
      for (const [key, before] of beforePlaces) {
        let outcome: import('@tripatlas/core/contracts').DraftGeometryOutcome;
        let attempted = false;
        if (input.action === 'set_coords' && input.place_key === key) {
          outcome = 'manual';
        } else if (input.action === 'clear_coords' && input.place_key === key) {
          outcome = 'cleared';
        } else if (input.action === 'resolve_place' && input.place_key === key) {
          if (before.source === 'manual' || before.source === 'import') {
            outcome = 'kept';
          } else {
            attempted = true;
            outcome = 'failed';
          }
        } else if (input.action === 'resolve') {
          const hadCoords = Boolean(draft.trip.places[key]?.coords);
          if (hadCoords) {
            outcome = 'kept';
          } else {
            attempted = true;
            outcome = 'failed';
          }
        } else if (input.action === 'resolve_approximate') {
          const coords = draft.trip.places[key]?.coords;
          const eligible =
            coords?.precision === 'approximate' && coords.source !== 'manual' && coords.source !== 'import';
          attempted = eligible;
          outcome = eligible ? 'failed' : 'kept';
        } else {
          outcome = 'kept';
        }
        const coords = prepared.trip.places[key]?.coords;
        outcomes.push(outcome);
        placesReport.push({
          place_key: key,
          place_name: before.name ?? key,
          outcome,
          attempted,
          ...(coords
            ? {
                lat: coords.lat,
                lng: coords.lng,
                precision: (coords.precision ?? 'exact') as 'exact' | 'approximate',
                ...(coords.source ? { source: coords.source } : {}),
              }
            : {}),
        });
      }
      const summary: Record<import('@tripatlas/core/contracts').DraftGeometryOutcome, number> = {
        resolved: 0,
        approximate: 0,
        unresolved: 0,
        ambiguous: 0,
        failed: 0,
        kept: 0,
        manual: 0,
        cleared: 0,
      };
      for (const outcome of outcomes) summary[outcome] += 1;
      const existingIssues = (Array.isArray(draft.issues) ? (draft.issues as DraftIssue[]) : []).filter(
        isDraftReviewIssue,
      );
      const updated: DraftRecord = {
        ...draft,
        trip: prepared.trip,
        payload: prepared.view,
        issues: mergeTripIssues(existingIssues, prepared.diagnostics.issues),
      };
      await store.drafts.update(updated);
      return {
        ...(await toDraftView(updated)),
        geometry_report: {
          action: input.action,
          ...(input.action === 'resolve' || input.action === 'resolve_approximate'
            ? {}
            : { place_key: input.place_key }),
          places: placesReport,
          summary,
        },
      };
    },
  };

  const ai: OnlineServices['ai'] = {
    async getMyAiConfigs() {
      return (await app.ai.listConfigs()).map(toAiConfigProfileView);
    },
    async createMyAiConfig(input) {
      return toAiConfigProfileView(await app.ai.createConfig(toAiConfigInput(input)));
    },
    async updateMyAiConfig(id, input) {
      return toAiConfigProfileView(await app.ai.updateConfig(id, toAiConfigInput(input)));
    },
    async deleteMyAiConfig(id) {
      await app.ai.deleteConfig(id);
    },
    async enableMyAiConfig(id) {
      return toAiConfigProfileView(await app.ai.enableConfig(id));
    },
    async disableMyAiConfig(id) {
      return toAiConfigProfileView(await app.ai.disableConfig(id));
    },
    async testMyAiConfig(input: AiConfigTestInput): Promise<AiConnectionTestView> {
      const result = await app.ai.testConnection({
        ...toAiConfigInput(input),
        ...(input.config_id ? { configId: input.config_id } : {}),
      });
      return {
        ok: result.ok,
        code: result.ok ? null : 'AI_CONNECTION_FAILED',
        message: result.detail,
        latency_ms: result.latencyMs,
        tested_at: new Date().toISOString(),
      };
    },
    async listMyAiModels() {
      return [];
    },
    async getChannels() {
      return {
        mcp: { enabled: false, endpoint: '', token_ready: false },
      };
    },
    async getGenerationOptions() {
      const config = await app.ai.getConfig();
      return {
        personal_configured: config.configured,
        personal_model: config.configured ? config.model : null,
        platform_available: false,
        platform_remaining: null,
        default_source: config.configured ? 'personal' : null,
        can_generate: config.configured,
        max_days: AI_GENERATION_LIMITS.maxDays,
        max_extra_requirements: AI_GENERATION_LIMITS.maxExtraRequirements,
        geocoding_enabled: false,
      };
    },
    async getActiveGeneration(planId) {
      for (const job of aiJobs.values()) {
        if (job.plan_id === planId && (job.status === 'queued' || job.status === 'running')) return job;
      }
      return null;
    },
    async startGeneration(planId, input): Promise<AiGenerationJob> {
      if (input.source !== 'personal') {
        throw new Error('本地模式仅支持个人 AI 配置生成');
      }
      const result = await app.ai.generate(planId, {
        mode: input.mode ?? 'create',
        ...(input.base_version_id !== undefined ? { baseVersionId: input.base_version_id } : {}),
        ...(input.days !== undefined ? { days: input.days } : {}),
        ...(input.extra_requirements ? { extraRequirements: input.extra_requirements } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        clientMutationId: input.client_mutation_id,
      });
      const job: AiGenerationJob = {
        id: result.job.id,
        plan_id: result.job.planId,
        status:
          result.job.status === 'succeeded'
            ? 'succeeded'
            : result.job.status === 'failed'
              ? 'failed'
              : 'running',
        source: input.source,
        model: result.job.model,
        draft_id: result.job.draftId ?? result.draft?.id ?? null,
        error_code: result.job.errorCode,
        error_message: result.job.errorMessage,
        created_at: result.job.createdAt,
        started_at: result.job.createdAt,
        finished_at: result.job.finishedAt,
      };
      aiJobs.set(job.id, job);
      return job;
    },
    async getGeneration(jobId) {
      const cached = aiJobs.get(jobId);
      if (cached) return cached;
      const job = await app.ai.getJob(jobId);
      if (!job) throw new Error('生成任务不存在');
      return {
        id: job.id,
        plan_id: job.planId,
        status: job.status === 'running' ? 'running' : job.status,
        source: 'personal',
        model: job.model,
        draft_id: job.draftId,
        error_code: job.errorCode,
        error_message: job.errorMessage,
        created_at: job.createdAt,
        started_at: job.createdAt,
        finished_at: job.finishedAt,
      };
    },
    async cancelGeneration(jobId) {
      const existing = aiJobs.get(jobId);
      if (existing) {
        const cancelled: AiGenerationJob = { ...existing, status: 'cancelled' };
        aiJobs.set(jobId, cancelled);
        return cancelled;
      }
      return ai.getGeneration(jobId);
    },
  };

  return {
    plans,
    members,
    listMembersWithDirectory,
    itinerary,
    expenses,
    drafts,
    ai,
    templates: {
      list: () => app.templates.list(),
      createFromPlan: (planId, name) => app.templates.createFromPlan(planId, name),
      rename: (templateId, name) => app.templates.rename(templateId, name),
      remove: (templateId) => app.templates.remove(templateId),
    },
    offlineCheck: {
      checkPlan: (planId) => withOpenedSpace(async () => {
        const active = await app.itinerary.getActive(planId);
        const version = active?.data.days.length
          ? active.versionNo > 0 ? `版本 ${active.versionNo}` : '当前行程快照'
          : null;
        const attachments = await app.attachments.checkLocalFiles(planId);
        return withOpenedSpace(async () => ({ version, attachments }));
      }),
    },
    attachments: {
      listByPlan: (planId) => app.attachments.listByPlan(planId),
      listByExpense: (planId, expenseId) => app.attachments.listByExpense(planId, expenseId),
      add: (input) => app.attachments.add(input),
      remove: (attachmentId) => app.attachments.remove(attachmentId),
    },
    workspace: {
      info: () => app.workspace.info(),
      rename: (name) => app.workspace.rename(name),
      deleteAllData: () => withOpenedSpace(() => app.workspace.deleteAllData()),
    },
    data: {
      exportBackup: () => withOpenedSpace(() => app.data.exportBackup()),
      restoreBackup: (json) => withOpenedSpace(() => app.data.restoreBackup(json)),
      clearAllData: () => withOpenedSpace(() => app.data.clearAllData()),
    },
    ...(sync ? { sync } : {}),
    admin: {
      planDetail: () => fallbackUnavailable('访问平台管理'),
      grantPlanBreakGlass: () => fallbackUnavailable('访问平台管理'),
      planContent: () => fallbackUnavailable('访问平台管理'),
      revokePlanBreakGlass: () => fallbackUnavailable('访问平台管理'),
      listPlans: () => fallbackUnavailable('访问平台管理'),
      listUsers: () => fallbackUnavailable('访问平台管理'),
      listAuditLogs: () => fallbackUnavailable('访问平台管理'),
      banUser: () => fallbackUnavailable('访问平台管理'),
      unbanUser: () => fallbackUnavailable('访问平台管理'),
      resetPassword: () => fallbackUnavailable('访问平台管理'),
      grantSuperadmin: () => fallbackUnavailable('访问平台管理'),
      revokeSuperadmin: () => fallbackUnavailable('访问平台管理'),
      getAiConfigs: () => fallbackUnavailable('访问平台管理'),
      createAiConfig: () => fallbackUnavailable('访问平台管理'),
      updateAiConfig: () => fallbackUnavailable('访问平台管理'),
      deleteAiConfig: () => fallbackUnavailable('访问平台管理'),
      enableAiConfig: () => fallbackUnavailable('访问平台管理'),
      disableAiConfig: () => fallbackUnavailable('访问平台管理'),
      getAiSettings: () => fallbackUnavailable('访问平台管理'),
      saveAiSettings: () => fallbackUnavailable('访问平台管理'),
      testAiConfig: () => fallbackUnavailable('访问平台管理'),
      listAiModels: () => fallbackUnavailable('访问平台管理'),
    },
    share: {
      getPublicPlan: () => fallbackUnavailable('访问公开分享'),
      setSharePassword: () => undefined,
      listShareLinks: async () => [],
      createShareLink: () => fallbackUnavailable('创建分享链接'),
      revokeShareLink: () => fallbackUnavailable('撤销分享链接'),
    },
    mcp: {
      getMcpAccess: async () => ({
        enabled: false,
        endpoint: '',
        has_token: false,
        token: null,
        token_hint: null,
        created_at: null,
        last_used_at: null,
      }),
      rotateMcpToken: () => fallbackUnavailable('管理 MCP 令牌'),
      revokeMcpToken: () => fallbackUnavailable('管理 MCP 令牌'),
      adminGetConfig: () => fallbackUnavailable('管理 MCP 配置'),
      adminSaveConfig: () => fallbackUnavailable('管理 MCP 配置'),
    },
    storage: {
      local: {
        getItem: (key) => localStore.get(key) ?? null,
        setItem: (key, value) => {
          localStore.set(key, value);
        },
        removeItem: (key) => {
          localStore.delete(key);
        },
      },
      session: {
        getItem: (key) => sessionStore.get(key) ?? null,
        setItem: (key, value) => {
          sessionStore.set(key, value);
        },
        removeItem: (key) => {
          sessionStore.delete(key);
        },
      },
    },
  };
}
