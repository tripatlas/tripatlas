import { describe, expect, it } from 'vitest';
import {
  ALL_CAPABILITIES,
  CAPABILITY_MATRIX,
  capabilitiesOf,
  hasCapability,
  type PlanRole,
} from '../src/permissions/index.js';

describe('权限能力矩阵', () => {
  it('已声明的计划角色按矩阵返回能力', () => {
    for (const role of Object.keys(CAPABILITY_MATRIX) as PlanRole[]) {
      const expected = ALL_CAPABILITIES.filter((capability) => CAPABILITY_MATRIX[role].has(capability));
      expect(capabilitiesOf(role)).toEqual(expected);
      for (const capability of ALL_CAPABILITIES) {
        expect(hasCapability(role, capability)).toBe(CAPABILITY_MATRIX[role].has(capability));
      }
    }
  });

  it('未知角色 fail-closed：不拥有任何能力', () => {
    const unknownRole = 'viewer' as unknown as PlanRole;
    expect(ALL_CAPABILITIES.some((capability) => hasCapability(unknownRole, capability))).toBe(false);
    expect(capabilitiesOf(unknownRole)).toEqual([]);
  });
});
