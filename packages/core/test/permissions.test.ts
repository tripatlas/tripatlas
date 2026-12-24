import { describe, expect, it } from 'vitest';
import {
  ALL_CAPABILITIES,
  capabilitiesOf,
  hasCapability,
  type PlanRole,
} from '../src/permissions/index.js';

describe('权限能力矩阵', () => {
  it('未知角色 fail-closed：不拥有任何能力', () => {
    const unknownRole = 'viewer' as unknown as PlanRole;
    expect(ALL_CAPABILITIES.some((capability) => hasCapability(unknownRole, capability))).toBe(false);
    expect(capabilitiesOf(unknownRole)).toEqual([]);
  });
});
