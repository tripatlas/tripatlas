import { describe, expect, it } from 'vitest';
import {
  EXPENSE_CATEGORIES as SYNC_CATEGORIES,
  MEMBER_ROLES as SYNC_MEMBER_ROLES,
  PAYMENT_METHODS as SYNC_PAYMENT_METHODS,
  SPLIT_MODES as SYNC_SPLIT_MODES,
  UNIT_BASES as SYNC_UNIT_BASES,
} from '@tripatlas/sync';
import {
  EXPENSE_CATEGORIES,
  MEMBER_ROLES,
  PAYMENT_METHODS,
  SPLIT_MODES,
  UNIT_BASES,
} from '../src/constants/index.js';

describe('同步寄存器枚举与领域常量一致', () => {
  it('类别、支付方式、分摊方式、计量基准与成员角色不漂移', () => {
    expect([...SYNC_CATEGORIES]).toEqual([...EXPENSE_CATEGORIES]);
    expect([...SYNC_PAYMENT_METHODS]).toEqual([...PAYMENT_METHODS]);
    expect([...SYNC_SPLIT_MODES]).toEqual([...SPLIT_MODES]);
    expect([...SYNC_UNIT_BASES]).toEqual([...UNIT_BASES]);
    expect([...SYNC_MEMBER_ROLES]).toEqual([...MEMBER_ROLES]);
  });
});
