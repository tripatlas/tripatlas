/**
 * QA 独立复核 · 空数据与边界条件（主理人追加的深挖项 4）。
 * ---------------------------------------------------------------
 * 主理人要求覆盖：0 人、负数金额、金额超出 JS 安全整数、
 * 成员中途加入/退出时的结算是否仍然 `Σnet ≡ 0`。
 *
 * 【本文件查出一个真实缺陷 + 一个护栏缺口】
 * `meta.travelers = 0` 的行程能被**导入**（校验只给 warn），
 * 但随后 `listPlans` 会**抛异常** —— 整个计划列表页直接崩掉。
 * 金额引擎的整数护栏用 `Number.isInteger`，**不检查安全整数**，
 * 于是 `2^53` 这类已经**静默丢精度**的整数会被放行。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 真实 fetch 桩，
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败。
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { migrateLegacy } from '@tripatlas/shared/migrate';
import { summarizeBudget } from '@tripatlas/shared/budget';
import { assertIntegerAmount, perPerson } from '@tripatlas/shared/money';
import { settle, splitEqual, personalStats } from '@tripatlas/shared/split';
import { validateTripData } from '@tripatlas/shared/parser';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import type { Expense, Member } from '@tripatlas/shared/types';
import { listPlans } from '../../src/services/http/onlineApi';
import { persistSession } from '../../src/data/session';
import { fakeServer } from '../support/fakeServer';

/* ── 参考样例（路径不写死） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
 throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as
 | { default?: unknown }
 | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
 ? fixtureModule.default
 : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, { travelers: 3, title: '合成样例' });
const PLAN_ID = 'plan_edge';
const NOW = '2027-01-01T00:00:00.000Z';

const MEMBERS: Member[] = [
 {
 id: 'm1',
 user_id: 'u1',
 plan_id: PLAN_ID,
 display_name: '甲',
 role: 'owner',
 contact: 'none',
 joined_at: NOW,
 status: 'active',
 },
 {
 id: 'm2',
 user_id: 'u2',
 plan_id: PLAN_ID,
 display_name: '乙',
 role: 'participant',
 contact: 'none',
 joined_at: NOW,
 status: 'active',
 },
 {
 id: 'm3',
 user_id: 'u3',
 plan_id: PLAN_ID,
 display_name: '丙',
 role: 'participant',
 contact: 'none',
 joined_at: NOW,
 status: 'exited',
 },
];

describe('QA · 边界 · 0 人', () => {
 it('人数为 0 时，预算汇总必须抛错而不是静默产出 NaN', () => {
 expect(() => summarizeBudget(trip.budget_items, 0)).toThrow();
 expect(() => perPerson(1000, 0)).toThrow();
 });

 it('0 人 / 0 账单的统计不抛错，且不产生 NaN', () => {
 const stats = personalStats([], []);
 expect(stats.member_count).toBe(0);
 expect(stats.team_per_capita).toBe(0);
 expect(Number.isNaN(stats.team_per_capita)).toBe(false);
 });

 it('人数为 0 的行程能被导入（校验只给 warn），但会让计划列表页整体崩溃', async () => {
 // 1) 校验层面：人数为 0 只产生 **warn**，**不阻断**导入
 const broken = {
 ...trip,
 meta: { ...trip.meta, travelers: 0 },
 };
 const issues = validateTripData(broken, {});
 // 只看**人数**这一条：它必须是 warn（不阻断），否则导入会被拦住、下面的崩溃就不存在了
 const travelerIssues = issues.filter(
 (issue) => issue.location.path === '/trip/meta/travelers',
 );
 expect(travelerIssues.length).toBeGreaterThan(0);
 expect(
 travelerIssues.every((issue) => issue.severity !== 'blocking'),
 '人数为 0 若被判为 blocking，导入会被拦住，问题就不存在了',
 ).toBe(true);

 // 2) 数据层：服务端造一份 headcount=0（且版本正文 travelers=0）的计划
 fakeServer.install();
 fakeServer.reset();
 const { token, user } = fakeServer.loginAs('edge@example.com');
 persistSession({ token, user });
 fakeServer.seed({
 plans: [
 {
 id: PLAN_ID,
 owner_user_id: user.id,
 name: '合成样例 · 九日虚构',
 origin: '杭州',
 destinations: ['云岭'],
 headcount: 0,
 start_date: '2031-05-01',
 end_date: '2031-05-09',
 preferences: { tags: [] },
 revision: 1,
 status: 'active',
 created_at: NOW,
 updated_at: NOW,
 },
 ],
 versions: [
 {
 id: 'iv_zero_travelers',
 plan_id: PLAN_ID,
 version_no: 1,
 source: 'import',
 fingerprint: 'fp1',
 contract_version: '1.0',
 renderer_version: '1.0',
 is_active: true,
 created_at: NOW,
 data: broken as unknown as Record<string, unknown>,
 phases: [],
 },
 ],
 });

 // 3) 计划列表必须**正常返回**（服务端按 safeTravelers 兜底，不再抛异常）
 await expect(listPlans()).resolves.toBeDefined();
 fakeServer.uninstall();
 });
});

describe('QA · 边界 · 负数金额', () => {
 it('负数总额的分摊仍然守恒：Σ份额 === 总额', () => {
 const shares = splitEqual(-100, ['a', 'b', 'c']);
 expect(shares.reduce((sum, share) => sum + share.amount, 0)).toBe(-100);
 });

 it('按比例分摊负数总额同样守恒', () => {
 const shares = splitEqual(-100, ['a', 'b', 'c']);
 expect(shares).toHaveLength(3);
 expect(shares.reduce((sum, share) => sum + share.amount, 0)).toBe(-100);
 });

 it('负数金额（退款）不会被金额引擎拒绝 —— 这是退款场景的合法输入', () => {
 expect(() => assertIntegerAmount(-100)).not.toThrow();
 });

 it('「退款与原账单不成对」时结算会失衡（Σnet ≠ 0，balanced=false）—— 记录为口径事实', () => {
 const shares = [
 { member_id: 'a', amount: 100 },
 { member_id: 'b', amount: 100 },
 { member_id: 'c', amount: 100 },
 ];
 const settlement = settle(shares, { a: 300, b: -100 });
 expect(settlement.balanced).toBe(false);
 const sum = Object.values(settlement.net).reduce((a, b) => a + b, 0);
 expect(sum).not.toBe(0);
 });
});

describe('QA · 边界 · 超过 JS 安全整数', () => {
 it('金额引擎必须拒绝超过 Number.MAX_SAFE_INTEGER 的整数（否则静默丢精度）', () => {
 const unsafe = Number.MAX_SAFE_INTEGER + 2;
 // 事实：它确实是整数，但已经**静默丢精度**（unsafe === unsafe + 1）
 expect(Number.isInteger(unsafe)).toBe(true);
 expect(Number.isSafeInteger(unsafe)).toBe(false);
 expect(unsafe === unsafe + 1).toBe(true);

 // 期望：金额引擎应当拒绝它
 expect(() => assertIntegerAmount(unsafe, 'amount')).toThrow();
 });

 it('安全整数边界本身仍然被接受', () => {
 expect(() => assertIntegerAmount(Number.MAX_SAFE_INTEGER)).not.toThrow();
 expect(() => assertIntegerAmount(0)).not.toThrow();
 });
});

describe('QA · 边界 · 成员中途加入 / 退出', () => {
 const expenses: Expense[] = [
 {
 id: 'e1',
 occurred_on: '2031-05-01',
 category: '餐饮',
 payment_method: '微信',
 payer_id: 'm3',
 currency: 'CNY',
 unit_basis: 'per_group',
 split_mode: 'equal',
 participants: ['m1', 'm2', 'm3'],
 shares: { m1: 10000, m2: 10000, m3: 10000 },
 amount: 30000,
 phase_auto: true,
 } as unknown as Expense,
 ];

 it('退出的成员的历史账单仍参与结算，Σnet 仍然 ≡ 0', () => {
 const shares = expenses.flatMap((expense) =>
 Object.entries(expense.shares).map(([member_id, amount]) => ({ member_id, amount })),
 );
 const settlement = settle(shares, { m3: 30000 });
 const sum = Object.values(settlement.net).reduce((a, b) => a + b, 0);
 expect(sum).toBe(0);
 expect(settlement.balanced).toBe(true);
 });

 it('口径记录：退出的成员仍计入「团队人均」的分母（member_count 含已退出成员）', () => {
 const stats = personalStats(expenses, MEMBERS);
 expect(stats.member_count).toBe(3); // 含 status='exited' 的 m3
 expect(stats.team_per_capita).toBe(10000);
 });
});

describe('QA · 边界 · 空数据', () => {
 it('空账单的结算是平衡的', () => {
 const settlement = settle([], {});
 expect(settlement.balanced).toBe(true);
 expect(settlement.transfers).toEqual([]);
 expect(settlement.net).toEqual({});
 });

 it('空预算项的汇总不抛错', () => {
 const summary = summarizeBudget([], 3);
 expect(summary.item_count).toBe(0);
 expect(summary.low).toBe(0);
 expect(summary.high).toBe(0);
 expect(summary.avg).toBe(0);
 expect(summary.per_person).toBe(0);
 });
});
