/**
 * 已绑定计划的实体数量配额守卫。
 *
 * 计数直接从合并引擎投影的寄存器派生，避免依赖可能滞后的旧表物化结果；
 * 命令层在生成操作前调用 `assertEntityCapacity`，同步推送在应用操作后调用
 * `assertProjectedEntityLimits`，超限时回滚当前事务并返回可恢复错误。
 */

import { collectProjectedMembers, getProjectedRegister, type PlanProjection } from '@tripatlas/sync';

import { AppError } from '../../lib/errors.js';

export type EntityLimitKind = 'member' | 'version' | 'expense';

export interface ProjectionEntityCounts {
  members: number;
  versions: number;
  expenses: number;
}

export interface EntityLimitConfig {
  syncMaxMembersPerPlan: number;
  syncMaxVersionsPerPlan: number;
  syncMaxExpensesPerPlan: number;
}

const ENTITY_LABEL: Readonly<Record<EntityLimitKind, string>> = {
  member: '成员',
  version: '行程版本',
  expense: '账单',
};

function lifecycleDeleted(projection: PlanProjection, path: string): boolean {
  const lifecycle = getProjectedRegister(projection, path);
  if (lifecycle.status !== 'resolved') return false;
  const value = lifecycle.value;
  return Boolean(value && typeof value === 'object' && (value as Record<string, unknown>)['deleted'] === true);
}

export function countProjectionEntities(projection: PlanProjection): ProjectionEntityCounts {
  const members = collectProjectedMembers(projection).filter(
    (member) => member.status === 'active' || member.status === 'conflict',
  ).length;

  let versions = 0;
  let expenses = 0;
  for (const register of Object.keys(projection.registers).sort()) {
    const versionMatch = /^itineraryVersion\/([^/]+)\/content$/.exec(register);
    if (versionMatch) {
      const content = getProjectedRegister(projection, register);
      if (content.status !== 'resolved') continue;
      if (!lifecycleDeleted(projection, `itineraryVersion/${versionMatch[1]}/lifecycle`)) versions += 1;
      continue;
    }
    const expenseMatch = /^expense\/([^/]+)\/revision$/.exec(register);
    if (expenseMatch) {
      const revision = getProjectedRegister(projection, register);
      if (revision.status !== 'resolved') continue;
      if (!lifecycleDeleted(projection, `expense/${expenseMatch[1]}/lifecycle`)) expenses += 1;
    }
  }
  return { members, versions, expenses };
}

function readCount(counts: ProjectionEntityCounts, entity: EntityLimitKind): number {
  if (entity === 'member') return counts.members;
  if (entity === 'version') return counts.versions;
  return counts.expenses;
}

function readLimit(config: EntityLimitConfig, entity: EntityLimitKind): number {
  if (entity === 'member') return config.syncMaxMembersPerPlan;
  if (entity === 'version') return config.syncMaxVersionsPerPlan;
  return config.syncMaxExpensesPerPlan;
}

function throwEntityLimit(entity: EntityLimitKind, current: number, limit: number): never {
  throw new AppError(
    409,
    'SYNC_QUOTA_EXCEEDED',
    { reason: 'entity_limit_reached', entity, current, limit },
    `计划${ENTITY_LABEL[entity]}数量已达同步配额上限`,
  );
}

/** 命令层预检：当前数量已达上限时拒绝新增实体。 */
export function assertEntityCapacity(
  projection: PlanProjection,
  config: EntityLimitConfig,
  entity: EntityLimitKind,
): void {
  const current = readCount(countProjectionEntities(projection), entity);
  const limit = readLimit(config, entity);
  if (current >= limit) throwEntityLimit(entity, current, limit);
}

/** 同步应用后校验：合并结果超过上限时拒绝并回滚。 */
export function assertProjectedEntityLimits(
  projection: PlanProjection,
  config: EntityLimitConfig,
): void {
  const counts = countProjectionEntities(projection);
  for (const entity of ['member', 'version', 'expense'] as const) {
    const current = readCount(counts, entity);
    const limit = readLimit(config, entity);
    if (current > limit) throwEntityLimit(entity, current, limit);
  }
}
