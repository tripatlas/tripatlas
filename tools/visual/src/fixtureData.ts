/**
 * 视觉回归固定的静态数据：与网络、系统时钟、本机存储无关。
 */
import type {
  DraftView,
  Expense,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  Member,
  OnlineItineraryBundle,
  OnlinePlanDetail,
  OnlinePlanSummary,
  OnlineSyncConflict,
  Plan,
  Session,
  TripData,
} from '@tripatlas/core/contracts';
import { diffTrips } from '@tripatlas/core/edit';
import type { OnlinePublicPlanDTO, OnlineServices } from '@tripatlas/ui/online';

import rawReference from '../../../apps/web/test/support/data/fixtures/reference-sample.json';

export const FIXTURE_SESSION: Session = {
  token: 'visual-fixture-token',
  user: {
    id: 'u1',
    email: 'lin@example.com',
    display_name: '小林',
    platform_role: 'user',
    status: 'active',
    created_at: '2031-04-01T00:00:00.000Z',
  },
};

export const FIXTURE_PLAN: OnlinePlanSummary = {
  id: 'p1',
  title: '云岭九日行程',
  origin: '青川',
  destinations: ['云岭', '白露', '霜溪'],
  date_from: '2031-05-01',
  date_to: '2031-05-09',
  travelers: 3,
  budget_min: 3600,
  budget_max: 5200,
  my_role: 'owner',
  latest_version_no: 1,
  expense_total_cents: 43200,
  budget_estimate_yuan: 4380,
};

export function createFixtureServices(): OnlineServices {
  const tripData = structuredClone(rawReference) as unknown as TripData;

  const planDetail: OnlinePlanDetail = {
    id: 'p1',
    title: '云岭九日行程',
    origin: '青川',
    destinations: ['云岭', '白露', '霜溪'],
    date_from: '2031-05-01',
    date_to: '2031-05-09',
    travelers: 3,
    budget_min: 3600,
    budget_max: 5200,
    preferences: ['自然风光', '美食'],
    accommodation_standard: '舒适型',
    member_roles: ['owner', 'admin', 'participant'],
    notes: '',
    sync_bound: true,
    revision: 3,
  };

  const planRecord = {
    ...planDetail,
    id: 'p1',
    owner_user_id: 'u1',
    created_at: '2031-04-01T00:00:00.000Z',
    updated_at: '2031-04-20T08:00:00.000Z',
    deleted_at: null,
  } as unknown as Plan;

  const versionDetail = {
    id: 'v1',
    plan_id: 'p1',
    version_no: 1,
    source: 'import',
    note: '初始导入',
    created_at: '2031-04-20T08:00:00.000Z',
    is_active: true,
    data: tripData,
    phases: [],
  } as unknown as ItineraryVersionDetail;

  const versionSummary: ItineraryVersionSummary = {
    id: 'v1',
    version_no: 1,
    source: 'import',
    note: '初始导入',
    created_at: '2031-04-20T08:00:00.000Z',
    is_active: true,
  };

  const bundle: OnlineItineraryBundle = {
    versions: [versionSummary],
    active: versionSummary,
    activeDetail: versionDetail,
  };

  const afterData = structuredClone(tripData);
  afterData.title = `${afterData.title}（调整版）`;
  const firstDay = afterData.days[0];
  if (firstDay) firstDay.note = `${firstDay.note ?? ''}傍晚改去望云台看日落。`;
  const draft: DraftView = {
    id: 'draft-visual-1',
    plan_id: 'p1',
    title: afterData.title,
    base_version_id: 'v1',
    base_version_no: 1,
    status: 'pending',
    source_channel: 'manual',
    created_at: '2031-04-21T08:00:00.000Z',
    expires_at: '2031-05-01T08:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    payload: afterData,
    trip: afterData as unknown as DraftView['trip'],
    issues: [],
    reply: null,
    ai_reply: '调整了行程标题与第一天备注。',
    created_by: 'u1',
    conflict: null,
    diff: diffTrips(tripData, afterData),
    conflict_diff: null,
  };

  const shareDto: OnlinePublicPlanDTO = {
    plan_public: {
      title: tripData.title,
      subtitle: '',
      meta: {
        headcount: planDetail.travelers,
        origin: planDetail.origin,
        destinations: planDetail.destinations,
        start_date: planDetail.date_from,
        end_date: planDetail.date_to,
        days: tripData.meta.days,
        nights: tripData.meta.nights,
      },
      members: [{ display_name: '小林' }, { display_name: '阿青' }, { display_name: '小周' }],
    },
    itinerary: {
      contract_version: tripData.contract_version,
      renderer_version: tripData.renderer_version,
      title: tripData.title,
      meta: tripData.meta,
      overview: tripData.overview,
      stays: tripData.stays,
      reminders: tripData.reminders,
      days: tripData.days,
      places: tripData.places,
      place_infos: tripData.place_infos,
      ratings: tripData.ratings,
      meals: tripData.meals,
      segments: tripData.segments,
      transit_details: tripData.transit_details,
      phases: [],
    },
    public_meta: {
      share_id: 'sl_visual_1',
      generated_at: '2031-04-22T00:00:00.000Z',
      includes_budget: false,
      show_members: true,
      include_notes: true,
      show_map: true,
      renderer_version: tripData.renderer_version,
      contract_version: tripData.contract_version,
      read_only: true,
    },
  };

  const members = [
    {
      id: 'm1',
      user_id: 'u1',
      plan_id: 'p1',
      display_name: '小林',
      role: 'owner',
      contact: '',
      joined_at: '2031-04-01T00:00:00.000Z',
      status: 'active',
    },
    {
      id: 'm2',
      user_id: 'u2',
      plan_id: 'p1',
      display_name: '阿青',
      role: 'admin',
      contact: '',
      joined_at: '2031-04-02T00:00:00.000Z',
      status: 'active',
    },
    {
      id: 'm3',
      user_id: 'u3',
      plan_id: 'p1',
      display_name: '小周',
      role: 'participant',
      contact: '',
      joined_at: '2031-04-03T00:00:00.000Z',
      status: 'active',
    },
  ] as unknown as Member[];

  const expenses = [
    {
      id: 'e1',
      occurred_on: '2031-05-01',
      created_at: '2031-05-01T05:30:00.000Z',
      phase_auto: true,
      category: '餐饮',
      payment_method: '微信',
      payer_id: 'm1',
      amount: 26800,
      amount_cny: 268,
      currency: 'CNY',
      unit_basis: 'total',
      unit_price: 268,
      quantity: 1,
      split_mode: 'equal',
      participants: ['m1', 'm2', 'm3'],
      shares: { m1: 8934, m2: 8933, m3: 8933 },
      note: '青川老街午餐',
    },
    {
      id: 'e2',
      occurred_on: '2031-05-02',
      created_at: '2031-05-02T02:15:00.000Z',
      phase_auto: true,
      category: '交通',
      payment_method: '支付宝',
      payer_id: 'm2',
      amount: 16400,
      amount_cny: 164,
      currency: 'CNY',
      unit_basis: 'total',
      unit_price: 164,
      quantity: 1,
      split_mode: 'equal',
      participants: ['m1', 'm2', 'm3'],
      shares: { m1: 5467, m2: 5467, m3: 5466 },
      note: '云岭景区接驳',
    },
  ] as unknown as Expense[];

  const conflicts: OnlineSyncConflict[] = [
    {
      conflictId: 'conf-visual-1',
      planId: 'p1',
      register: 'plan/title',
      candidates: [
        {
          opId: 'op_a',
          origin: { replicaId: 'rep-a', replicaSeq: 2 },
          value: '旧标题',
        },
        {
          opId: 'op_b',
          origin: { replicaId: 'rep-b', replicaSeq: 3 },
          value: '新标题',
        },
      ],
    },
  ];

  const unsupported = async (): Promise<never> => {
    throw new Error('视觉回归夹具未实现该操作');
  };

  const services = {
    plans: {
      listPlans: async () => [FIXTURE_PLAN],
      createPlan: unsupported,
      getPlan: async () => planDetail,
      getPlanRecord: async () => planRecord,
      updatePlan: unsupported,
      deletePlan: unsupported,
      restorePlan: unsupported,
      transferOwnership: unsupported,
      listSyncConflicts: async () => conflicts,
      resolveSyncConflict: unsupported,
    },
    members: {
      listMembers: async () => members,
      inviteMember: unsupported,
      acceptInvitation: unsupported,
      updateMemberRole: unsupported,
      removeMember: unsupported,
      addAnonymousMember: unsupported,
      updateAnonymousMember: unsupported,
      removeAnonymousMember: unsupported,
    },
    itinerary: {
      listVersions: async () => [versionSummary],
      getItineraryBundle: async () => bundle,
      getVersionDetail: async () => versionDetail,
      getActiveItinerary: async () => versionDetail,
      saveItineraryVersion: unsupported,
      restoreItineraryVersion: unsupported,
      saveItineraryPhases: unsupported,
      activateItineraryVersion: unsupported,
      deleteItineraryVersion: unsupported,
    },
    expenses: {
      listExpenses: async () => ({ items: expenses, total: expenses.length }),
      listExpensesAll: async () => expenses,
      getSettlementBalances: async () => [
        { member_id: 'm1', due: 14400, paid: 26800, net: 12400 },
        { member_id: 'm2', due: 14400, paid: 16400, net: 2000 },
        { member_id: 'm3', due: 14400, paid: 0, net: -14400 },
      ],
      createExpense: unsupported,
      updateExpense: unsupported,
      deleteExpense: unsupported,
      restoreExpense: unsupported,
      uploadReceipt: unsupported,
      deleteReceipt: unsupported,
      downloadReceipt: unsupported,
    },
    drafts: {
      listDrafts: async () => [],
      getDraft: async (draftId: string) => {
        if (draftId === draft.id) return draft;
        throw new Error('视觉回归夹具未找到该草稿');
      },
      createDraft: unsupported,
      adoptDraft: unsupported,
      rejectDraft: unsupported,
      discardDraft: unsupported,
      geocodeDraft: unsupported,
    },
    ai: {
      getMyAiConfig: async () => null,
      saveMyAiConfig: unsupported,
      removeMyAiConfig: unsupported,
      testMyAiConfig: unsupported,
      listMyAiModels: async () => [],
      getChannels: async () => ({
        mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
      }),
      getGenerationOptions: async () => ({
        personal_configured: true,
        personal_model: 'fixture-model',
        platform_available: false,
        platform_remaining: null,
        default_source: 'personal',
        can_generate: true,
        max_days: 30,
        max_extra_requirements: 2000,
        geocoding_enabled: false,
      }),
      getActiveGeneration: async () => null,
      startGeneration: unsupported,
      getGeneration: unsupported,
      cancelGeneration: unsupported,
    },
    admin: {
      planDetail: unsupported,
      listPlans: unsupported,
      listUsers: unsupported,
      listAuditLogs: unsupported,
      banUser: unsupported,
      unbanUser: unsupported,
      resetPassword: unsupported,
      grantSuperadmin: unsupported,
      revokeSuperadmin: unsupported,
      getAiConfig: unsupported,
      saveAiConfig: unsupported,
      removeAiConfig: unsupported,
      testAiConfig: unsupported,
      listAiModels: unsupported,
    },
    share: {
      getPublicPlan: async (token: string) => (token === 'visual-share' ? shareDto : null),
      setSharePassword: unsupported,
      listShareLinks: async () => [],
      createShareLink: unsupported,
      revokeShareLink: unsupported,
    },
    mcp: {
      getMcpAccess: async () => ({ enabled: false, reason: '视觉回归夹具未启用 MCP' }),
      rotateMcpToken: unsupported,
      revokeMcpToken: unsupported,
      adminGetConfig: unsupported,
      adminSaveConfig: unsupported,
    },
    storage: {
      local: {
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
      },
      session: {
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
      },
    },
  };
  return services as unknown as OnlineServices;
}
