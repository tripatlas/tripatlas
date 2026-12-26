import { describe, expect, it } from 'vitest';
import {
  ALL_CAPABILITIES,
  CAPABILITY_LABELS,
  CAPABILITY_MATRIX,
  CAPABILITY_NOTES,
  CAPABILITY_SCOPES,
  capabilitiesOf,
  hasCapability,
  isRoleHigherThan,
  isSelfScopedCapability,
  type Capability,
  type PlanRole,
} from '../src/permissions/index.js';

/** 权限矩阵的完整角色能力表（按 ALL_CAPABILITIES 顺序）。任何增减都必须同步评审。 */
const EXPECTED_CAPABILITIES: Readonly<Record<PlanRole, readonly Capability[]>> = {
  owner: [
    'itinerary:read',
    'overview:read',
    'itinerary:write',
    'itinerary:export',
    'expense:create',
    'expense:update',
    'expense:delete',
    'expense:team_summary',
    'expense:others_detail',
    'settlement:view',
    'settlement:self',
    'member:manage',
    'share:manage',
    'plan:delete',
    'plan:transfer',
  ],
  admin: [
    'itinerary:read',
    'overview:read',
    'itinerary:write',
    'itinerary:export',
    'expense:create',
    'expense:update',
    'expense:delete',
    'expense:team_summary',
    'expense:others_detail',
    'settlement:view',
    'settlement:self',
    'member:manage',
    'share:manage',
  ],
  participant: [
    'itinerary:read',
    'overview:read',
    'itinerary:export',
    'expense:create',
    'expense:update',
    'expense:delete',
    'settlement:self',
  ],
};

describe('权限能力矩阵', () => {
  it('owner/admin/participant 完整能力表与 hasCapability/capabilitiesOf 一致', () => {
    const roles: readonly PlanRole[] = ['owner', 'admin', 'participant'];
    for (const role of roles) {
      const expected = EXPECTED_CAPABILITIES[role];
      const declared = [...CAPABILITY_MATRIX[role]];
      expect(declared.sort(), `${role} 的矩阵声明`).toEqual([...expected].sort());
      expect(capabilitiesOf(role), `${role} 的能力顺序`).toEqual(expected);
      for (const capability of ALL_CAPABILITIES) {
        expect(hasCapability(role, capability), `${role} 是否拥有 ${capability}`).toBe(
          expected.includes(capability),
        );
      }
    }
    expect(capabilitiesOf('admin')).not.toContain('plan:delete');
    expect(capabilitiesOf('admin')).not.toContain('plan:transfer');
    expect(capabilitiesOf('participant')).not.toContain('itinerary:write');
    expect(capabilitiesOf('participant')).not.toContain('member:manage');
    expect(capabilitiesOf('participant')).not.toContain('share:manage');
    expect(capabilitiesOf('participant')).not.toContain('settlement:view');
  });

  it('能力元数据完整覆盖且仅 expense:update/delete 为 self 作用域', () => {
    const expectedSelfScoped: Capability[] = ['expense:update', 'expense:delete'];
    for (const capability of ALL_CAPABILITIES) {
      expect(CAPABILITY_LABELS[capability], `${capability} 缺少展示名称`).toBeTruthy();
      expect(Object.prototype.hasOwnProperty.call(CAPABILITY_NOTES, capability)).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(CAPABILITY_SCOPES, capability)).toBe(true);
      expect(isSelfScopedCapability(capability)).toBe(expectedSelfScoped.includes(capability));
      expect(CAPABILITY_SCOPES[capability]).toBe(expectedSelfScoped.includes(capability) ? 'self' : 'plan');
    }
    expect(new Set(ALL_CAPABILITIES).size).toBe(ALL_CAPABILITIES.length);
    expect(Object.keys(CAPABILITY_LABELS).sort()).toEqual([...ALL_CAPABILITIES].sort());
    expect(Object.keys(CAPABILITY_NOTES).sort()).toEqual([...ALL_CAPABILITIES].sort());
    expect(Object.keys(CAPABILITY_SCOPES).sort()).toEqual([...ALL_CAPABILITIES].sort());
  });

  it('未知角色 fail-closed：不拥有任何能力', () => {
    const unknownRole = 'viewer' as unknown as PlanRole;
    expect(ALL_CAPABILITIES.some((capability) => hasCapability(unknownRole, capability))).toBe(false);
    expect(capabilitiesOf(unknownRole)).toEqual([]);
  });

  it('角色层级严格高于才可管理目标，未知角色与同级均返回 false', () => {
    expect(isRoleHigherThan('owner', 'admin')).toBe(true);
    expect(isRoleHigherThan('owner', 'participant')).toBe(true);
    expect(isRoleHigherThan('admin', 'participant')).toBe(true);
    expect(isRoleHigherThan('owner', 'owner')).toBe(false);
    expect(isRoleHigherThan('admin', 'admin')).toBe(false);
    expect(isRoleHigherThan('participant', 'participant')).toBe(false);
    expect(isRoleHigherThan('admin', 'owner')).toBe(false);
    expect(isRoleHigherThan('participant', 'admin')).toBe(false);
    expect(isRoleHigherThan('viewer' as PlanRole, 'participant')).toBe(false);
    expect(isRoleHigherThan('owner', 'viewer')).toBe(false);
    expect(isRoleHigherThan(null, 'participant')).toBe(false);
    expect(isRoleHigherThan('owner', null)).toBe(false);
  });
});
