import type {
  AttachmentMeta,
  ExpenseRecord,
  ItineraryVersionDetail,
  MemberView,
  Plan,
  WorkspaceStore,
} from '../../src/index.js';

/** 仅用于 core 用例服务测试的内存 WorkspaceStore（不依赖 SQLite 驱动）。 */
export function createMemoryWorkspaceStore(): WorkspaceStore {
  const plans = new Map<string, Plan>();
  const members = new Map<string, MemberView>();
  const itineraries = new Map<string, ItineraryVersionDetail>();
  const expenses = new Map<string, ExpenseRecord>();
  const attachments = new Map<string, AttachmentMeta>();
  const listExpensesByPlan = (planId: string, includeDeleted = false) => [...expenses.values()].filter(
    (expense) => expense.planId === planId && (includeDeleted || !expense.deletedAt),
  );

  const store: WorkspaceStore = {
    meta: {
      async get() {
        return null;
      },
      async set() {},
    },
    plans: {
      async list(includeDeleted = false) {
        return [...plans.values()].filter((plan) => includeDeleted || !plan.deleted_at);
      },
      async findById(id) {
        return plans.get(id);
      },
      async insert(plan) {
        plans.set(plan.id, plan);
      },
      async update(plan) {
        plans.set(plan.id, plan);
      },
    },
    members: {
      async listByPlan(planId) {
        return [...members.values()].filter((member) => member.planId === planId);
      },
      async findById(planId, memberId) {
        const member = members.get(memberId);
        return member && member.planId === planId ? member : undefined;
      },
      async insert(member) {
        members.set(member.id, member);
      },
      async update(member) {
        members.set(member.id, member);
      },
    },
    itinerary: {
      async listByPlan(planId) {
        return [...itineraries.values()].filter(
          (version) =>
            version.planId === planId &&
            !version.deletedAt &&
            !version.archiveKind &&
            (version.kind ?? 'version') === 'version',
        );
      },
      async listSnapshots(planId) {
        return [...itineraries.values()]
          .filter(
            (version) =>
              version.planId === planId &&
              !version.deletedAt &&
              !version.archiveKind &&
              version.kind === 'snapshot',
          )
          .sort(
            (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
          );
      },
      async listArchives(planId) {
        return [...itineraries.values()]
          .filter((version) => version.planId === planId && !version.deletedAt && Boolean(version.archiveKind))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      },
      async findById(planId, versionId) {
        const version = itineraries.get(versionId);
        return version && version.planId === planId && !version.deletedAt ? version : undefined;
      },
      async findActive(planId) {
        return [...itineraries.values()].find(
          (version) => version.planId === planId && !version.deletedAt && version.isActive,
        );
      },
      async maxVersionNo(planId) {
        return [...itineraries.values()]
          .filter(
            (version) => version.planId === planId && (version.kind ?? 'version') === 'version',
          )
          .reduce((max, version) => Math.max(max, version.versionNo), 0);
      },
      async insert(version) {
        itineraries.set(version.id, version);
      },
      async update(version) {
        itineraries.set(version.id, version);
      },
      async setActiveVersion(planId, versionId) {
        for (const [id, version] of itineraries) {
          if (version.planId !== planId) continue;
          itineraries.set(id, { ...version, isActive: id === versionId });
        }
      },
      async deleteById(planId, versionId) {
        const version = itineraries.get(versionId);
        if (!version || version.planId !== planId) return;
        itineraries.set(versionId, { ...version, deletedAt: '2026-05-02T00:00:00.000Z' });
      },
    },
    expenses: {
      async listByPlan(planId, includeDeleted = false) {
        return listExpensesByPlan(planId, includeDeleted);
      },
      async listSettlementByPlan(planId) {
        return { records: listExpensesByPlan(planId), complete: true };
      },
      async findById(planId, expenseId) {
        const expense = expenses.get(expenseId);
        return expense && expense.planId === planId ? expense : undefined;
      },
      async insert(expense) {
        expenses.set(expense.id, expense);
      },
      async update(expense) {
        expenses.set(expense.id, expense);
      },
    },
    drafts: {
      async listByPlan() {
        return [];
      },
    } as unknown as WorkspaceStore['drafts'],
    templates: {} as WorkspaceStore['templates'],
    ai: {} as WorkspaceStore['ai'],
    attachments: {
      async listAll() {
        return [...attachments.values()].filter((meta) => !meta.deletedAt);
      },
      async listByPlan(planId) {
        return [...attachments.values()].filter(
          (meta) => meta.planId === planId && !meta.deletedAt,
        );
      },
      async listByExpense(planId, expenseId) {
        return [...attachments.values()].filter(
          (meta) => meta.planId === planId && meta.expenseId === expenseId && !meta.deletedAt,
        );
      },
      async findById(id) {
        const meta = attachments.get(id);
        return meta && !meta.deletedAt ? meta : undefined;
      },
      async insert(meta) {
        attachments.set(meta.id, meta);
      },
      async deleteById(id) {
        const meta = attachments.get(id);
        if (!meta || meta.deletedAt) return;
        attachments.set(id, { ...meta, deletedAt: '2026-05-02T00:00:00.000Z' });
      },
    },
    async transaction(work) {
      return work(store);
    },
    async clearAll() {
      plans.clear();
      members.clear();
      itineraries.clear();
      expenses.clear();
      attachments.clear();
    },
  };

  return store;
}
