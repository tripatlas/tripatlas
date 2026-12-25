/**
 * 服务端寄存器授权与冲突可解决性共用同一份核心规则。
 * ---------------------------------------------------------------
 * - `authorizeRegisterWrite` 的放行/拒绝必须与 `canResolveRegisterAsRole` 完全一致；
 * - 拒绝原因映射到错误详情，便于命令层与冲突列表用同一套文案解释；
 * - 参与成员只能操作自己付款的账单，拥有者角色迁移始终禁止。
 */
import { describe, expect, it } from 'vitest';
import type { MemberRole } from '@tripatlas/core';
import {
  authorizeRegisterWriteForRole,
  canResolveRegisterAsRole,
  type RegisterAuthorizationProjection,
} from '@tripatlas/core/sync';
import type { PlanProjection } from '@tripatlas/sync';

import { authorizeRegisterWrite } from '../src/modules/syncLibrary/registerAuthorization.js';
import { AppError } from '../src/lib/errors.js';

const EMPTY_PROJECTION: PlanProjection = {
  planId: 'plan-auth',
  registers: {},
  conflicts: [],
  resolvedValues: {},
  lifecycle: 'alive',
  deleted: false,
  activeVersionId: null,
  activeVersionStatus: 'none',
};

const OWNER_EXPENSE_PROJECTION = {
  registers: {
    'expense/e1/revision': {
      status: 'resolved',
      value: { id: 'e1', payerId: 'm-owner', amountCents: 100 },
    },
  },
} satisfies RegisterAuthorizationProjection;

describe('服务端寄存器授权与冲突可解决性一致性', () => {
  const roles: readonly MemberRole[] = ['owner', 'admin', 'participant'];
  const registers: readonly string[] = [
    'plan/title',
    'plan/lifecycle',
    'plan/notes',
    'member/m2/profile',
    'member/m2/role',
    'member/m2/lifecycle',
    'itineraryVersion/v1/content',
    'itineraryVersion/v1/lifecycle',
    'expense/e1/revision',
    'expense/e1/lifecycle',
    'expense/e2/revision',
    'attachment/att1/meta',
    'attachment/att1/lifecycle',
    'unknown/reg',
  ];

  it('列表可解决性与写入授权逐项一致', () => {
    for (const role of roles) {
      for (const register of registers) {
        const projection =
          register.startsWith('expense/e1') || register.startsWith('attachment/')
            ? OWNER_EXPENSE_PROJECTION
            : EMPTY_PROJECTION;
        const direct = authorizeRegisterWriteForRole({
          role,
          actorMemberId: 'm-actor',
          register,
          projection,
        });
        const resolve = canResolveRegisterAsRole({
          role,
          actorMemberId: 'm-actor',
          register,
          projection,
        });
        expect(resolve, `${role} ${register}`).toEqual(direct);

        let thrown: unknown = null;
        try {
          authorizeRegisterWrite(
            'plan-auth',
            role,
            'm-actor',
            projection as unknown as PlanProjection,
            [],
            register,
            undefined,
          );
        } catch (error) {
          thrown = error;
        }
        expect(thrown === null, `${role} ${register}`).toBe(direct.allowed);
        if (!direct.allowed) {
          expect(thrown).toBeInstanceOf(AppError);
          const appError = thrown as AppError;
          expect(appError.status).toBe(403);
          expect(appError.code).toBe('FORBIDDEN');
        }
      }
    }
  });

  it('把归属与拥有者迁移拒绝原因写入错误详情', () => {
    expect(() =>
      authorizeRegisterWrite(
        'plan-auth',
        'participant',
        'm-actor',
        OWNER_EXPENSE_PROJECTION as unknown as PlanProjection,
        [],
        'expense/e1/revision',
        { id: 'e1', payerId: 'm-actor', amountCents: 200 },
      ),
    ).toThrowError(AppError);
    try {
      authorizeRegisterWrite(
        'plan-auth',
        'admin',
        'm-actor',
        EMPTY_PROJECTION,
        [],
        'member/m2/role',
        'owner',
      );
    } catch (error) {
      const appError = error as AppError;
      expect(appError.details.reason).toBe('owner_role_forbidden');
      expect(appError.details.register).toBe('member/m2/role');
    }

    const ownExpense = canResolveRegisterAsRole({
      role: 'participant',
      actorMemberId: 'm-owner',
      register: 'expense/e1/revision',
      projection: OWNER_EXPENSE_PROJECTION,
    });
    expect(ownExpense.allowed).toBe(true);
  });
});
