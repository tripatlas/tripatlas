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
} from '../../src/sync/planSyncMatrix';

const KINDS: readonly PlanSyncKind[] = ['local', 'onlineOnly', 'bound'];

describe('计划类型 × 路由 × 能力矩阵', () => {
  it('未绑定本地计划允许本地读写与临时生成，不适用在线协作', () => {
    expect(getPlanSyncRouteAccess('localCoreReadWrite', 'local').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('onlineCollaborationInvite', 'local').decision).toBe('not_applicable');
    expect(getPlanSyncRouteAccess('fieldGroupWrite', 'local').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('temporaryDraftAiGeneration', 'local').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('planPurge', 'local').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('planPurge', 'local').note).toContain('本地');
  });

  it('未入同步库的在线计划保持现有协作与分享行为', () => {
    for (const route of [
      'onlineCollaborationInvite',
      'accountMemberChange',
      'ownershipTransfer',
      'publicShareCreate',
      'fieldGroupWrite',
      'anonymousMemberWrite',
      'itineraryVersionWrite',
      'expenseWrite',
      'attachmentWrite',
      'draftAiAdoption',
      'mcpPlatformAiFormalWrite',
      'planPurge',
      'projectionRead',
    ] as const) {
      expect(getPlanSyncRouteAccess(route, 'onlineOnly').decision, route).toBe('existing_behavior');
    }
    expect(getPlanSyncRouteAccess('localCoreReadWrite', 'onlineOnly').decision).toBe('not_applicable');
  });

  it('已绑定计划拒绝邀请、账号成员变更与公开分享', () => {
    for (const route of [
      'onlineCollaborationInvite',
      'accountMemberChange',
      'publicShareCreate',
    ] as const) {
      const access = getPlanSyncRouteAccess(route, 'bound');
      expect(access.decision, route).toBe('denied');
      expect(access.code, route).toBe('PLAN_BOUND_COMMAND_ONLY');
    }
    expect(getPlanSyncRouteAccess('onlineCollaborationInvite', 'bound').note).toContain('邀请');
  });

  it('已绑定计划的所有权转移由在线服务端执行计划库迁移', () => {
    const access = getPlanSyncRouteAccess('ownershipTransfer', 'bound');
    expect(access.decision).toBe('online_only');
    expect(access.code).toBeUndefined();
    expect(access.requiresBaseline).toBeUndefined();
    expect(access.note).toContain('迁移');
    expect(access.note).toContain('epoch');
    expect(access.note).toContain('审计');
  });

  it('已绑定计划的 MCP 与平台 AI 正式写回仅支持读取与命令写回', () => {
    const access = getPlanSyncRouteAccess('mcpPlatformAiFormalWrite', 'bound');
    expect(access.decision).toBe('command_only');
    expect(access.requiresBaseline).toBeUndefined();
    expect(access.code).toBeUndefined();
    expect(access.note).toContain('version.create');
    expect(access.note).toContain('draft.adopt');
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
      expect(access.decision, route).toBe('command_only');
      expect(access.requiresBaseline, route).toBe(true);
      expect(requiresPlanSyncCommandLayer(route, 'bound')).toBe(true);
    }
    expect(requiresPlanSyncCommandLayer('temporaryDraftAiGeneration', 'bound')).toBe(false);
    expect(getPlanSyncRouteAccess('temporaryDraftAiGeneration', 'bound').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('localCoreReadWrite', 'bound').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('projectionRead', 'bound').decision).toBe('allowed');
    expect(getPlanSyncRouteAccess('planPurge', 'bound').decision).toBe('online_only');
    expect(getPlanSyncRouteAccess('planPurge', 'bound').note).toContain('owner');
  });

  it('矩阵覆盖全部路由与计划类型，标签完整', () => {
    const routes = Object.keys(PLAN_SYNC_ROUTE_MATRIX) as PlanSyncRoute[];
    expect(routes.length).toBe(Object.keys(PLAN_SYNC_ROUTE_LABELS).length);
    for (const route of routes) {
      expect(PLAN_SYNC_ROUTE_LABELS[route]).toBeTruthy();
      for (const kind of KINDS) {
        const access = PLAN_SYNC_ROUTE_MATRIX[route][kind];
        expect(access.decision in PLAN_SYNC_DECISION_LABELS, `${route}/${kind}`).toBe(true);
        const description = describePlanSyncRouteAccess(route, kind);
        expect(description.length).toBeGreaterThan(0);
        if (kind !== 'bound') {
          // 非已绑定计划不返回已绑定计划的专属错误码
          expect(access.code).toBeUndefined();
        }
      }
    }
  });

  it('计划类型标签区分未绑定、在线专用与已同步计划', () => {
    expect(PLAN_SYNC_KIND_LABELS.local).toContain('未绑定');
    expect(PLAN_SYNC_KIND_LABELS.onlineOnly).toContain('在线专用');
    expect(PLAN_SYNC_KIND_LABELS.bound).toContain('已同步计划');
  });
});
