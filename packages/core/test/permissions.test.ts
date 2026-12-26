import { describe, expect, it } from 'vitest';
import {
  ALL_CAPABILITIES,
  capabilitiesOf,
  hasCapability,
  isRoleHigherThan,
  type PlanRole,
} from '../src/permissions/index.js';

describe('权限能力矩阵', () => {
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
