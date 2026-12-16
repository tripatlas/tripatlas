/**
 * 计划级权限矩阵（计划级能力矩阵）—— **15 条能力**逐条断言。
 *
 * 计划级能力矩阵 的原始表格里「viewer（匿名分享访客）」不是 `plan_members.role` 的取值，
 * 它由分享 token 派生的虚拟主体，其能力由分享路由白名单单独界定 ——
 * 因此本用例只断言三种**计划级角色**。
 */
import { describe, expect, it } from 'vitest';

import {
  ALL_CAPABILITIES,
  CAPABILITY_LABELS,
  CAPABILITY_MATRIX,
  capabilitiesOf,
  hasCapability,
  type Capability,
  type PlanRole,
} from '../src/lib/capabilities.js';

/** 计划级能力矩阵 能力矩阵的期望值（owner / admin / participant）。 */
const EXPECTED: Record<Capability, Record<PlanRole, boolean>> = {
  // itinerary:read 查看行程（全部 Tab，含预算估算）—— 三种角色都可以
  'itinerary:read': { owner: true, admin: true, participant: true },
  // overview:read 查看「总览与提醒」
  'overview:read': { owner: true, admin: true, participant: true },
  // itinerary:write 编辑 / 重新导入行程
  'itinerary:write': { owner: true, admin: true, participant: false },
  // itinerary:export 导出 HTML（participant 允许；分享页不提供）
  'itinerary:export': { owner: true, admin: true, participant: true },
  // expense:create 新增账单
  'expense:create': { owner: true, admin: true, participant: true },
  // expense:update 编辑账单（participant 仅自己付款的）
  'expense:update': { owner: true, admin: true, participant: true },
  // expense:delete 删除账单（participant 仅自己付款的）
  'expense:delete': { owner: true, admin: true, participant: true },
  // expense:team_summary 查看团队总额 / 分类汇总
  'expense:team_summary': { owner: true, admin: true, participant: false },
  // expense:others_detail 查看他人分摊明细
  'expense:others_detail': { owner: true, admin: true, participant: false },
  // settlement:view 查看结算清单（全局）
  'settlement:view': { owner: true, admin: true, participant: false },
  // settlement:self 查看自己的应付/已付/净额
  'settlement:self': { owner: true, admin: true, participant: true },
  // member:manage 邀请/移除成员、改角色
  'member:manage': { owner: true, admin: true, participant: false },
  // share:manage 创建/撤销分享链接
  'share:manage': { owner: true, admin: true, participant: false },
  // plan:delete 删除整个 Plan
  'plan:delete': { owner: true, admin: false, participant: false },
  // plan:transfer 转移所有权
  'plan:transfer': { owner: true, admin: false, participant: false },
};

describe('计划级权限矩阵（计划级能力矩阵，15 条能力）', () => {
  it('能力码恰好是 15 条（itinerary:read–plan:transfer）', () => {
    expect(ALL_CAPABILITIES).toHaveLength(15);
    expect(new Set(ALL_CAPABILITIES).size).toBe(15);
  });

  it.each(ALL_CAPABILITIES)('能力 %s 的角色可见性符合 计划级能力矩阵', (capability) => {
    const expected = EXPECTED[capability];
    expect(expected, `缺少 ${capability} 的期望值`).toBeDefined();
    expect(hasCapability('owner', capability)).toBe(expected.owner);
    expect(hasCapability('admin', capability)).toBe(expected.admin);
    expect(hasCapability('participant', capability)).toBe(expected.participant);
  });

  it('owner 拥有全部 15 条能力', () => {
    expect(capabilitiesOf('owner')).toHaveLength(15);
  });

  it('admin 缺少「删除计划」与「转移所有权」两条独占能力', () => {
    const adminCaps = capabilitiesOf('admin');
    expect(adminCaps).toHaveLength(13);
    expect(adminCaps).not.toContain('plan:delete');
    expect(adminCaps).not.toContain('plan:transfer');
  });

  it('participant 只拥有 7 条能力，且不含团队级与成员管理能力', () => {
    const participantCaps = capabilitiesOf('participant');
    expect(participantCaps).toHaveLength(7);
    expect(participantCaps).not.toContain('expense:team_summary');
    expect(participantCaps).not.toContain('expense:others_detail');
    expect(participantCaps).not.toContain('settlement:view');
    expect(participantCaps).not.toContain('member:manage');
    expect(participantCaps).not.toContain('share:manage');
    expect(participantCaps).not.toContain('itinerary:write');
    expect(participantCaps).not.toContain('plan:delete');
    expect(participantCaps).not.toContain('plan:transfer');
  });

  it('每条能力都有中文标签（403 响应要带明确说明）', () => {
    for (const capability of ALL_CAPABILITIES) {
      expect(CAPABILITY_LABELS[capability]).toBeTruthy();
    }
  });

  it('能力矩阵与 role × capability 的笛卡尔积一致', () => {
    const roles: PlanRole[] = ['owner', 'admin', 'participant'];
    for (const role of roles) {
      for (const capability of ALL_CAPABILITIES) {
        expect(CAPABILITY_MATRIX[role].has(capability)).toBe(hasCapability(role, capability));
      }
    }
  });
});
