import { describe, expect, it } from 'vitest';

import {
  describePlanSyncRouteAccess,
  getPlanSyncRouteAccess,
  PLAN_SYNC_DECISION_LABELS,
  PLAN_SYNC_KIND_LABELS,
  PLAN_SYNC_ROUTE_LABELS,
  PLAN_SYNC_ROUTE_MATRIX,
  requiresPlanSyncCommandLayer,
  type PlanSyncKind,
  type PlanSyncRoute,
} from '../../src/sync/planSyncMatrix.js';

const KINDS: readonly PlanSyncKind[] = ['local', 'bound'];

describe('计划类型 × 同步路由访问矩阵', () => {
  it('未绑定本地计划允许本地读写与临时生成，不适用在线协作', () => {
    expect(getPlanSyncRouteAccess('localCoreReadWrite', 'local')).toMatchObject({ decision: 'allowed' });
    expect(getPlanSyncRouteAccess('onlineCollaborationInvite', 'local')).toMatchObject({
      decision: 'not_applicable',
    });
    expect(getPlanSyncRouteAccess('fieldGroupWrite', 'local')).toMatchObject({ decision: 'allowed' });
    expect(getPlanSyncRouteAccess('temporaryDraftAiGeneration', 'local')).toMatchObject({
      decision: 'allowed',
    });
    const purge = getPlanSyncRouteAccess('planPurge', 'local');
    expect(purge.decision).toBe('allowed');
    expect(purge.note).toContain('本地');
  });

  it('已绑定计划继续允许协作邀请、成员变更与公开分享', () => {
    for (const route of [
      'onlineCollaborationInvite',
      'accountMemberChange',
      'publicShareCreate',
    ] as const) {
      const access = getPlanSyncRouteAccess(route, 'bound');
      expect(access.decision).toBe('allowed');
      expect(access.code).toBeUndefined();
      expect(access.note).toBeTruthy();
    }
    const invite = getPlanSyncRouteAccess('onlineCollaborationInvite', 'bound');
    expect(invite.note).toContain('邀请');
    const share = getPlanSyncRouteAccess('publicShareCreate', 'bound');
    expect(share.note).toContain('分享');
  });

  it('已绑定计划的所有权转移由在线服务端执行计划库迁移', () => {
    const access = getPlanSyncRouteAccess('ownershipTransfer', 'bound');
    expect(access.decision).toBe('online_only');
    expect(access.code).toBeUndefined();
    expect(access.requiresBaseline).toBeUndefined();
    expect(access.note).toMatch(/迁移/);
    expect(access.note).toContain('epoch');
  });

  it('已绑定计划的 MCP 与平台 AI 正式写回仅支持读取与命令写回', () => {
    const access = getPlanSyncRouteAccess('mcpPlatformAiFormalWrite', 'bound');
    expect(access.decision).toBe('command_only');
    expect(access.code).toBeUndefined();
    expect(access.requiresBaseline).toBe(false);
    expect(access.note).toContain('version.create');
    expect(access.note).toContain('draft.adopt');
    expect(access.note).toContain('base_revision_id');
    expect(access.note).toContain('expected_active_version_id');
    expect(requiresPlanSyncCommandLayer('mcpPlatformAiFormalWrite', 'bound')).toBe(true);
  });

  it('已绑定计划的实体写入只走命令层并要求基线令牌', () => {
    for (const route of [
      'fieldGroupWrite',
      'anonymousMemberWrite',
      'itineraryVersionWrite',
      'expenseWrite',
      'attachmentWrite',
      'draftAiAdoption',
    ] as const) {
      const access = getPlanSyncRouteAccess(route, 'bound');
      expect(access).toMatchObject({ decision: 'command_only', requiresBaseline: true });
      expect(requiresPlanSyncCommandLayer(route, 'bound')).toBe(true);
    }
    const draft = getPlanSyncRouteAccess('temporaryDraftAiGeneration', 'bound');
    expect(draft.decision).toBe('allowed');
    expect(requiresPlanSyncCommandLayer('temporaryDraftAiGeneration', 'bound')).toBe(false);
    expect(getPlanSyncRouteAccess('localCoreReadWrite', 'bound')).toMatchObject({ decision: 'allowed' });
    expect(getPlanSyncRouteAccess('projectionRead', 'bound')).toMatchObject({ decision: 'allowed' });
    const purge = getPlanSyncRouteAccess('planPurge', 'bound');
    expect(purge.decision).toBe('online_only');
    expect(purge.note).toContain('owner');
  });

  it('矩阵覆盖全部路由与计划类型，标签完整', () => {
    const routes = Object.keys(PLAN_SYNC_ROUTE_MATRIX) as PlanSyncRoute[];
    expect(routes.length).toBe(Object.keys(PLAN_SYNC_ROUTE_LABELS).length);
    for (const route of routes) {
      expect(PLAN_SYNC_ROUTE_LABELS[route]).toBeTruthy();
      for (const kind of KINDS) {
        const access = getPlanSyncRouteAccess(route, kind);
        expect(PLAN_SYNC_DECISION_LABELS[access.decision]).toBeTruthy();
        expect(describePlanSyncRouteAccess(route, kind).length).toBeGreaterThan(0);
        if (kind !== 'bound') expect(access.code).toBeUndefined();
      }
    }
  });

  it('计划类型标签区分未绑定与已同步计划', () => {
    expect(Object.keys(PLAN_SYNC_KIND_LABELS).sort()).toEqual(['bound', 'local']);
    expect(PLAN_SYNC_KIND_LABELS.local).toContain('未绑定');
    expect(PLAN_SYNC_KIND_LABELS.bound).toContain('已同步计划');
  });
});
