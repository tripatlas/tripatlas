/**
 * QA 独立复核 · **已确认过的源码**（回归基线文件）。
 * ---------------------------------------------------------------
 * 覆盖（全部已修复，断言全部为绿，防回归）：
 * （participant 视图泄露团队总额与全局结算清单）、
 * （账单行缺少编辑 / 删除入口）、（转移所有权 UI
 * 缺失、admin 可改角色为 owner）、（底图名称写死不跟随适配器）、
 * （participant 无法编辑 / 删除自己付款的账单）。
 *
 * 【数据层】服务端直读：`fakeServer` 造 3 成员 + 3 笔账单 + 1 版本，渲染完整页面。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/** 渲染完整页面 + 真实 fetch 桩，CI 满负载下放宽到 30s（模块级，仅本文件）。 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { splitEqual } from '@tripatlas/shared/split';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import { persistSession } from '../../src/data/session';
import { SessionProvider, useSession } from '../../src/hooks/useSession';
import { usePermissions } from '../../src/hooks/usePermissions';
import { PlanDetailPage } from '../../src/pages/PlanDetailPage';
import { registerMapAdapter, setMapAdapter } from '../../src/lib/mapAdapter';
import { fakeServer, type FakeExpense } from '../support/fakeServer';

/* ── 参考 fixture（路径不写死） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
 throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as { default?: unknown } | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
 ? fixtureModule.default
 : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, { travelers: 3, title: '合成样例', year: 2031 });

const PLAN_ID = 'plan_qa';
const NOW = '2027-01-01T00:00:00.000Z';

const MEMBERS = [
 { id: 'mem_owner', user_id: 'u_owner', plan_id: PLAN_ID, display_name: '张三（我）', role: 'owner' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 1 },
 { id: 'mem_admin', user_id: 'u_admin', plan_id: PLAN_ID, display_name: '李四', role: 'admin' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 2 },
 { id: 'mem_part', user_id: 'u_part', plan_id: PLAN_ID, display_name: '王五', role: 'participant' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 3 },
];
const MEMBER_IDS = MEMBERS.map((m) => m.id);

/** 构造一笔均分账单（服务端 ExpenseView 形状）。 */
function makeExpense(id: string, payerId: string, yuan: number): FakeExpense {
 const participants = [...MEMBER_IDS];
 const shares = splitEqual(yuan * 100, participants, participants);
 const shareMap: Record<string, number> = {};
 for (const share of shares) shareMap[share.member_id] = share.amount;
 return {
 id,
 plan_id: PLAN_ID,
 occurred_on: '2031-05-01',
 phase_auto: true,
 category: '餐饮',
 payment_method: '微信',
 payer_id: payerId,
 amount: yuan * 100,
 amount_cny: yuan * 100,
 currency: 'CNY',
 unit_basis: 'per_group',
 split_mode: 'equal',
 participants,
 shares: shareMap,
 note: `QA ${id}`,
 receipts: [],
 revision: 1,
 created_at: NOW,
 updated_at: NOW,
 };
}

/** 播种：三个用户 + 计划 + 版本 + 三成员 + 三账单。 */
function seedAll(): void {
 for (const u of [
 { id: 'u_owner', email: 'owner@trip.local', display_name: '张三（我）' },
 { id: 'u_admin', email: 'admin-member@trip.local', display_name: '李四' },
 { id: 'u_part', email: 'part@trip.local', display_name: '王五' },
 ]) {
 fakeServer.addUser({
 id: u.id,
 email: u.email,
 display_name: u.display_name,
 platform_role: 'user',
 status: 'active',
 created_at: NOW,
 });
 }
 fakeServer.seed({
 plans: [
 {
 id: PLAN_ID,
 owner_user_id: 'u_owner',
 name: '合成样例 · 九日虚构',
 origin: '杭州',
 destinations: ['云岭'],
 headcount: 3,
 start_date: '2031-05-01',
 end_date: '2031-05-09',
 preferences: { tags: [] },
 revision: 1,
 status: 'active',
 created_at: NOW,
 updated_at: NOW,
 },
 ],
 members: MEMBERS,
 versions: [
 {
 id: 'iv_qa',
 plan_id: PLAN_ID,
 version_no: 1,
 source: 'import',
 fingerprint: 'fp1',
 contract_version: '1.0',
 renderer_version: '1.0',
 is_active: true,
 created_at: NOW,
 data: trip as unknown as Record<string, unknown>,
 phases: [],
 },
 ],
 expenses: [
 makeExpense('exp_owner', 'mem_owner', 100),
 makeExpense('exp_part', 'mem_part', 200),
 makeExpense('exp_admin', 'mem_admin', 300),
 ],
 });
}

/** 切换登录身份。 */
function signInAs(email: string): void {
 const { token, user } = fakeServer.loginAs(email);
 persistSession({ token, user });
}

/** 权限就绪探针。 */
function PermissionsProbe(): JSX.Element {
 const { session, loading: sessionLoading } = useSession();
 const permissions = usePermissions(PLAN_ID, 'u_owner');
 if (sessionLoading || !session) return <></>;
 if (permissions.loading || permissions.members.length === 0) return <></>;
 return <div data-testid="qa-permissions-ready" />;
}

/** 渲染计划详情页（指定 Tab）。 */
async function renderPlanDetail(
 email: string,
 tab: 'itinerary' | 'expenses' | 'team',
): Promise<HTMLElement> {
 signInAs(email);
 const view = render(
 <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/${tab}`]}>
 <SessionProvider>
 <Routes>
 <Route
 path="/plans/:planId/:tab"
 element={
 <>
 <PermissionsProbe />
 <PlanDetailPage />
 </>
 }
 />
 </Routes>
 </SessionProvider>
 </MemoryRouter>,
 );
 await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
 await waitFor(() => expect(screen.getByTestId('qa-permissions-ready')).toBeTruthy(), {
 timeout: 10000,
 });
 if (tab === 'expenses') {
 await waitFor(() => expect(view.container.querySelector('table')).toBeTruthy(), {
 timeout: 10000,
 });
 }
 if (tab === 'team') {
 await waitFor(() => expect(screen.getByTestId('member-row-mem_owner')).toBeTruthy());
 }
 return view.container;
}

beforeEach(() => {
 fakeServer.install();
 fakeServer.reset();
 localStorage.clear();
 seedAll();
});

afterEach(() => {
 cleanup();
 fakeServer.uninstall();
});

/* ══════════════════════════════════════════════════════════════
 * · expense:team_summary / settlement:view 泄漏：participant 能看到团队总额与全局结算清单
 * ══════════════════════════════════════════════════════════════ */

describe('participant 视图泄露团队总额与全局结算清单', () => {
 it('participant 的记账页不应出现「团队总支出」', async () => {
 const container = await renderPlanDetail('part@trip.local', 'expenses');
 const text = container.textContent ?? '';
 expect(text.includes('团队总支出'), 'participant 不应看到团队总支出（C08）').toBe(false);
 cleanup();
 });

 it('participant 的记账页不应出现全局「结算建议」转账清单', async () => {
 const container = await renderPlanDetail('part@trip.local', 'expenses');
 const text = container.textContent ?? '';
 const suggestionCount = (text.match(/结算建议/g) ?? []).length;
 expect(suggestionCount, 'participant 不应看到全局结算建议清单（C10）').toBe(0);
 cleanup();
 });

 it('对照：owner 能看到团队总支出与全局结算建议', async () => {
 const container = await renderPlanDetail('owner@trip.local', 'expenses');
 const text = container.textContent ?? '';
 expect(text).toContain('团队总支出');
 expect(text).toContain('结算建议');
 cleanup();
 });
});

/* ══════════════════════════════════════════════════════════════
 * · expense:update / expense:delete 缺少「编辑账单 / 删除账单」UI 入口
 * ══════════════════════════════════════════════════════════════ */

describe('账单行缺少编辑 / 删除入口', () => {
 it('账单表应提供「编辑账单」入口（expense:update）', async () => {
 const container = await renderPlanDetail('owner@trip.local', 'expenses');
 const table = container.querySelector('table') as HTMLTableElement;
 const row = table.querySelector('tbody tr') as HTMLTableElement;
 const hasEdit =
 row.querySelector('[data-testid*="edit-expense"]') !== null ||
 [...row.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('编辑'));
 expect(hasEdit, '账单行应提供「编辑」入口（C06）').toBe(true);
 cleanup();
 });

 it('账单表应提供「删除账单」入口（expense:delete）', async () => {
 const container = await renderPlanDetail('owner@trip.local', 'expenses');
 const table = container.querySelector('table') as HTMLTableElement;
 const row = table.querySelector('tbody tr') as HTMLTableElement;
 const hasDelete =
 row.querySelector('[data-testid*="delete-expense"]') !== null ||
 [...row.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('删除'));
 expect(hasDelete, '账单行应提供「删除」入口（C07）').toBe(true);
 cleanup();
 });
});

/* ══════════════════════════════════════════════════════════════
 * · plan:transfer 转移所有权的 UI 缺失 + admin 可把成员提成 owner
 * ══════════════════════════════════════════════════════════════ */

describe('转移所有权（plan:transfer）UI 缺失', () => {
 it('团队页应提供「转移所有权」入口（plan:transfer，仅 owner）', async () => {
 await renderPlanDetail('owner@trip.local', 'team');
 const hasTransfer =
 screen.queryByTestId('transfer-ownership') !== null ||
 (document.body.textContent ?? '').includes('转移所有权');
 expect(hasTransfer, 'owner 侧应有「转移所有权」入口（C15）').toBe(true);
 cleanup();
 });

 it('admin 的「改角色」下拉不应出现「拥有者」（admin 不含转移所有权）', async () => {
 await renderPlanDetail('admin-member@trip.local', 'team');
 const input = await screen.findByTestId('member-role-mem_part');
 const combobox = input.closest('.MuiInputBase-root')?.querySelector('[role="combobox"]') ?? input;
 fireEvent.mouseDown(combobox);
 await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
 const options = [...screen.getByRole('listbox').querySelectorAll('li')].map(
 (li) => li.textContent ?? '',
 );
 expect(
 options.some((option) => option.includes('拥有者')),
 `admin 的角色下拉不应包含「拥有者」，实际选项：${options.join(' / ')}`,
 ).toBe(false);
 cleanup();
 });
});

/* ══════════════════════════════════════════════════════════════
 * · expense:update / expense:delete 的 self 作用域比较了**错误的 id 空间**
 * ══════════════════════════════════════════════════════════════ */

describe('participant 永远无法编辑/删除自己付款的账单', () => {
 it('participant 应能编辑 / 删除**自己付款的**账单', async () => {
 const container = await renderPlanDetail('part@trip.local', 'expenses');
 const canEditOwn = container.querySelector('[data-testid="edit-expense-exp_part"]') !== null;
 const canDeleteOwn =
 container.querySelector('[data-testid="delete-expense-exp_part"]') !== null;
 expect(canEditOwn, 'participant 应能编辑自己付款的账单（C06 self 作用域）').toBe(true);
 expect(canDeleteOwn, 'participant 应能删除自己付款的账单（C07 self 作用域）').toBe(true);
 cleanup();
 });
});

/* ══════════════════════════════════════════════════════════════
 * · 计划详情页「底图」写死高德（死三元）
 * ══════════════════════════════════════════════════════════════ */

describe('地图展示文案只有「地图 / 示意图」两档', () => {
 it('切换到已配置的自定义地图适配器后，详情页 meta 显示「地图」（不暴露供应商名）', async () => {
 registerMapAdapter({
 id: 'qa-vendor',
 displayName: '自定义地图厂商',
 isConfigured: () => true,
 createMap: async () => ({ focus: () => undefined, destroy: () => undefined }),
 });
 expect(setMapAdapter('qa-vendor')).toBe(true);

 const container = await renderPlanDetail('owner@trip.local', 'itinerary');
 const text = container.textContent ?? '';
 expect(text).toContain('· 地图');
 expect(text).not.toContain('自定义地图厂商');
 cleanup();
 setMapAdapter('tencent');
 });
});
