/**
 * 就地编辑用例的公共脚手架（**不是测试文件**，文件名不带 `.test`）。
 * ---------------------------------------------------------------
 * 提供四件东西，避免每个用例各抄一遍：
 * 1. `buildEditTrip()` —— 一份小而有代表性的 `TripData`（2 天 / 3 地点 / 1 段交通 / 1 条餐食）；
 * 2. `makeVersion()` / `makePlan()` / `makePermissions()`；
 * 3. `makeShell()` —— 手工构造的 `TripShell`（用例直接注入，绕开 IndexedDB 与路由）；
 * 4. `editTextByEid()` —— 「点正文 → 输入 → 回车」这一串 DOM 操作。
 *
 * 【为什么注入 shell 而不是走真实页面】本层要验的是「编辑交互 → TripData 变换 → 渲染」，
 * 页面/路由/Dexie 都是噪音；版本落库由 `vi.mock('../src/services/http/onlineApi')` 计数即可。
 */

import type { TripData } from '@tripatlas/core/types';
import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core/contract';
import { fireEvent, screen } from '@testing-library/react';
import type { CapabilityId } from '../../src/lib/capabilities';
import type { ItineraryVersionDetail, Plan } from '../../src/data/types';
import type { Permissions } from '../../src/hooks/usePermissions';
import type { TripShell, TripShellState } from '../../src/hooks/useTripShell';
import { TEXT_INPUT_TESTID } from '../../src/lib/inlineEdit';

/** 构造一份可编辑的小行程（每天都有正文 / 餐食 / 备注 / 看点）。 */
export function buildEditTrip(): TripData {
 return {
 contract_version: CONTRACT_VERSION,
 renderer_version: RENDERER_VERSION,
 title: '就地编辑演示',
 subtitle: '杭州出发 · 2 天 1 晚',
 meta: {
 travelers: 2,
 origin: '杭州',
 destinations: ['大理'],
 date_from: '2031-05-01',
 date_to: '2031-05-02',
 days: 2,
 nights: 1,
 },
 overview: { kpis: [], route: [], decisions: [] },
 stays: [],
 reminders: [],
 days: [
 {
 day_no: 1,
 date: '2031-05-01',
 title: '2/5 杭州 → 大理',
 place_keys: ['p1', 'p2'],
 slots: { morning: '飞往大理', afternoon: '入住客栈', evening: '古城夜游' },
 meal_ids: ['m1_lunch'],
 note: '带外套',
 },
 {
 day_no: 2,
 date: '2031-05-02',
 title: '2/6 环洱海',
 place_keys: ['p3'],
 slots: { morning: '环湖骑行', afternoon: '', evening: '' },
 meal_ids: ['m2_dinner'],
 },
 ],
 places: [
 { key: 'p1', name: '长水机场', type: 'air', lat: 25.101, lng: 102.929 },
 { key: 'p2', name: '听松客栈', type: 'hotel', lat: 25.606, lng: 100.267 },
 { key: 'p3', name: '洱海生态廊道', type: 'spot', lat: 25.75, lng: 100.19 },
 ],
 place_infos: {},
 ratings: { p3: { place_key: 'p3', score: '4.6', verdict: '值得去' } },
 meals: {
 m1_lunch: { id: 'm1_lunch', day_no: 1, slot: 'lunch', text: '米线' },
 m2_dinner: { id: 'm2_dinner', day_no: 2, slot: 'dinner', text: '烤鱼' },
 },
 segments: [
 { id: 's1', day_no: 1, mode: 'air', from_key: 'p1', to_key: 'p2', name: '航班 MU5732' },
 { id: 's2', day_no: 2, mode: 'road', from_key: 'p2', to_key: 'p3', name: '包车' },
 ],
 transit_details: {},
 budget_items: [],
 };
}

/**
 * 构造一个行程版本。
 *
 * @param trip 行程数据
 * @param versionNo 版本号
 * @returns 版本记录
 */
export function makeVersion(trip: TripData, versionNo = 1): ItineraryVersionDetail {
 return {
 id: `iv_${versionNo}`,
 plan_id: 'plan_edit',
 version_no: versionNo,
 data: trip,
 phases: [],
 created_at: '2031-05-01T00:00:00.000Z',
 source: 'import',
 is_active: true,
 };
}

/** 构造一个计划（只填页面用得到的字段）。 */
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

/**
 * 「点正文 → 输入 → 回车」一次完整提交。
 *
 * @param root 查询根（通常是 `container`）
 * @param eid 锚点
 * @param text 新文本
 */
export function enterEditMode(root: ParentNode): void {
 const toggle = root.querySelector<HTMLElement>('[data-testid="itinerary-edit-toggle"]');
 if (!toggle) throw new Error('找不到编辑模式开关');
 if (toggle.getAttribute('aria-pressed') !== 'true') fireEvent.click(toggle);
}

export function editTextByEid(root: ParentNode, eid: string, text: string): void {
 enterEditMode(root);
 fireEvent.click(textHostOfEid(root, eid));
 const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
 fireEvent.change(input, { target: { value: text } });
 fireEvent.keyDown(input, { key: 'Enter' });
}

/**
 * 取某天看点 chip 的显示顺序（= `day.place_keys` 的渲染结果）。
 *
 * 只取名字：带口碑的地点 chip 里还有 `<i>` 评分/取舍标记，顺序断言关心的是"谁在前"。
 *
 * @param root 查询根
 * @param dayNo 行程日
 * @returns 地点名称数组
 */
export function spotTexts(root: ParentNode, dayNo: number): string[] {
 const card = root.querySelector(`article.daycard[data-d="${dayNo}"]`);
 if (!card) return [];
 return [...card.querySelectorAll('.spot[data-key]')].map((spot) => {
 const first = spot.childNodes[0];
 return (first?.textContent ?? spot.textContent ?? '').trim();
 });
}
