/**
 * 视觉回归固定的静态数据：与网络、系统时钟、本机存储无关。
 */
import type {
  AiConnectionTestView,
  DraftView,
  Expense,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  Member,
  MemberRole,
  OnlineItineraryBundle,
  OnlinePlanDetail,
  OnlinePlanSummary,
  OnlineSyncConflict,
  Plan,
  Session,
} from '@tripatlas/core/contracts';
import { diffTrips } from '@tripatlas/core/edit';
import { computeExpenseAmountCny, computeExpenseShares } from '@tripatlas/core/expenses';
import { settleExpenses } from '@tripatlas/core/split';
import { compileStoredTrip } from '@tripatlas/core/trip';
import type { TripData } from '@tripatlas/core/types';
import type { Trip, TripPlaceType } from '@tripatlas/core';
import type { OnlinePublicPlanDTO, OnlineServices } from '@tripatlas/ui/online';

import rawReference from '../../../apps/web/test/support/data/fixtures/reference-sample.json';
import { expenseScenario } from '../../fixtures/expenseScenario.mjs';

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

/** 行程只读成员（participant）会话：用于资料页只读呈现。 */
export const FIXTURE_PARTICIPANT_SESSION: Session = {
  ...FIXTURE_SESSION,
  token: 'visual-fixture-token-participant',
  user: {
    ...FIXTURE_SESSION.user,
    id: 'u3',
    email: 'zhou@example.com',
    display_name: '小周',
  },
};

const FIXTURE_PLAN: Omit<OnlinePlanSummary, 'expense_total_cents'> = {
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
  budget_estimate_yuan: 4380,
};

export type VisualFixtureMode = 'default' | 'undated' | 'plans-long' | 'plans-empty' | 'plans-error' | 'plans-loading' | 'plans-opening' | 'profile-participant' | 'profile-saving' | 'profile-saved' | 'draft-review-walk' | 'draft-note' | 'budget-review' | 'settlement-large' | 'settings-ai-test' | 'receipt-long' | 'conflicts-long' | 'conflicts-loading' | 'conflicts-denied' | 'offline-missing';

export function parseVisualFixtureMode(value: string | null): VisualFixtureMode {
  if (value === 'undated') return value;
  if (value === 'profile-saving' || value === 'profile-saved') return value;
  if (value === 'plans-long' || value === 'plans-empty' || value === 'plans-error' || value === 'plans-loading' || value === 'plans-opening') return value;
  if (value === 'profile-participant' || value === 'draft-review-walk' || value === 'draft-note' || value === 'budget-review') return value;
  if (value === 'settings-ai-test' || value === 'receipt-long' || value === 'conflicts-long' || value === 'settlement-large') return value;
  if (value === 'conflicts-loading' || value === 'conflicts-denied' || value === 'offline-missing') return value;
  return 'default';
}

/** 按视觉夹具模式返回当前会话（participant 场景切换为只读成员账号）。 */
export function createFixtureSession(mode: VisualFixtureMode = 'default'): Session {
  return mode === 'profile-participant' || mode === 'conflicts-denied' ? FIXTURE_PARTICIPANT_SESSION : FIXTURE_SESSION;
}

export function createFixtureServices(
  mode: VisualFixtureMode = 'default',
  dayCount?: 1 | 30,
  scale?: { plans: number; billPairs: number },
): OnlineServices {
  let conflictAttempts = 0;
  const listPlans = async (): Promise<OnlinePlanSummary[]> => {
    if (mode === 'plans-empty') return [];
    if (mode === 'plans-error') throw new Error('无法连接服务，请检查网络后重试');
    if (mode === 'plans-loading') return await new Promise<OnlinePlanSummary[]>(() => undefined);
    const expense_total_cents = expenses.reduce((total, expense) => total + (expense.amount_cny ?? expense.amount), 0);
    if (scale || mode === 'plans-long') {
      return Array.from({ length: scale?.plans ?? 2 }, (_, index) => ({
        ...FIXTURE_PLAN,
        id: `p${index + 1}`,
        title: mode === 'plans-long'
          ? `InternationalExpeditionReservationNumberABC123456789012345678901234567890 · ${index + 1}`
          : `计划 ${index + 1}`,
        expense_total_cents,
      }));
    }
    return [{ ...FIXTURE_PLAN, expense_total_cents }];
  };
  const tripData = structuredClone(rawReference) as unknown as TripData;

  // 由参考样例编译视图还原一份可编辑的作者态行程（视觉回归的当前行程与草稿共用）。
  const rawPlaces: Trip['places'] = {};
  for (const place of tripData.places as unknown as Array<{
    key: string;
    name: string;
    type?: string;
    city?: string;
    lat?: number;
    lng?: number;
    crs?: string;
  }>) {
    const allowed: TripPlaceType[] = ['spot', 'food', 'city', 'area', 'station', 'airport', 'hotel'];
    rawPlaces[place.key] = {
      name: place.name,
      type: allowed.includes(place.type as TripPlaceType) ? (place.type as TripPlaceType) : 'spot',
      ...(place.city ? { city: place.city } : {}),
      ...(typeof place.lat === 'number' && typeof place.lng === 'number'
        ? { coords: { lat: place.lat, lng: place.lng, crs: (place.crs === 'wgs84' ? 'wgs84' : 'gcj02') as 'gcj02' | 'wgs84' } }
        : {}),
    };
  }
  type RawDayLike = {
    day_no: number;
    title: string;
    note?: string;
    place_keys?: string[];
    slots?: Record<string, string>;
    timeline?: Array<{ kind?: string; slot?: string; ref?: string }>;
  };
  const rawTrip: Trip = {
    v: 1,
    title: tripData.title,
    places: rawPlaces,
    days: (tripData.days as unknown as RawDayLike[]).map((day, dayIndex, allDays) => {
      const slotByPlace = new Map<string, string>();
      for (const item of day.timeline ?? []) {
        if (item.kind === 'place' && item.slot && item.ref) {
          slotByPlace.set(item.ref.replace(/^place:/, ''), item.slot);
        }
      }
      const placeInfos = tripData.place_infos as unknown as Record<string, { desc?: string }>;
      const isLastDay = dayIndex === allDays.length - 1;
      const areaKey =
        (day.place_keys ?? []).find((key) => {
          const type = rawPlaces[key]?.type;
          return type === 'area' || type === 'city' || type === 'hotel';
        }) ??
        Object.keys(rawPlaces).find((key) => {
          const type = rawPlaces[key]?.type;
          return type === 'hotel' || type === 'area' || type === 'city';
        }) ??
        '';
      const originKey = Object.keys(rawPlaces).find((key) => {
        const place = rawPlaces[key];
        return place?.type === 'city' && (place.city === '青川' || place.name.includes('青川'));
      });
      const steps: Trip['days'][number]['steps'] = (day.place_keys ?? []).map((key, index) => {
        const slot = slotByPlace.get(key) ?? ['morning', 'afternoon', 'evening'][Math.min(index, 2)] ?? 'morning';
        return {
          id: `d${day.day_no}-s${index + 1}`,
          place: key,
          slot: slot as 'morning' | 'afternoon' | 'evening',
          do: placeInfos[key]?.desc?.slice(0, 40) ?? day.title,
        };
      });
      if (isLastDay && originKey) {
        steps.push({
          id: `d${day.day_no}-return`,
          place: originKey,
          slot: 'evening',
          do: '返回青川',
          move: { mode: 'air', how: '返程航班', category: '城际交通', cost: { low: 0, high: 0 } },
        });
      }
      return {
        title: day.title,
        ...(day.note ? { note: day.note } : {}),
        ...(!isLastDay && areaKey !== ''
          ? { night: { area: areaKey, cost: { low: 0, high: 0 } } }
          : {}),
        steps,
      };
    }),
  };

  if (dayCount) {
    const last = rawTrip.days.at(-1)!;
    rawTrip.days = Array.from({ length: dayCount }, (_, index) => {
      const day = structuredClone(index === dayCount - 1 ? last : rawTrip.days[index % (rawTrip.days.length - 1)]!);
      day.title = `第 ${index + 1} 天`;
      day.steps.forEach((step, i) => { step.id = `d${index + 1}-s${i + 1}`; });
      return day;
    });
    rawTrip.title = `云岭${dayCount}日行程`;
  }
  const planDetail: OnlinePlanDetail = {
    id: 'p1',
    title: dayCount ? rawTrip.title : '云岭九日行程',
    origin: '青川',
    destinations: ['云岭', '白露', '霜溪'],
    date_from: '2031-05-01',
    date_to: `2031-05-${String(dayCount ?? 9).padStart(2, '0')}`,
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

  if (mode === 'undated') {
    delete planDetail.date_from;
    delete planDetail.date_to;
  }
  const planRecord = {
    ...planDetail,
    id: 'p1',
    owner_user_id: 'u1',
    created_at: '2031-04-01T00:00:00.000Z',
    updated_at: '2031-04-20T08:00:00.000Z',
    deleted_at: null,
  } as unknown as Plan;

  if (mode === 'draft-review-walk') rawTrip.places.sx_2!.name = rawTrip.places.yl_5!.name;
  if (mode === 'budget-review') rawTrip.extras = [{ day: 2, label: '景区接驳', category: '当地交通', low: 140, high: 160 }];
  const baseTripData = compileStoredTrip(rawTrip, planDetail).view;

  const versionDetail = {
    id: 'v1',
    plan_id: 'p1',
    version_no: 1,
    source: 'import',
    note: '初始导入',
    created_at: '2031-04-20T08:00:00.000Z',
    is_active: true,
    data: baseTripData,
    trip: rawTrip,
    phases: mode === 'budget-review' || mode === 'settlement-large' ? [
      { id: 'arrival', name: '初到云岭', start_day_no: 1, end_day_no: 3, source: 'manual' },
      { id: 'return', name: '山间漫游与返程', start_day_no: 4, end_day_no: 9, source: 'manual' },
    ].map((phase, index) => {
      if (mode !== 'settlement-large') return phase;
      const estimate = index === 0 ? 1_080_000 : 1_800_000;
      return { ...phase, budget_total_low: estimate, budget_total_high: estimate };
    }) : [],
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

  const afterData = structuredClone(baseTripData);
  afterData.title = `${afterData.title}（调整版）`;
  const firstDay = afterData.days[0];
  if (firstDay) firstDay.note = `${firstDay.note ?? ''}傍晚改去望云台看日落。`;
  const rawAfter = structuredClone(rawTrip);
  rawAfter.title = afterData.title;
  if (rawAfter.days[0] && firstDay) rawAfter.days[0].note = firstDay.note;
  if (mode === 'draft-review-walk') {
    rawAfter.title = rawTrip.title;
    rawAfter.days[0] = structuredClone(rawTrip.days[0]!);
    const moved = rawAfter.days[2]!.steps.shift()!;
    rawAfter.days[8]!.steps.unshift(moved);
    rawAfter.days[8]!.title = '山顶日落';
  }
  if (mode === 'draft-note') {
    rawAfter.title = rawTrip.title;
    rawAfter.days[0]!.note = '傍晚去望云台看日落。\n次日返程。';
  }
  const afterTripData = compileStoredTrip(rawAfter, planDetail).view;
  const draft: DraftView = {
    id: 'draft-visual-1',
    plan_id: 'p1',
    title: afterTripData.title,
    base_version_id: 'v1',
    base_version_no: 1,
    status: 'pending',
    source_channel: 'manual',
    created_at: '2031-04-21T08:00:00.000Z',
    expires_at: '2031-05-01T08:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    payload: afterTripData,
    trip: rawAfter,
    issues: [],
    reply: null,
    ai_reply: '调整了行程标题与第一天备注。',
    created_by: 'u1',
    conflict: null,
    diff: diffTrips(baseTripData, afterTripData),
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
      members: expenseScenario.members.map(({ display_name }) => ({ display_name })),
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

  const members: Member[] = expenseScenario.members.map((member, index) => ({
    ...member,
    id: `m${index + 1}`,
    user_id: `u${index + 1}`,
    plan_id: 'p1',
    contact: 'none',
    joined_at: `2031-04-0${index + 1}T00:00:00.000Z`,
    status: 'active',
  }));
  const memberIds = members.map(({ id }) => id);
  const memberIdByRole = new Map<MemberRole, string>(members.map(({ role, id }) => [role, id]));
  const billMetadata = {
    lunch: { id: 'e1', created_at: '2031-05-01T05:30:00.000Z' },
    shuttle: { id: 'e2', created_at: '2031-05-02T02:15:00.000Z' },
  };
  let expenses: Expense[] = expenseScenario.bills.map(({ key, payerRole, input: bill }) => {
    const payer_id = memberIdByRole.get(payerRole);
    if (!payer_id) throw new Error(`视觉账单找不到付款人成员：${payerRole}`);
    const input = mode === 'settlement-large' && key === 'lunch'
      ? { ...bill, amount: 283_967_594, unit_price: 283_967_594 } : bill;
    const amount_cny = computeExpenseAmountCny(input.amount, null);
    return {
      ...input,
      ...billMetadata[key],
      ...(key === 'lunch' && mode === 'receipt-long' ? { receipts: ['r1'] } : {}),
      ...(key === 'shuttle' && mode === 'budget-review' ? { budget_item_id: baseTripData.budget_items[0]!.id } : {}),
      payer_id,
      amount_cny,
      participants: [...memberIds],
      shares: computeExpenseShares({ ...input, amount_cny }, memberIds, memberIds, memberIds),
    };
  });
  if (scale) {
    expenses = Array.from({ length: scale.billPairs }).flatMap((_, index) => (
      index === 0 ? expenses : expenses.map((expense) => ({ ...expense, id: `${expense.id}-${index + 1}` }))
    ));
  }
  const getSettlement = () => {
    const settlement = settleExpenses(expenses);
    const balances = members.map(({ id }) => ({
      member_id: id,
      due: settlement.due[id] ?? 0,
      paid: settlement.paid[id] ?? 0,
      net: settlement.net[id] ?? 0,
    }));
    return { complete: true, balances, transfers: settlement.transfers, balanced: settlement.balanced };
  };

  const conflicts: [OnlineSyncConflict] = [
    {
      conflictId: 'conf-visual-1',
      planId: 'p1',
      register: 'plan/title',
      ...(mode === 'profile-participant' && {
        resolvable: false,
        unresolvableReason: 'capability_denied' as const,
        unresolvableReasonText: '当前角色无权处理此冲突，需对应权限的成员处理',
      }),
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

    const archiveSummary: ItineraryVersionSummary = {
      id: 'archive-visual-1',
      version_no: 1,
      source: 'import',
      note: '初始导入',
      created_at: '2031-04-19T08:00:00.000Z',
      is_active: false,
      archive_kind: 'named',
      archive_name: `${'TripAtlas'.repeat(6)}ABCDEF`,
    };
    const archiveAutoSummary: ItineraryVersionSummary = {
      id: 'archive-visual-auto',
      version_no: 1,
      source: 'ai',
      note: '应用草稿前',
      created_at: '2031-04-21T08:00:00.000Z',
      is_active: false,
      archive_kind: 'auto',
      archive_name: '应用草稿前',
      archive_trigger: 'draft_apply',
    };
    const itinerary: OnlineServices['itinerary'] = {
      listVersions: async () => [versionSummary],
      getItineraryBundle: async () => mode === 'plans-opening' ? new Promise<never>(() => undefined) : bundle,
      getVersionDetail: async (_, id) => id === archiveSummary.id ? { ...versionDetail, ...archiveSummary } : versionDetail,
      getActiveItinerary: async () => versionDetail,
      saveItineraryVersion: unsupported,
      restoreItineraryVersion: unsupported,
      saveItineraryPhases: unsupported,
      activateItineraryVersion: unsupported,
      deleteItineraryVersion: unsupported,
      listArchives: async () => [archiveAutoSummary, archiveSummary],
      createArchive: async () => versionDetail,
      promoteArchive: async () => ({ ...versionDetail, ...archiveSummary }),
      restoreArchive: async (_planId, id) => ({
        version: versionDetail,
        auto_archive_id: id === 'archive-visual-1' ? null : 'archive-visual-auto',
      }),
      deleteArchive: async () => undefined,
    };
    const previewResult = {
      draft_id: draft.id,
      base_version_id: 'v1',
      current_version_id: 'v1',
      merged_trip: rawAfter,
      identical_to_current: false,
      conflicts: [],
      unresolved_paths: [],
      no_base: false,
    };
    const drafts: OnlineServices['drafts'] = {
      listDrafts: async () => [],
      getDraft: async (draftId: string) => {
        if (draftId === draft.id) return draft;
        throw new Error('视觉回归夹具未找到该草稿');
      },
      createDraft: unsupported,
      adoptDraft: unsupported,
      updateDraft: async (_draftId: string, trip: typeof draft.trip) => ({ ...draft, trip }),
      previewDraftApply: async () => previewResult,
      applyDraft: async () => ({
        draft: { ...draft, status: 'adopted' as const },
        version: versionDetail,
        auto_archive_id: 'archive-visual-auto',
        conflicts: [],
        identical_to_current: false,
      }),
      rejectDraft: unsupported,
      discardDraft: async () => ({ ...draft, status: 'discarded' as const }),
      geocodeDraft: unsupported,
    };
  const services = {
    offlineCheck: mode === 'offline-missing' ? {
      checkPlan: async () => ({
        version: '第 3 版',
        attachments: [
          { name: '车票.pdf', readable: true },
          { name: '云岭至白露接驳车预约确认单-20310502-091500.pdf', readable: false },
        ],
      }),
    } : undefined,
    plans: {
      listPlans,
      listDeletedPlans: async () => [],
      createPlan: unsupported,
      createFromRoute: unsupported,
      getPlan: async () => planDetail,
      getPlanRecord: async () => planRecord,
      updatePlan: mode === 'profile-saving' ? () => new Promise<never>(() => undefined)
        : mode === 'profile-saved' ? async () => undefined : unsupported,
      deletePlan: unsupported,
      restorePlan: unsupported,
      transferOwnership: unsupported,
      listSyncConflicts: async () => mode !== 'conflicts-long' ? conflicts : Array.from({ length: 6 }, (_, i) => ({
        ...conflicts[0], conflictId: `conf-visual-${i + 1}`,
        candidates: conflicts[0].candidates.map(candidate => ({ ...candidate, opId: `${candidate.opId}-${i + 1}` })),
      })),
      resolveSyncConflict: mode === 'conflicts-long' ? async () => {
        throw new Error(++conflictAttempts === 1 ? '网络连接中断，请重试。' : '重试仍未连接，请检查网络。');
      } : unsupported,
    },
    members: {
      listMembers: async () => {
        if (mode === 'conflicts-loading') return new Promise<never>(() => undefined);
        return mode === 'conflicts-denied' ? members.filter(member => member.user_id !== 'u3') : members;
      },
      inviteMember: unsupported,
      previewInvitation: async () => ({
        plan_title: '云岭九日行程 · 大理、丽江与香格里拉家庭自驾旅行计划',
        role: 'participant',
      }),
      acceptInvitation: unsupported,
      updateMemberRole: unsupported,
      removeMember: unsupported,
      addAnonymousMember: unsupported,
      updateAnonymousMember: unsupported,
      removeAnonymousMember: unsupported,
    },
    itinerary,
    expenses: {
      listExpenses: async () => ({ items: expenses, total: expenses.length }),
      listExpensesAll: async () => expenses,
      getSettlementBalances: async () => getSettlement().balances,
      getSettlementSnapshot: async () => getSettlement(),
      createExpense: unsupported,
      updateExpense: unsupported,
      deleteExpense: async (_planId: string, expenseId: string) => {
        expenses = expenses.filter((expense) => expense.id !== expenseId);
      },
      restoreExpense: unsupported,
      uploadReceipt: unsupported,
      deleteReceipt: unsupported,
      downloadReceipt: unsupported,
    },
    drafts,
    account: {
      getStatus: async () => ({
        status: 'none',
        requested_at: null,
        scheduled_at: null,
        cooling_off_days: 7,
        blockers: [],
      }),
      request: unsupported,
      cancel: unsupported,
    },
    ai: {
      getMyAiConfigs: async () => [],
      testMyAiConfig: mode === 'settings-ai-test' ? async (): Promise<AiConnectionTestView> => ({
        ok: true,
        code: null,
        message: '连接成功',
        latency_ms: 120,
        tested_at: '2031-05-01T01:30:00.000Z',
      }) : unsupported,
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
      testAiConfig: unsupported,
      listAiModels: unsupported,
    },
    share: {
      getPublicPlan: async (token: string) => (token === 'visual-share' ? shareDto : null),
      setSharePassword: unsupported,
      listShareLinks: async () =>
        [
          {
            id: 'sl_team_1',
            plan_id: 'p1',
            token: 'visual-team-share-token-abcdefghijklmnopqrstuvwxyz0123456789',
            created_by: 'm1',
            include_budget: true,
            show_members: true,
            include_notes: true,
            has_password: false,
            view_count: 12,
            revoked: false,
            created_at: '2031-04-20T10:00:00.000Z',
            expires_at: null,
            mode: 'frozen',
            frozen_version_id: 'v1',
            show_map: true,
          },
          {
            id: 'sl_team_2',
            plan_id: 'p1',
            token: null,
            created_by: 'm2',
            include_budget: false,
            show_members: false,
            include_notes: false,
            has_password: false,
            view_count: 0,
            revoked: false,
            created_at: '2031-04-18T08:00:00.000Z',
            expires_at: null,
            mode: 'latest',
            frozen_version_id: null,
            show_map: false,
          },
        ] as never,
      createShareLink: unsupported,
      revokeShareLink: async () => { throw new Error('网络中断，请重试'); },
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
