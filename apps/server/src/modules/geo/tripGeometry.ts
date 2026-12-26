/**
 * 服务端行程坐标解析辅助：统一调用核心 `prepareStoredTripWithGeometry`，
 * 并把出发地坐标按计划持久化到 `plans.origin_coords_json`（不原地改历史版本）。
 *
 * 未绑定计划直接写计划行并同步 `search_text`；已绑定计划走同步命令层
 * `plan.update` 写 `plan/originCoords` 寄存器，由投影物化回旧表，避免绕过命令层造成
 * revision 漂移或后续同步物化覆盖坐标。
 */
import {
  normalizeTripCoords,
  prepareStoredTripWithGeometry,
  type MemberRole,
  type PlaceGeocoderPort,
  type StoredTripWithGeometryResult,
  type TripCoords,
} from '@tripatlas/core';
import { planRegisterPath } from '@tripatlas/sync';

import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../logger.js';
import { isPlanBound } from '../../middleware/boundPlanGuard.js';
import type { MemberRepository } from '../members/repository.js';
import { executeBoundCommand, type BoundCommandActor } from '../syncLibrary/commandRunner.js';

export interface GeometryServiceDeps {
  db?: Database;
  logger?: Logger;
  members?: Pick<MemberRepository, 'findByPlanAndUser'>;
  plans: { updateOriginCoords(planId: string, coords: { lat: number; lng: number; crs: 'gcj02'; precision?: 'exact' | 'approximate' } | null): Promise<void> };
  /** 可插拔地理编码器；离线/未配置为 null（显式坐标仍保留）。 */
  placeGeocoder?: PlaceGeocoderPort | null;
  /** 与配置 GEOCODING_MIN_CONFIDENCE 对齐；缺省由核心用 0.8。 */
  geocodingMinConfidence?: number;
}

/** 持久化出发地坐标时的操作者上下文。 */
export interface OriginCoordsActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

export interface ResolveTripGeometryForPlanOptions {
  trustExistingCoords?: boolean;
  /** 是否把模型坐标作为可用坐标保留并标 source:'ai'。 */
  modelCoords?: boolean;
  /** 仅对指定地点 key 调用地理编码；缺省处理全部地点。 */
  onlyPlaceKeys?: readonly string[];
  /** 是否重新解析非 manual/import 的近似坐标。 */
  reResolveApproximate?: boolean;
  /** 是否解析出发地坐标；默认 true。 */
  resolveOrigin?: boolean;
  /** 是否重新解析已近似出发地坐标。 */
  reResolveOrigin?: boolean;
  signal?: AbortSignal;
}

/** plan 可以是 PlanRow（origin_coords_json）或内存 Plan（origin_coords）。 */
function existingOriginCoords(plan: unknown): ReturnType<typeof normalizeTripCoords> {
  if (!plan || typeof plan !== 'object') return null;
  const record = plan as Record<string, unknown>;
  if (record['origin_coords'] !== undefined) return normalizeTripCoords(record['origin_coords']);
  if (typeof record['origin_coords_json'] === 'string' && record['origin_coords_json'].trim()) {
    try {
      return normalizeTripCoords(JSON.parse(record['origin_coords_json']) as unknown);
    } catch {
      return null;
    }
  }
  return null;
}

export async function prepareTripWithPlanGeometry(
  deps: GeometryServiceDeps,
  plan: unknown,
  rawTrip: unknown,
  options: ResolveTripGeometryForPlanOptions = {},
): Promise<StoredTripWithGeometryResult> {
  return prepareStoredTripWithGeometry(rawTrip, plan, {
    geocoder: deps.placeGeocoder ?? null,
    trustExistingCoords: options.trustExistingCoords ?? true,
    ...(options.modelCoords !== undefined ? { modelCoords: options.modelCoords } : {}),
    ...(options.onlyPlaceKeys ? { onlyPlaceKeys: options.onlyPlaceKeys } : {}),
    ...(options.reResolveApproximate !== undefined ? { reResolveApproximate: options.reResolveApproximate } : {}),
    ...(options.resolveOrigin !== undefined ? { resolveOrigin: options.resolveOrigin } : {}),
    ...(options.reResolveOrigin !== undefined ? { reResolveOrigin: options.reResolveOrigin } : {}),
    ...(deps.geocodingMinConfidence !== undefined ? { minConfidence: deps.geocodingMinConfidence } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/** 解析已绑定计划内当前账号对应的有效成员（仓储可用时优先复用仓储）。 */
async function resolveBoundMember(
  deps: Pick<GeometryServiceDeps, 'db' | 'members'>,
  planId: string,
  userId: string,
): Promise<{ memberId: string; role: MemberRole } | undefined> {
  if (deps.members) {
    const member = await deps.members.findByPlanAndUser(planId, userId);
    return member ? { memberId: member.member_id, role: member.role as MemberRole } : undefined;
  }
  if (!deps.db) return undefined;
  const { rows } = await deps.db.query<{ member_id: string; role: string }>(
    `SELECT m.member_id AS member_id, m.role AS role
       FROM plan_members m
       JOIN plan_member_accounts a
         ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ? AND a.user_id = ? AND m.status = 'active'
      LIMIT 1`,
    [planId, userId],
  );
  const row = rows[0];
  if (!row) return undefined;
  return { memberId: String(row.member_id), role: String(row.role) as MemberRole };
}

/**
 * 在调用方事务内持久化本次解析到的出发地坐标（与写入草稿/版本同事务，失败一起回滚）。
 * 已有相同坐标时不写库、不递增 revision。
 *
 * 已绑定计划不直接更新 `plans` 表：通过命令层 `plan.update` 写入 `plan/originCoords`
 * 寄存器并物化投影，保证 revision、寄存器与投影列一致；未绑定计划直接更新计划行。
 */
export async function persistPreparedOriginCoords(
  deps: Pick<GeometryServiceDeps, 'plans' | 'db' | 'logger' | 'members'>,
  plan: unknown,
  coords: TripCoords | null,
  actor?: OriginCoordsActor,
): Promise<void> {
  if (!coords) return;
  const planId = plan && typeof plan === 'object' ? (plan as { id?: unknown }).id : undefined;
  if (typeof planId !== 'string') return;
  const previous = existingOriginCoords(plan);
  const changed =
    !previous ||
    previous.lat !== coords.lat ||
    previous.lng !== coords.lng ||
    (previous.precision ?? 'exact') !== (coords.precision ?? 'exact');
  if (!changed) return;
  const payload = {
    lat: coords.lat,
    lng: coords.lng,
    crs: 'gcj02' as const,
    ...(coords.precision !== undefined ? { precision: coords.precision } : {}),
  };
  if (deps.db && (await isPlanBound(deps.db, planId))) {
    if (!deps.logger) {
      throw new Error('已绑定计划更新出发地坐标需要日志器');
    }
    if (!actor) {
      throw new Error('已绑定计划更新出发地坐标需要操作者上下文');
    }
    const member = await resolveBoundMember(deps, planId, actor.userId);
    if (!member) {
      throw AppError.forbidden(
        { reason: 'bound_plan_member_required', plan_id: planId },
        '你不是该计划的有效成员',
      );
    }
    const commandActor: BoundCommandActor = {
      userId: actor.userId,
      actorMemberId: member.memberId,
      memberRole: member.role,
      platformRole: actor.platformRole,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    };
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'plan.update',
        actor: commandActor,
        idempotencyKey: null,
        baseline: { skip: true },
      },
      () => ({
        writes: [{ register: planRegisterPath('originCoords'), value: payload }],
        result: { origin_coords: payload },
        auditAfter: { origin_coords: payload },
      }),
    );
    return;
  }
  await deps.plans.updateOriginCoords(planId, payload);
}
