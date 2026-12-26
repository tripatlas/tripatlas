/**
 * 行程语义校验（编译器之前）。
 * 关注「跨字段一致性」：v2 的 validate 只查引用与枚举，这里把住宿/交通链/预算的语义
 * 变成结构化检查项，blocking 项交给上层做一次带 issue 的修复重试。
 */
import {
  TRIP_BUDGET_CATEGORIES,
  TRIP_MEAL_SLOTS,
  TRIP_MOVE_MODES,
  TRIP_PLACE_TYPES,
  TRIP_REMINDER_CATEGORIES,
  TRIP_SLOTS,
  TRIP_STEP_ID_PATTERN,
  type TripBasis,
  type TripCoords,
  type TripCoordsSource,
  type TripPlace,
} from './types.js';
import { normalizePlaceCrs } from '../geo/crs.js';
import { sanitizeHttpUrl } from '../format/index.js';

export interface TripIssue {
  severity: 'blocking' | 'warn';
  code: string;
  /** 字段路径（如 days[1].night.area）。 */
  path: string;
  message: string;
}

export interface TripPlanContext {
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  days: number;
  travelers?: number;
  budget_min_yuan?: number | null;
  budget_max_yuan?: number | null;
  /** 计划出发地坐标（地理编码/离线行政区中心解析后按计划持久化）。 */
  origin_coords?: TripCoords | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

const PLACEHOLDER_PATTERN = /示例|自行预订|自行比价|附近酒店|酒店（第二晚）|待定酒店|某某酒店/;
const CLOCK_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const REGION_ADMIN_SUFFIX = /(?:特别行政区|自治区|自治州|自治县|自治旗|省|市|区|县|盟|旗|地区)$/;

function clockMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = CLOCK_TIME_RE.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** 去空白并去掉行政区划后缀，用于出发地/目的地名称匹配。 */
function normalizeRegionName(value: string): string {
  let normalized = value.replace(/\s+/g, '').trim();
  while (REGION_ADMIN_SUFFIX.test(normalized) && normalized.length > 2) {
    const next = normalized.replace(REGION_ADMIN_SUFFIX, '');
    if (next === normalized) break;
    normalized = next;
  }
  return normalized;
}

function regionNamesMatch(left: string, right: string): boolean {
  const a = normalizeRegionName(left);
  const b = normalizeRegionName(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function coordsNearOrigin(
  place: Record<string, unknown> | null,
  originCoords: TripCoords | null | undefined,
): boolean {
  const origin = originCoords ? normalizeTripCoords(originCoords) : null;
  if (!origin || !place) return false;
  const coords = normalizeTripCoords(place['coords']);
  if (!coords) return false;
  const rad = Math.PI / 180;
  const dLat = (coords.lat - origin.lat) * rad;
  const dLng = (coords.lng - origin.lng) * rad;
  const lat1 = origin.lat * rad;
  const lat2 = coords.lat * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  const distanceKm = 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  return distanceKm <= 30;
}

/** 合法的 24 小时制时刻（HH:MM）。 */
export function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && CLOCK_TIME_RE.test(value);
}

const COORD_SOURCES: readonly TripCoordsSource[] = ['manual', 'provider', 'offline_admin', 'import', 'ai'];

/** 归一坐标 CRS 标记：支持 gcj02 / wgs84 / bd09 及 WGS-84 / BD-09 等常见写法；其余返回 null。 */
export function normalizeCoordsCrs(value: unknown): 'gcj02' | 'wgs84' | 'bd09' | null {
  if (value === undefined || value === null) return 'gcj02';
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (cleaned === 'gcj02') return 'gcj02';
  if (cleaned === 'wgs84') return 'wgs84';
  if (cleaned === 'bd09') return 'bd09';
  return null;
}

/**
 * 归一可选坐标：校验范围/格式，并一次性把 WGS-84 / BD-09 纠偏为 GCJ-02。
 * 非法输入返回 null。`defaultSource` 用于新写入来源（如手动补点默认 manual、模型坐标默认 ai）；
 * 原始对象显式带合法 source 时优先保留。
 * precision 缺省时 source 为 ai 视为 approximate，其余视为 exact。
 */
export function normalizeTripCoords(raw: unknown, defaultSource?: TripCoordsSource): TripCoords | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const lat = record['lat'];
  const lng = record['lng'];
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  const crs = normalizeCoordsCrs(record['crs']);
  if (!crs) return null;
  const rawPrecision = record['precision'];
  if (rawPrecision !== undefined && rawPrecision !== 'exact' && rawPrecision !== 'approximate') return null;
  const rawSource = record['source'];
  let source: TripCoordsSource | undefined = defaultSource;
  if (rawSource !== undefined) {
    if (typeof rawSource !== 'string' || !(COORD_SOURCES as readonly string[]).includes(rawSource)) return null;
    source = rawSource as TripCoordsSource;
  }
  const precision = rawPrecision === 'approximate' || rawPrecision === 'exact'
    ? rawPrecision
    : source === 'ai'
      ? 'approximate'
      : 'exact';
  const normalized = normalizePlaceCrs({ lat, lng, crs });
  return {
    lat: normalized.lat,
    lng: normalized.lng,
    crs: 'gcj02',
    precision,
    ...(source ? { source } : {}),
  };
}

function validateCost(
  raw: unknown,
  path: string,
  issues: TripIssue[],
  options: { allowOptional?: boolean } = {},
): { low: number; high: number } | null {
  const cost = asRecord(raw);
  if (!cost) {
    issues.push({ severity: 'blocking', code: 'TRIP_COST_INVALID', path, message: '费用必须是 {low, high} 对象' });
    return null;
  }
  let ok = true;
  if (!isNonNegInt(cost['low']) || !isNonNegInt(cost['high'])) {
    issues.push({
      severity: 'blocking',
      code: 'TRIP_COST_INVALID',
      path,
      message: '费用 low/high 必须是非负整数（元）',
    });
    ok = false;
  } else if ((cost['low'] as number) > (cost['high'] as number)) {
    issues.push({ severity: 'blocking', code: 'TRIP_COST_INVALID', path, message: '费用 low 不能大于 high' });
    ok = false;
  }
  if (cost['basis'] !== undefined && cost['basis'] !== 'per_person' && cost['basis'] !== 'per_group') {
    issues.push({
      severity: 'blocking',
      code: 'TRIP_COST_INVALID',
      path: `${path}.basis`,
      message: 'basis 只能是 per_person 或 per_group',
    });
    ok = false;
  }
  if (options.allowOptional && cost['optional'] !== undefined && typeof cost['optional'] !== 'boolean') {
    issues.push({ severity: 'warn', code: 'TRIP_COST_INVALID', path: `${path}.optional`, message: 'optional 应为布尔值' });
  }
  return ok ? { low: cost['low'] as number, high: cost['high'] as number } : null;
}

function resolveBasis(raw: unknown, fallback: TripBasis): number {
  if (raw === 'per_person') return 1;
  if (raw === 'per_group') return 0;
  return fallback === 'per_person' ? 1 : 0;
}

/**
 * 校验 v1；返回 blocking 与 warn 列表。无 blocking 才可编译。
 */
export function validateTrip(
  trip: unknown,
  plan: TripPlanContext,
  options: { expectedDays?: number } = {},
): TripIssue[] {
  const issues: TripIssue[] = [];
  const root = asRecord(trip);
  if (!root) {
    return [{ severity: 'blocking', code: 'TRIP_NOT_OBJECT', path: '/', message: '行程必须是 JSON 对象' }];
  }
  if (root['v'] !== 1) {
    issues.push({ severity: 'blocking', code: 'TRIP_VERSION', path: 'v', message: '行程版本必须为 v: 1' });
  }
  if (typeof root['title'] !== 'string' || !root['title'].trim()) {
    issues.push({ severity: 'blocking', code: 'TRIP_TITLE', path: 'title', message: '缺少行程标题' });
  }
  const placesRaw = asRecord(root['places']);
  if (!placesRaw) {
    issues.push({ severity: 'blocking', code: 'TRIP_PLACES', path: 'places', message: 'places 必须是地点对象字典' });
    return issues;
  }
  const placeIds = Object.keys(placesRaw);
  if (placeIds.length === 0) {
    issues.push({ severity: 'blocking', code: 'TRIP_PLACES_EMPTY', path: 'places', message: '至少需要一个地点' });
  }
  if (placeIds.length > 300) {
    issues.push({ severity: 'blocking', code: 'TRIP_PLACES_TOO_MANY', path: 'places', message: '地点数量超过 300 上限' });
  }

  // 逐地点类型预扫，供夜间住地/酒店类型检查
  const placeType = new Map<string, string>();
  const placeName = new Map<string, string>();
  for (const id of placeIds) {
    const path = `places.${id}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
      issues.push({
        severity: 'blocking',
        code: 'TRIP_PLACE_ID',
        path,
        message: `地点 id「${id}」只能由字母、数字、下划线、连字符组成（≤64 字符）`,
      });
    }
    const place = asRecord(placesRaw[id]);
    if (!place) {
      issues.push({ severity: 'blocking', code: 'TRIP_PLACE_INVALID', path, message: '地点必须是对象' });
      continue;
    }
    if (typeof place['name'] !== 'string' || !place['name'].trim()) {
      issues.push({ severity: 'blocking', code: 'TRIP_PLACE_NAME', path: `${path}.name`, message: '地点缺少名称' });
    } else {
      placeName.set(id, place['name'].trim());
    }
    const type = place['type'];
    if (typeof type !== 'string' || !(TRIP_PLACE_TYPES as readonly string[]).includes(type)) {
      issues.push({
        severity: 'blocking',
        code: 'TRIP_PLACE_TYPE',
        path: `${path}.type`,
        message: `地点类型不合法：${String(type ?? '')}（允许 ${TRIP_PLACE_TYPES.join('/')}）`,
      });
    } else {
      placeType.set(id, type);
    }
    if (place['ticket'] !== undefined) validateCost(place['ticket'], `${path}.ticket`, issues, { allowOptional: true });
    const rawCoords = place['coords'];
    if (rawCoords !== undefined) {
      const coords = asRecord(rawCoords);
      if (!coords) {
        issues.push({
          severity: 'blocking',
          code: 'TRIP_PLACE_COORDS',
          path: `${path}.coords`,
          message: '地点坐标必须是包含 lat / lng 的对象',
        });
      } else {
        const lat = coords['lat'];
        const lng = coords['lng'];
        if (
          typeof lat !== 'number' ||
          !Number.isFinite(lat) ||
          lat < -90 ||
          lat > 90 ||
          typeof lng !== 'number' ||
          !Number.isFinite(lng) ||
          lng < -180 ||
          lng > 180
        ) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_PLACE_COORDS',
            path: `${path}.coords`,
            message: '坐标 lat/lng 必须是合法数值（lat -90–90，lng -180–180）',
          });
        }
        if (coords['crs'] !== undefined && normalizeCoordsCrs(coords['crs']) === null) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_PLACE_COORDS',
            path: `${path}.coords.crs`,
            message: 'coords.crs 只能是 gcj02 / wgs84 / bd09',
          });
        }
        const precision = coords['precision'];
        if (precision !== undefined && precision !== 'exact' && precision !== 'approximate') {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_PLACE_COORDS',
            path: `${path}.coords.precision`,
            message: 'coords.precision 只能是 exact 或 approximate',
          });
        }
        const source = coords['source'];
        if (
          source !== undefined &&
          (typeof source !== 'string' || !(COORD_SOURCES as readonly string[]).includes(source))
        ) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_PLACE_COORDS',
            path: `${path}.coords.source`,
            message: 'coords.source 只能是 manual / provider / offline_admin / import / ai',
          });
        }
      }
    }
    const rating = place['rating'];
    if (rating !== undefined) {
      if (!asRecord(rating)) {
        issues.push({ severity: 'blocking', code: 'TRIP_RATING', path: `${path}.rating`, message: 'rating 必须是对象' });
      } else {
        const r = rating as Record<string, unknown>;
        if (r['verdict'] !== undefined && !['必去', '值得去', '可跳过'].includes(String(r['verdict']))) {
          issues.push({ severity: 'blocking', code: 'TRIP_RATING', path: `${path}.rating.verdict`, message: 'verdict 不合法' });
        }
      }
    }
    if (type === 'hotel' && typeof place['name'] === 'string' && PLACEHOLDER_PATTERN.test(place['name'])) {
      issues.push({
        severity: 'blocking',
        code: 'TRIP_PLACEHOLDER_HOTEL',
        path: `${path}.name`,
        message: `酒店名「${place['name']}」是占位名；只写真实有把握的酒店，否则删除该 hotel 地点、只保留片区 night.area`,
      });
    }
    const rawTips = asRecord(place['tips']);
    const guideFields: Array<[string, unknown]> = [
      [`${path}.guide_url`, place['guide_url']],
      [`${path}.tips.guide_url`, rawTips?.['guide_url']],
    ];
    for (const [guidePath, rawGuide] of guideFields) {
      if (rawGuide === undefined || rawGuide === null || rawGuide === '') continue;
      if (sanitizeHttpUrl(rawGuide) === undefined) {
        issues.push({
          severity: 'warn',
          code: 'TRIP_PLACE_GUIDE_URL',
          path: guidePath,
          message: '攻略链接只允许 http/https 地址，非法链接会被丢弃',
        });
      }
    }
  }

  const daysRaw = root['days'];
  if (!Array.isArray(daysRaw)) {
    issues.push({ severity: 'blocking', code: 'TRIP_DAYS', path: 'days', message: 'days 必须是数组' });
    return issues;
  }
  if (daysRaw.length === 0) {
    issues.push({ severity: 'blocking', code: 'TRIP_DAYS_EMPTY', path: 'days', message: '行程至少需要 1 天' });
    return issues;
  }
  // 行程自身天数始终是唯一真源；只有调用方显式给出目标天数（如 AI 生成）时才要求一致。
  if (options.expectedDays !== undefined && daysRaw.length !== options.expectedDays) {
    issues.push({
      severity: 'blocking',
      code: 'TRIP_DAY_COUNT',
      path: 'days',
      message: `行程天数应为 ${String(options.expectedDays)} 天，实际为 ${daysRaw.length} 天`,
    });
  }
  let firstDayHasMove = false;
  let lastDayReturn = false;
  const allTexts: string[] = [];
  const stepIds = new Set<string>();
  let firstDayStepCount = 0;

  for (let d = 0; d < daysRaw.length; d += 1) {
    const day = asRecord(daysRaw[d]);
    const dp = `days[${d}]`;
    const dayNo = d + 1;
    let previousSlotIndex = -1;
    let lastStepTimeMinutes: number | null = null;
    let lastMealTimeMinutes: number | null = null;
    if (!day) {
      issues.push({ severity: 'blocking', code: 'TRIP_DAY_INVALID', path: dp, message: '每日安排必须是对象' });
      continue;
    }
    if (typeof day['title'] !== 'string' || !day['title'].trim()) {
      issues.push({ severity: 'blocking', code: 'TRIP_DAY_TITLE', path: `${dp}.title`, message: '当天标题不能为空' });
    } else {
      allTexts.push(day['title']);
    }
    if (typeof day['note'] === 'string') allTexts.push(day['note']);
    const steps = day['steps'];
    if (!Array.isArray(steps) || steps.length === 0) {
      issues.push({ severity: 'blocking', code: 'TRIP_STEPS', path: `${dp}.steps`, message: '每天至少需要一个步骤' });
    } else {
      for (let s = 0; s < steps.length; s += 1) {
        const step = asRecord(steps[s]);
        const sp = `${dp}.steps[${s}]`;
        if (!step) {
          issues.push({ severity: 'blocking', code: 'TRIP_STEP_INVALID', path: sp, message: '步骤必须是对象' });
          continue;
        }
        const stepId = step['id'];
        if (typeof stepId !== 'string' || !TRIP_STEP_ID_PATTERN.test(stepId)) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_STEP_ID',
            path: `${sp}.id`,
            message: '步骤必须带 id（1–24 位小写字母、数字或短横线，如 d1-1）',
          });
        } else if (stepIds.has(stepId)) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_STEP_ID_DUPLICATE',
            path: `${sp}.id`,
            message: `步骤 id「${stepId}」重复；每个步骤的 id 必须全局唯一且稳定`,
          });
        } else {
          stepIds.add(stepId);
        }
        const placeId = step['place'];
        if (typeof placeId !== 'string' || !(placeId in placesRaw)) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_UNKNOWN_PLACE',
            path: `${sp}.place`,
            message: `第 ${dayNo} 天引用了未定义的地点「${String(placeId ?? '')}」`,
          });
        }
        if (typeof step['do'] !== 'string' || !step['do'].trim()) {
          issues.push({ severity: 'blocking', code: 'TRIP_STEP_DO', path: `${sp}.do`, message: '步骤 do 不能为空' });
        } else {
          allTexts.push(step['do']);
        }
        const rawSlot = step['slot'];
        let effectiveSlotIndex = -1;
        if (rawSlot !== undefined && !(TRIP_SLOTS as readonly string[]).includes(String(rawSlot))) {
          issues.push({ severity: 'blocking', code: 'TRIP_STEP_SLOT', path: `${sp}.slot`, message: 'slot 只能是 morning/afternoon/evening' });
        } else if (Array.isArray(steps)) {
          const inferredSlot =
            typeof rawSlot === 'string'
              ? rawSlot
              : s === 0
                ? 'morning'
                : s === steps.length - 1
                  ? 'evening'
                  : 'afternoon';
          effectiveSlotIndex = (TRIP_SLOTS as readonly string[]).indexOf(inferredSlot);
          if (effectiveSlotIndex < previousSlotIndex) {
            issues.push({
              severity: 'warn',
              code: 'TRIP_STEP_SLOT_ORDER',
              path: `${sp}.slot`,
              message: `第 ${dayNo} 天步骤时段倒退：${String(rawSlot ?? '自动推导')} 出现在更晚时段的步骤之后，请按 morning → afternoon → evening 排列`,
            });
          }
          if (effectiveSlotIndex >= 0) previousSlotIndex = effectiveSlotIndex;
        }
        if (step['start_time'] !== undefined) {
          if (!isClockTime(step['start_time'])) {
            issues.push({
              severity: 'blocking',
              code: 'TRIP_STEP_TIME',
              path: `${sp}.start_time`,
              message: '步骤 start_time 格式应为 HH:MM（24 小时制，如 09:30）',
            });
          } else {
            const minutes = clockMinutes(step['start_time']);
            if (minutes !== null) {
              if (lastStepTimeMinutes !== null && minutes < lastStepTimeMinutes) {
                issues.push({
                  severity: 'warn',
                  code: 'TRIP_TIME_ORDER',
                  path: `${sp}.start_time`,
                  message: `第 ${dayNo} 天步骤 start_time（${step['start_time']}）早于前一步，请按时间顺序排列`,
                });
              }
              lastStepTimeMinutes = minutes;
            }
          }
        }
        const move = step['move'];
        if (move !== undefined) {
          const mp = `${sp}.move`;
          const m = asRecord(move);
          if (!m) {
            issues.push({ severity: 'blocking', code: 'TRIP_MOVE_INVALID', path: mp, message: 'move 必须是对象' });
          } else {
            if (!(TRIP_MOVE_MODES as readonly string[]).includes(String(m['mode']))) {
              issues.push({
                severity: 'blocking',
                code: 'TRIP_MOVE_MODE',
                path: `${mp}.mode`,
                message: `交通方式不合法：${String(m['mode'] ?? '')}（高铁用 rail、景区环保车用 shuttle、索道用 cableway）`,
              });
            }
            if (typeof m['how'] !== 'string' || !m['how'].trim()) {
              issues.push({ severity: 'blocking', code: 'TRIP_MOVE_HOW', path: `${mp}.how`, message: 'move.how 不能为空' });
            } else {
              allTexts.push(m['how']);
            }
            if (m['from'] !== undefined) {
              const fromId = m['from'];
              if (typeof fromId !== 'string' || !fromId.trim() || !(fromId.trim() in placesRaw)) {
                issues.push({
                  severity: 'blocking',
                  code: 'TRIP_MOVE_FROM',
                  path: `${mp}.from`,
                  message: `move.from 必须指向 places 中已有的出发地点 id，当前为「${String(fromId ?? '')}」`,
                });
              }
            }
            if (m['duration_min'] !== undefined && !isPositiveInt(m['duration_min'])) {
              issues.push({ severity: 'blocking', code: 'TRIP_MOVE_DURATION', path: `${mp}.duration_min`, message: 'duration_min 必须是正整数（分钟）' });
            }
            if (m['cost'] !== undefined) validateCost(m['cost'], `${mp}.cost`, issues);
            if (
              m['category'] !== undefined &&
              !(TRIP_BUDGET_CATEGORIES as readonly string[]).includes(String(m['category']))
            ) {
              issues.push({ severity: 'blocking', code: 'TRIP_MOVE_CATEGORY', path: `${mp}.category`, message: '预算类别不合法' });
            }
            if (dayNo === 1) firstDayHasMove = true;
            if (dayNo === daysRaw.length && (m['mode'] === 'air' || m['mode'] === 'rail')) {
              const place = typeof placeId === 'string' ? asRecord(placesRaw[placeId]) : null;
              const targetName = typeof place?.['name'] === 'string' ? place['name'] : '';
              const targetCity = typeof place?.['city'] === 'string' ? place['city'] : '';
              const originKnown = Boolean(plan.origin) && plan.origin !== '出发地';
              if (
                !originKnown ||
                regionNamesMatch(targetCity, plan.origin) ||
                regionNamesMatch(targetName, plan.origin) ||
                coordsNearOrigin(place, plan.origin_coords)
              ) {
                lastDayReturn = true;
              }
            }
          }
        }
      }
      if (dayNo === 1) firstDayStepCount = steps.length;
    }

    const meals = day['meals'];
    if (meals !== undefined) {
      const m = asRecord(meals);
      if (!m) {
        issues.push({ severity: 'blocking', code: 'TRIP_MEALS', path: `${dp}.meals`, message: 'meals 必须是对象' });
      } else {
        for (const [slot, rawMeal] of Object.entries(m)) {
          const mp = `${dp}.meals.${slot}`;
          if (!(TRIP_MEAL_SLOTS as readonly string[]).includes(slot)) {
            issues.push({ severity: 'blocking', code: 'TRIP_MEAL_SLOT', path: mp, message: '餐食时段只能是 breakfast/lunch/dinner' });
            continue;
          }
          const meal = asRecord(rawMeal);
          if (!meal || typeof meal['text'] !== 'string' || !meal['text'].trim()) {
            issues.push({ severity: 'blocking', code: 'TRIP_MEAL_INVALID', path: mp, message: '餐食需要非空 text' });
            continue;
          }
          allTexts.push(meal['text']);
          if (meal['cost'] !== undefined) validateCost(meal['cost'], `${mp}.cost`, issues);
          if (meal['start_time'] !== undefined) {
            if (!isClockTime(meal['start_time'])) {
              issues.push({
                severity: 'blocking',
                code: 'TRIP_MEAL_TIME',
                path: `${mp}.start_time`,
                message: '餐食 start_time 格式应为 HH:MM（24 小时制，如 12:30）',
              });
            } else {
              const minutes = clockMinutes(meal['start_time']);
              if (minutes !== null) {
                if (lastMealTimeMinutes !== null && minutes < lastMealTimeMinutes) {
                  issues.push({
                    severity: 'warn',
                    code: 'TRIP_TIME_ORDER',
                    path: `${mp}.start_time`,
                    message: `第 ${dayNo} 天餐食 start_time（${meal['start_time']}）早于前一餐，请按早餐 → 午餐 → 晚餐顺序填写时间`,
                  });
                }
                lastMealTimeMinutes = minutes;
              }
            }
          }
        }
      }
    }

    const night = day['night'];
    const isLast = dayNo === daysRaw.length;
    if (isLast) {
      if (night !== undefined) {
        issues.push({ severity: 'warn', code: 'TRIP_LAST_DAY_NIGHT', path: `${dp}.night`, message: '最后一天不需要 night（当晚不住宿）' });
      }
    } else if (night === undefined) {
      issues.push({
        severity: 'blocking',
        code: 'TRIP_NIGHT_MISSING',
        path: `${dp}.night`,
        message: `第 ${dayNo} 天不是最后一天，必须给出 night（area + cost），否则住宿晚数对不上`,
      });
    } else {
      const n = asRecord(night);
      const np = `${dp}.night`;
      if (!n) {
        issues.push({ severity: 'blocking', code: 'TRIP_NIGHT_INVALID', path: np, message: 'night 必须是对象' });
      } else {
        const areaId = n['area'];
        if (typeof areaId !== 'string' || !(areaId in placesRaw)) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_NIGHT_AREA',
            path: `${np}.area`,
            message: `night.area 必须指向 places 中已有的片区（area/city/hotel）id，当前为「${String(areaId ?? '')}」`,
          });
        } else {
          const t = placeType.get(areaId);
          if (t && t !== 'area' && t !== 'city' && t !== 'hotel') {
            issues.push({
              severity: 'blocking',
              code: 'TRIP_NIGHT_AREA_TYPE',
              path: `${np}.area`,
              message: `night.area「${placeName.get(areaId) ?? areaId}」类型是 ${t}，应指向 area/city/hotel 类型的片区`,
            });
          }
        }
        const hotelId = n['hotel'];
        if (hotelId !== undefined) {
          if (typeof hotelId !== 'string' || !(hotelId in placesRaw)) {
            issues.push({ severity: 'blocking', code: 'TRIP_NIGHT_HOTEL', path: `${np}.hotel`, message: 'night.hotel 指向不存在的地点' });
          } else if (placeType.get(hotelId) !== 'hotel') {
            issues.push({
              severity: 'blocking',
              code: 'TRIP_NIGHT_HOTEL_TYPE',
              path: `${np}.hotel`,
              message: `night.hotel「${placeName.get(hotelId) ?? hotelId}」必须是 type=hotel 的真实酒店地点`,
            });
          }
        }
        validateCost(n['cost'], `${np}.cost`, issues);
        if (typeof n['reason'] === 'string') allTexts.push(n['reason']);
        if (typeof n['note'] === 'string') allTexts.push(n['note']);
      }
    }
  }

  if (firstDayStepCount > 0 && !firstDayHasMove) {
    issues.push({
      severity: 'warn',
      code: 'TRIP_FIRST_DAY_NO_MOVE',
      path: 'days[0].steps[0].move',
      message: '第 1 天所有步骤都未带 move（从出发地到第一站），缺少城际交通段',
    });
  }
  if (!lastDayReturn) {
    const originLabel = plan.origin || '出发地';
    issues.push({
      severity: 'blocking',
      code: 'TRIP_MISSING_RETURN',
      path: `days[${daysRaw.length - 1}].steps`,
      message: `最后一天缺少返回${originLabel}的城际交通步骤（move.mode 用 air 或 rail，终点地点名称/城市为${originLabel}）`,
    });
  }

  const reminders = root['reminders'];
  if (reminders !== undefined) {
    if (!Array.isArray(reminders)) {
      issues.push({ severity: 'blocking', code: 'TRIP_REMINDERS', path: 'reminders', message: 'reminders 必须是数组' });
    } else {
      if (reminders.length > 10) {
        issues.push({ severity: 'warn', code: 'TRIP_REMINDERS_MANY', path: 'reminders', message: '提醒超过 10 条，建议精简到 4–6 条' });
      }
      for (let i = 0; i < reminders.length; i += 1) {
        const r = asRecord(reminders[i]);
        const rp = `reminders[${i}]`;
        if (!r) {
          issues.push({ severity: 'blocking', code: 'TRIP_REMINDER_INVALID', path: rp, message: '提醒必须是对象' });
          continue;
        }
        if (!(TRIP_REMINDER_CATEGORIES as readonly string[]).includes(String(r['category']))) {
          issues.push({
            severity: 'blocking',
            code: 'TRIP_REMINDER_CATEGORY',
            path: `${rp}.category`,
            message: `提醒分类不合法：${String(r['category'] ?? '')}（允许 ${TRIP_REMINDER_CATEGORIES.join('/')}）`,
          });
        }
        if (typeof r['text'] !== 'string' || !r['text'].trim()) {
          issues.push({ severity: 'blocking', code: 'TRIP_REMINDER_TEXT', path: `${rp}.text`, message: '提醒正文不能为空' });
        } else {
          allTexts.push(r['text']);
        }
      }
    }
  }

  const extras = root['extras'];
  if (extras !== undefined) {
    if (!Array.isArray(extras)) {
      issues.push({ severity: 'blocking', code: 'TRIP_EXTRAS', path: 'extras', message: 'extras 必须是数组' });
    } else {
      for (let i = 0; i < extras.length; i += 1) {
        const e = asRecord(extras[i]);
        const ep = `extras[${i}]`;
        if (!e) {
          issues.push({ severity: 'blocking', code: 'TRIP_EXTRA_INVALID', path: ep, message: 'extras 项必须是对象' });
          continue;
        }
        if (typeof e['label'] !== 'string' || !e['label'].trim()) {
          issues.push({ severity: 'blocking', code: 'TRIP_EXTRA_LABEL', path: `${ep}.label`, message: 'extras 需要 label' });
        }
        if (!isNonNegInt(e['low']) || !isNonNegInt(e['high']) || (e['low'] as number) > (e['high'] as number)) {
          issues.push({ severity: 'blocking', code: 'TRIP_EXTRA_COST', path: ep, message: 'extras 的 low/high 必须是非负整数且 low≤high' });
        }
        if (e['day'] !== undefined && (!isPositiveInt(e['day']) || (e['day'] as number) > daysRaw.length)) {
          issues.push({ severity: 'blocking', code: 'TRIP_EXTRA_DAY', path: `${ep}.day`, message: 'extras.day 超出天数范围' });
        }
        if (e['category'] !== undefined && !(TRIP_BUDGET_CATEGORIES as readonly string[]).includes(String(e['category']))) {
          issues.push({ severity: 'blocking', code: 'TRIP_EXTRA_CATEGORY', path: `${ep}.category`, message: '预算类别不合法' });
        }
      }
    }
  }

  // 占位/套话检查：少量提示性措辞可以，但不应污染正文
  const hedgeCount = allTexts.join('\n').match(/现场确认|以现场为准|以实际为准/g)?.length ?? 0;
  if (hedgeCount > 4) {
    issues.push({
      severity: 'warn',
      code: 'TRIP_HEDGING_SPAM',
      path: '/',
      message: `正文出现 ${hedgeCount} 次「现场确认/以现场为准」，请删减为最多 1–2 条集中提醒，不要逐字段复读`,
    });
  }
  const placeholderHits = allTexts.filter((text) => PLACEHOLDER_PATTERN.test(text)).length;
  if (placeholderHits > 0) {
    issues.push({
      severity: 'warn',
      code: 'TRIP_PLACEHOLDER_TEXT',
      path: '/',
      message: '正文包含「示例/自行预订/附近酒店」等占位措辞，请改成真实名称或只写片区',
    });
  }
  return issues;
}

/** 把地点原始对象收敛成已知字段（保留并归一合法坐标；未知字段丢弃）。 */
export function normalizePlace(place: TripPlace): TripPlace {
  const rawCoords = (place as unknown as { coords?: unknown }).coords;
  const coords = normalizeTripCoords(rawCoords);
  const rawTips = asRecord((place as unknown as { tips?: unknown }).tips);
  let tips = place.tips;
  if (rawTips && 'guide_url' in rawTips) {
    const { guide_url: rawGuide, ...rest } = rawTips;
    const safeGuide = sanitizeHttpUrl(rawGuide);
    const next = safeGuide ? { ...rest, guide_url: safeGuide } : rest;
    tips = Object.keys(next).length > 0 ? (next as TripPlace['tips']) : undefined;
  }
  return {
    name: place.name.trim(),
    type: place.type,
    ...(place.city?.trim() ? { city: place.city.trim() } : {}),
    ...(coords ? { coords } : {}),
    ...(place.address?.trim() ? { address: place.address.trim() } : {}),
    ...(place.open_note?.trim() ? { open_note: place.open_note.trim() } : {}),
    ...(place.ticket ? { ticket: place.ticket } : {}),
    ...(place.rating ? { rating: place.rating } : {}),
    ...(tips ? { tips } : {}),
  };
}

/** 默认口径换算：返回 1 表示按人（需乘人数），0 表示按组（团队合计）。 */
export function basisMultiplier(basis: unknown, fallback: TripBasis): number {
  return resolveBasis(basis, fallback);
}
