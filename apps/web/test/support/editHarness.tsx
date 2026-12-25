/**
 * 就地编辑用例的公共脚手架（**不是测试文件**，文件名不带 `.test`）。
 * ---------------------------------------------------------------
 * 提供四件东西，避免每个用例各抄一遍：
 * 1. `buildEditTripV1()` —— 一份小而有代表性的行程作者态（2 天 / 3 地点 / 1 段交通 / 2 条餐食）；
 * 2. `buildEditTrip()` —— 上述 v1 经编译器生成的只读 TripData 视图；
 * 3. `makeVersion()` / `makePlan()` / `makePermissions()` / `makeShell()`；
 * 4. `editTextByEid()` —— 「点正文 → 输入 → 回车」这一串 DOM 操作。
 *
 * 【为什么注入 shell 而不是走真实页面】本层要验的是「编辑交互 → TripOp → v1 真源 → 重新编译渲染」，
 * 页面/路由/Dexie 都是噪音；版本落库由 `vi.mock('../src/services/http/onlineApi')` 计数即可。
 */

import type { Trip, TripData } from '@tripatlas/core';
import {
  compileTrip,
  fingerprintTripData,
  isTripV1,
  normalizeTrip,
  tripPlanContextFromPlan,
} from '@tripatlas/core';
import { fireEvent, screen } from '@testing-library/react';
import type { CapabilityId } from '@tripatlas/ui/online';
import type { ItineraryVersionDetail, Plan } from '@tripatlas/ui/online';
import type { Permissions } from '@tripatlas/ui/online';
import type { TripShell, TripShellState } from '@tripatlas/ui/online';
import { TEXT_INPUT_TESTID } from '@tripatlas/ui/online';

/** 构造一份可编辑的小行程（行程作者态，唯一真源）。 */
export function buildEditTripV1(): Trip {
  return {
    v: 1,
    title: '就地编辑演示',
    places: {
      p1: { name: '长水机场', type: 'airport', city: '大理' },
      p2: { name: '听松客栈', type: 'hotel', city: '大理' },
      p3: {
        name: '洱海生态廊道',
        type: 'spot',
        city: '大理',
        rating: { verdict: '值得去' },
      },
    },
    days: [
      {
        title: '2/5 杭州 → 大理',
        steps: [
          {
            id: 's1',
            place: 'p1',
            slot: 'morning',
            do: '飞往大理',
            move: { mode: 'air', how: '飞机 杭州→大理' },
          },
          { id: 's2', place: 'p2', slot: 'afternoon', do: '入住客栈' },
          { id: 's3', place: 'p2', slot: 'evening', do: '古城夜游' },
        ],
        meals: { lunch: { text: '米线' } },
        night: { area: 'p2', cost: { low: 100, high: 200, basis: 'per_group' } },
        note: '带外套',
      },
      {
        title: '2/6 环洱海',
        steps: [
          {
            id: 's4',
            place: 'p3',
            slot: 'morning',
            do: '环湖骑行',
            move: { mode: 'taxi', how: '打车去洱海' },
          },
        ],
        meals: { dinner: { text: '烤鱼' } },
      },
    ],
  };
}

/** 构造一个计划（只填页面与编译用得到的字段）。 */
export function makePlan(): Plan {
  return {
    id: 'plan_edit',
    owner_user_id: 'u_owner',
    title: '就地编辑演示',
    origin: '杭州',
    destinations: ['大理'],
    date_from: '2031-05-01',
    date_to: '2031-05-02',
    travelers: 2,
    preferences: [],
    accommodation_standard: '中档',
    member_roles: [],
    notes: '',
    created_at: '2031-05-01T00:00:00.000Z',
    updated_at: '2031-05-01T00:00:00.000Z',
  };
}

/** 把 v1 作者态编译为只读视图。 */
export function compileEditTrip(trip: Trip = buildEditTripV1()): TripData {
  const context = tripPlanContextFromPlan(makePlan());
  return compileTrip(normalizeTrip(trip, context), context).view;
}

/** 构造一份可编辑的小行程的只读视图（从 v1 编译而来）。 */
export function buildEditTrip(): TripData {
  return compileEditTrip();
}

/**
 * 构造一个行程版本：`data` 是编译后的只读视图，`trip` 是 v1 真源。
 *
 * @param input 行程真源；缺省或传入视图时使用内置夹具
 * @param versionNo 版本号
 * @returns 版本记录
 */
export function makeVersion(input?: Trip | TripData, versionNo = 1): ItineraryVersionDetail {
  const trip = input && isTripV1(input) ? input : buildEditTripV1();
  const context = tripPlanContextFromPlan(makePlan());
  const compiled = compileTrip(normalizeTrip(trip, context), context);
  return {
    id: `iv_${versionNo}`,
    plan_id: 'plan_edit',
    version_no: versionNo,
    trip,
    data: compiled.view,
    phases: compiled.phases,
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'import',
    is_active: true,
  };
}

/** 模拟 `saveItineraryVersion` 的入参（编辑缓冲以整份 trip 提交快照/版本）。 */
export interface MockSaveVersionInput {
  planId: string;
  trip?: Trip;
  source: ItineraryVersionDetail['source'];
  note?: string;
  mode?: 'version' | 'snapshot';
  baseVersionId?: string | null;
  expectedActiveVersionId?: string | null;
}

/**
 * 构造模拟 `saveItineraryVersion` 返回值：快照无版本号（kind = snapshot），版本号递增。
 *
 * @param input 提交入参
 * @param seq 本次调用序号（从 1 起）
 * @returns 版本/快照详情
 */
export function mockSaveResult(input: MockSaveVersionInput, seq: number): ItineraryVersionDetail {
  const trip = input.trip ?? buildEditTripV1();
  const snapshot = input.mode === 'snapshot';
  const view = compileEditTrip(trip);
  const context = tripPlanContextFromPlan(makePlan());
  const compiled = compileTrip(normalizeTrip(trip, context), context);
  return {
    id: snapshot ? `iv_snap_${seq}` : `iv_saved_${seq}`,
    plan_id: input.planId,
    kind: snapshot ? 'snapshot' : 'version',
    version_no: snapshot ? 0 : 10 + seq,
    trip,
    data: view,
    phases: compiled.phases,
    created_at: '2031-05-01T00:00:00.000Z',
    source: input.source,
    ...(input.note !== undefined ? { note: input.note } : {}),
    fingerprint: fingerprintTripData(view),
    is_active: true,
    ...(input.baseVersionId ? { derived_from_version_id: input.baseVersionId } : {}),
  };
}

/**
 * 构造权限对象：`allowed` 决定是否拥有 `itinerary:write`（其余能力一律无）。
 *
 * @param allowed 是否有 itinerary:write（owner / admin 有，participant 与匿名没有）
 * @param role 计划内角色
 * @returns 权限对象
 */
export function makePermissions(allowed: boolean, role: Permissions['role'] = 'owner'): Permissions {
  const can = (id: CapabilityId): boolean => allowed && id === 'itinerary:write';
  return {
    role,
    isMember: role !== null,
    isOwner: role === 'owner',
    isAdmin: role === 'admin',
    isParticipant: role === 'participant',
    isSuperAdmin: false,
    capabilities: allowed ? ['itinerary:write'] : [],
    can,
    canEditExpense: () => false,
    canDeleteExpense: () => false,
    members: [],
    userId: 'user-owner',
    loading: false,
    error: null,
    ready: true,
    forbidden: false,
    refresh: async () => undefined,
  };
}

/**
 * 构造一个手工 `TripShell`（不读库、不读路由）。
 *
 * @param version 当前版本
 * @returns 外壳（`hostRef` 由真实 `TripSurface` 填充）
 */
export function makeShell(version: ItineraryVersionDetail): TripShell {
  const state: TripShellState = {
    versions: [version],
    version,
    versionId: version.id,
    activeVersion: version,
    isViewingHistory: false,
    restoring: false,
    dayFilter: null,
    collapsed: false,
    focusKeys: [],
    loading: false,
    detailLoading: false,
    error: null,
  };
  return {
    state,
    hostRef: { current: null },
    setDayFilter: () => undefined,
    resetFilters: () => undefined,
    setCollapsed: () => undefined,
    focusKeys: () => undefined,
    selectVersion: () => undefined,
    restoreCurrent: async () => null,
    reload: async () => undefined,
  };
}

/**
 * 找到某个锚点对应的「可点击文本节点」。
 *
 * @param root 查询根
 * @param eid 锚点
 * @returns 文本宿主（`li` 取内部 `p`，其余取自身）
 */
export function textHostOfEid(root: ParentNode, eid: string): HTMLElement {
  const anchor = root.querySelector<HTMLElement>(`[data-eid="${eid}"]`);
  if (!anchor) throw new Error(`找不到锚点：${eid}`);
  if (anchor.tagName === 'LI') {
    const paragraph = anchor.querySelector<HTMLElement>('p');
    if (!paragraph) throw new Error(`锚点内没有正文：${eid}`);
    return paragraph;
  }
  return anchor;
}

/** 点击行程工具栏「编辑」进入编辑模式（默认仅查看不显示行内编辑入口）。 */
export function enterEditMode(root: ParentNode): void {
  const toggle = root.querySelector<HTMLElement>('[data-testid="itinerary-edit-toggle"]');
  // 编辑态下不显示「编辑」开关（改为显示取消 / 保存）；已在编辑态时直接返回。
  if (!toggle) {
    if (root.querySelector('[data-testid="itinerary-edit-save"]')) return;
    throw new Error('找不到行程编辑开关');
  }
  if (toggle.getAttribute('aria-pressed') !== 'true') fireEvent.click(toggle);
}

/** 点击编辑态工具栏「保存」提交当前工作副本（显式保存模型，改动不会自动落库）。 */
export function saveEdits(root: ParentNode = document.body): void {
  const save = root.querySelector<HTMLElement>('[data-testid="itinerary-edit-save"]');
  if (!save) throw new Error('找不到行程保存按钮');
  fireEvent.click(save);
}

/** 「点正文 → 点编辑 → 输入 → 回车」一次完整提交。 */
export function editTextByEid(root: ParentNode, eid: string, text: string): void {
  fireEvent.click(textHostOfEid(root, eid));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

/**
 * 取某天看点 chip 的显示顺序（= `day.place_keys` 的渲染结果）。
 *
 * @param root 查询根
 * @param dayNo 行程日
 * @returns 地点名称数组
 */
export function spotTexts(root: ParentNode, dayNo: number): string[] {
  const card = root.querySelector(`article.daycard[data-d="${dayNo}"]`);
  if (!card) return [];
  return [...card.querySelectorAll('.spot[data-key]')].map((spot) => {
    const clone = spot.cloneNode(true) as Element;
    for (const extra of clone.querySelectorAll('.st, .vd, .ti-edit-drag-handle')) extra.remove();
    return (clone.textContent ?? '').trim();
  });
}
