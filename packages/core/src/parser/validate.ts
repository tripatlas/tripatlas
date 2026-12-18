/**
 * 7 维校验。
 * ---------------------------------------------------------------
 * | 维度 | 校验内容 | 错误码前缀 | 级别倾向 |
 * |---|---|---|---|
 * | 结构完整性 | 必填字段是否齐全、数据区是否存在 | `STRUCT_*` | 缺失 → L1；数据区不存在 → L3 |
 * | 骨架指纹 | 是否为本模板骨架 | `SKELETON_*` / `TOKEN_*` | 不符 → 通道 |
 * | 枚举合法性 | 地点类型、交通方式、类别、时段、取舍 | `ENUM_*` | 非法 → L2（给最近合法值） |
 * | 交叉引用 | 日→地点、段起终点、预算→日、明细→段、口碑→地点 | `XREF_*` | 悬空 → L2 |
 * | 数值合法性 | 金额 ≥ 0、节俭价 ≤ 舒适价、整数金额 | `NUM_*` | 违反 → L2 |
 * | 内容维度完整性 | 8 个内容维度覆盖情况 | `CONTENT_*` | 缺维度 → L1 |
 * | 日期一致性 | 行程日日期是否落在出发—返回区间内 | `DATE_*` | 超出 → L2 |
 */

import type { TripData } from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { planDayNodes } from '../live/index.js';
import {
  isBudgetCategory,
  isMealSlot,
  isPlaceType,
  isSegmentMode,
  isVerdict,
  suggestEnumValue,
} from '../constants/enums.js';
import { PROTECTED_TOKENS, isStyleTokenName } from '../styles/tokens.js';
import { compareSkeletonFingerprint } from '../contract/fingerprint.js';
import { ISSUE_CODES, locate, makeIssue } from './issues.js';
import type { ContentDimension, ImportIssue } from './types.js';

/** 校验选项。 */
export interface ValidateOptions {
  /** 原始 HTML（用于骨架指纹校验）。 */
  html?: string;
  /** 文档声明的指纹。 */
  declaredFingerprint?: string | null;
  /** App 已知该 renderer_version 的官方指纹。 */
  expectedFingerprint?: string | null;
  /** 计划日期区间（用于）。 */
  planDateRange?: { from?: string; to?: string };
  /** 计划人数（用于人数一致性提示）。 */
  travelers?: number;
  /** 声明的样式令牌覆盖（用于受保护配色提示）。 */
  styleTokens?: Record<string, string>;
}

/** 8 个内容维度（顺序固定，便于展示）。 */
export const CONTENT_DIMENSIONS: readonly ContentDimension[] = [
  'places',
  'place_infos',
  'days',
  'meals',
  'segments',
  'transit_details',
  'ratings',
  'budget_items',
] as const;

/** 内容维度的中文名。 */
export const CONTENT_DIMENSION_LABELS: Readonly<Record<ContentDimension, string>> = {
  places: '地点',
  place_infos: '补充信息',
  days: '每日安排',
  meals: '餐食',
  segments: '交通段',
  transit_details: '公交明细',
  ratings: '口碑',
  budget_items: '预算',
};

/**
 * 执行 7 维校验，返回全部问题。
 */
export function validateTripData(data: TripData, options: ValidateOptions = {}): ImportIssue[] {
  const issues: ImportIssue[] = [];

  /* ── 结构完整性 ───────────────────────────────────── */
  if (data.contract_version !== CONTRACT_VERSION || data.renderer_version !== RENDERER_VERSION) {
    issues.push(
      makeIssue({
        code: ISSUE_CODES.SKELETON_VERSION_UNSUPPORTED,
        severity: 'blocking',
        category: 'structure',
        message: `仅支持 contract_version ${CONTRACT_VERSION} / renderer_version ${RENDERER_VERSION}，当前为 ${String(data.contract_version ?? '缺失')} / ${String(data.renderer_version ?? '缺失')}`,
        location: locate('/trip', '行程 · 版本', { entity: 'trip' }),
        impact: '版本不匹配的行程无法用当前渲染器正确展示',
        autoFix: { actionId: 'ignore_reference', label: '按原样导入' },
      }),
    );
  }
  const requiredStrings: Array<[keyof TripData, string]> = [['title', '行程标题']];
  for (const [field, label] of requiredStrings) {
    const value = data[field];
    if (typeof value !== 'string' || value.trim() === '') {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.STRUCT_MISSING_FIELD,
          severity: 'warn',
          category: 'structure',
          message: `缺少必填字段「${label}」`,
          location: locate(`/trip/${String(field)}`, `行程 · ${label}`, { entity: 'trip' }),
          impact: `${label}将显示为占位内容`,
          autoFix: { actionId: 'ignore_reference', label: '以占位内容填充' },
        }),
      );
    }
  }
  if (!data.meta || typeof data.meta.travelers !== 'number' || data.meta.travelers <= 0) {
    issues.push(
      makeIssue({
        code: ISSUE_CODES.STRUCT_MISSING_FIELD,
        severity: 'warn',
        category: 'structure',
        message: '缺少出行人数（meta.travelers），人均口径无法计算',
        location: locate('/trip/meta/travelers', '行程 · 出行人数', { entity: 'trip' }),
        impact: '人均相关指标不可用',
        autoFix: { actionId: 'ignore_reference', label: '按 3 人兜底' },
      }),
    );
  }
  if (!Array.isArray(data.days) || data.days.length === 0) {
    issues.push(
      makeIssue({
        code: ISSUE_CODES.STRUCT_DAYS_EMPTY,
        severity: 'blocking',
        category: 'structure',
        message: '行程日列表为空，无法形成可用的行程',
        location: locate('/trip/days', '行程 · 每日安排', { entity: 'day' }),
        impact: '行程时间轴、阶段推导与预算按天挂靠全部不可用',
      }),
    );
  }

  /* ── 骨架指纹 ─────────────────────────────────────── */
  if (options.html) {
    const comparison = compareSkeletonFingerprint(
      options.html,
      options.declaredFingerprint ?? null,
      options.expectedFingerprint ?? null,
    );
    if (options.declaredFingerprint && !comparison.matched) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.SKELETON_TAMPERED,
          severity: 'blocking',
          category: 'fingerprint',
          message: '骨架指纹与文件自身声明不一致：渲染器骨架被改动过',
          location: locate('/skeleton', '骨架 · 指纹', { entity: 'trip' }),
          impact: '视觉一致性不再由同源渲染器保证，已降级到 P2 通道处理',
          autoFix: { actionId: 'ignore_reference', label: '按 P2 尽力解析导入' },
        }),
      );
    } else if (
      options.expectedFingerprint &&
      options.declaredFingerprint &&
      options.declaredFingerprint !== options.expectedFingerprint
    ) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.SKELETON_FOREIGN,
          severity: 'blocking',
          category: 'fingerprint',
          message: '骨架指纹不是 App 已知版本的官方指纹',
          location: locate('/skeleton', '骨架 · 指纹', { entity: 'trip' }),
          impact: '可能来自其他版本的模板，已降级到 P2 通道处理',
          autoFix: { actionId: 'ignore_reference', label: '按 P2 尽力解析导入' },
        }),
      );
    }
  }
  if (options.styleTokens) {
    for (const [name, value] of Object.entries(options.styleTokens)) {
      if (!isStyleTokenName(name)) continue;
      const protectedValue = PROTECTED_TOKENS[name as keyof typeof PROTECTED_TOKENS];
      if (protectedValue && value !== protectedValue) {
        issues.push(
          makeIssue({
            code: ISSUE_CODES.TOKEN_PROTECTED_CHANGED,
            severity: 'info',
            category: 'fingerprint',
            message: `受保护配色 ${name} 被改为 ${value}（官方值 ${protectedValue}）`,
            location: locate('/tokens', `样式令牌 · ${name}`, { entity: 'trip' }),
            impact: '仅影响配色观感，不影响数据正确性',
            autoFix: { actionId: 'restore_protected_token' },
          }),
        );
      }
    }
  }

  /* ── 枚举合法性 ───────────────────────────────────── */
  for (const place of data.places ?? []) {
    if (!isPlaceType(place.type)) {
      const suggestion = suggestEnumValue(place.type, ['spot', 'hotel', 'air', 'city', 'road', 'food']);
      issues.push(
        makeIssue({
          code: ISSUE_CODES.ENUM_INVALID_PLACE_TYPE,
          severity: 'blocking',
          category: 'enum',
          message: `地点「${place.name}」的类型「${place.type}」不在允许集合内`,
          location: locate(`/trip/places/${place.key}/type`, `地点 · ${place.name}`, {
            place_key: place.key,
            entity: 'place',
          }),
          impact: '地图标记颜色与地点分类会失真',
          autoFix: {
            actionId: 'map_enum_nearest',
            note: suggestion ? `建议映射为「${suggestion}」` : undefined,
          },
        }),
      );
    }
  }
  for (const segment of data.segments ?? []) {
    if (!isSegmentMode(segment.mode)) {
      const suggestion = suggestEnumValue(segment.mode, ['air', 'road', 'city', 'walk', 'within']);
      issues.push(
        makeIssue({
          code: ISSUE_CODES.ENUM_INVALID_SEGMENT_MODE,
          severity: 'blocking',
          category: 'enum',
          message: `第 ${segment.day_no} 天交通段（${segment.from_key} → ${segment.to_key}）的方式「${segment.mode}」非法`,
          location: locate(`/trip/segments/${segment.id}/mode`, `第 ${segment.day_no} 天 · 交通方式`, {
            day_no: segment.day_no,
            entity: 'segment',
          }),
          impact: '该段地图线段无法着色',
          autoFix: {
            actionId: 'map_enum_nearest',
            note: suggestion ? `建议映射为「${suggestion}」` : undefined,
          },
        }),
      );
    }
  }
  for (const [key, rating] of Object.entries(data.ratings ?? {})) {
    if (rating.verdict !== undefined && !isVerdict(rating.verdict)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.ENUM_INVALID_VERDICT,
          severity: 'blocking',
          category: 'enum',
          message: `地点「${key}」的取舍「${rating.verdict}」不是三值枚举`,
          location: locate(`/trip/ratings/${key}/verdict`, `口碑 · ${key}`, {
            place_key: key,
            entity: 'rating',
          }),
          impact: '取舍排序会失真',
          autoFix: { actionId: 'map_enum_nearest', note: '建议映射为「必去 / 值得去 / 可跳过」之一' },
        }),
      );
    }
  }
  for (const meal of Object.values(data.meals ?? {})) {
    if (!isMealSlot(meal.slot)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.ENUM_INVALID_MEAL_SLOT,
          severity: 'warn',
          category: 'enum',
          message: `第 ${meal.day_no} 天的餐次「${meal.slot}」非法`,
          location: locate(`/trip/meals/${meal.id}/slot`, `第 ${meal.day_no} 天 · 餐次`, {
            day_no: meal.day_no,
            entity: 'meal',
          }),
          impact: '该餐次不会出现在时间线上',
          autoFix: { actionId: 'ignore_reference', label: '丢弃该餐次' },
        }),
      );
    }
  }
  const seenBudgetIds = new Set<string>();
  for (const [index, item] of (data.budget_items ?? []).entries()) {
    if (!isBudgetCategory(item.category)) {
      const suggestion = suggestEnumValue(item.category, ['城际交通', '住宿', '当地交通', '门票', '餐饮']);
      issues.push(
        makeIssue({
          code: ISSUE_CODES.ENUM_INVALID_BUDGET_CATEGORY,
          severity: 'blocking',
          category: 'enum',
          message: `预算项「${item.item}」的类别「${item.category}」非法`,
          location: locate(`/trip/budget_items/${index}/category`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '分类汇总会漏算该预算项',
          autoFix: {
            actionId: 'map_enum_nearest',
            note: suggestion ? `建议映射为「${suggestion}」` : undefined,
          },
        }),
      );
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (id === '') {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.STRUCT_MISSING_BUDGET_ID,
          severity: 'blocking',
          category: 'structure',
          message: `预算项「${item.item}」缺少必填 id`,
          location: locate(`/trip/budget_items/${index}/id`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '预算项无法被账单稳定引用',
          autoFix: { actionId: 'ignore_reference', label: '补写唯一 id' },
        }),
      );
    } else if (seenBudgetIds.has(id)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.STRUCT_DUPLICATE_BUDGET_ID,
          severity: 'blocking',
          category: 'structure',
          message: `预算项 id「${id}」重复`,
          location: locate(`/trip/budget_items/${index}/id`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '账单关联到重复 id 时归属会产生歧义',
          autoFix: { actionId: 'ignore_reference', label: '改用唯一 id' },
        }),
      );
    } else {
      seenBudgetIds.add(id);
    }
  }

  /* ── 交叉引用 ─────────────────────────────────────── */
  const placeKeys = new Set((data.places ?? []).map((place) => place.key));
  const dayNos = new Set((data.days ?? []).map((day) => day.day_no));

  for (const day of data.days ?? []) {
    for (const [index, key] of (day.place_keys ?? []).entries()) {
      if (!placeKeys.has(key)) {
        issues.push(
          makeIssue({
            code: ISSUE_CODES.XREF_UNKNOWN_PLACE,
            severity: 'blocking',
            category: 'xref',
            message: `第 ${day.day_no} 天引用了未定义的地点「${key}」`,
            location: locate(
              `/trip/days/${day.day_no}/place_keys/${index}`,
              `第 ${day.day_no} 天 · 地点引用`,
              { day_no: day.day_no, place_key: key, entity: 'day' },
            ),
            impact: `第 ${day.day_no} 天将少显示 1 个地点，地图不受影响`,
            autoFix: { actionId: 'ignore_reference', note: '已自动忽略该引用' },
            alternatives: [{ actionId: 'create_placeholder_place', label: '创建占位地点' }],
          }),
        );
      }
    }
    for (const mealId of day.meal_ids ?? []) {
      if (!data.meals?.[mealId]) {
        issues.push(
          makeIssue({
            code: ISSUE_CODES.XREF_UNKNOWN_MEAL,
            severity: 'warn',
            category: 'xref',
            message: `第 ${day.day_no} 天引用了不存在的餐食「${mealId}」`,
            location: locate(
              `/trip/days/${day.day_no}/meal_ids`,
              `第 ${day.day_no} 天 · 餐食引用`,
              { day_no: day.day_no, entity: 'day' },
            ),
            impact: '该餐次不会出现在时间线上',
            autoFix: { actionId: 'ignore_reference', label: '丢弃该关联' },
          }),
        );
      }
    }
  }

  for (const segment of data.segments ?? []) {
    if (!placeKeys.has(segment.from_key) || !placeKeys.has(segment.to_key)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.XREF_UNKNOWN_SEGMENT_ENDPOINT,
          severity: 'blocking',
          category: 'xref',
          message: `第 ${segment.day_no} 天交通段（${segment.from_key} → ${segment.to_key}）的起终点不在地点字典中`,
          location: locate(`/trip/segments/${segment.id}`, `第 ${segment.day_no} 天 · 交通段`, {
            day_no: segment.day_no,
            entity: 'segment',
          }),
          impact: '该段无法在地图上绘制',
          autoFix: { actionId: 'drop_invalid_segment', note: '已自动忽略该交通段' },
        }),
      );
    }
  }

  const nodeKeysByDay = new Map<number, Set<string>>();
  const nodesOfDay = (dayNo: number): Set<string> => {
    const hit = nodeKeysByDay.get(dayNo);
    if (hit) return hit;
    const keys = new Set<string>();
    const day = (data.days ?? []).find((row) => row.day_no === dayNo);
    if (day) {
      const safeDay = {
        ...day,
        slots: {
          morning: day.slots?.morning ?? '',
          afternoon: day.slots?.afternoon ?? '',
          evening: day.slots?.evening ?? '',
        },
        place_keys: day.place_keys ?? [],
        meal_ids: day.meal_ids ?? [],
      };
      try {
        for (const node of planDayNodes(data, safeDay)) keys.add(node.key);
      } catch {
        // 结构不完整时由对应结构校验报告，这里只校验能解析出的节点
      }
    }
    nodeKeysByDay.set(dayNo, keys);
    return keys;
  };
  for (const [index, item] of (data.budget_items ?? []).entries()) {
    if (!dayNos.has(item.day_no)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY,
          severity: 'blocking',
          category: 'xref',
          message: `预算项「${item.item}」挂在不存在的第 ${item.day_no} 天`,
          location: locate(`/trip/budget_items/${index}`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '该预算项无法按天归档',
          autoFix: { actionId: 'ignore_reference', note: '已自动忽略该引用' },
        }),
      );
      continue;
    }
    const nodeKey = typeof item.node_key === 'string' ? item.node_key.trim() : '';
    if (nodeKey !== '' && !nodesOfDay(item.day_no).has(nodeKey)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.XREF_UNKNOWN_BUDGET_NODE,
          severity: 'blocking',
          category: 'xref',
          message: `预算项「${item.item}」绑定的节点「${nodeKey}」不在第 ${item.day_no} 天行程节点中`,
          location: locate(`/trip/budget_items/${index}/node_key`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '该预算项不会归入对应行程节点',
          autoFix: { actionId: 'ignore_reference', note: '已清除无效节点引用' },
        }),
      );
    }
  }

  for (const [key, rating] of Object.entries(data.ratings ?? {})) {
    if (!placeKeys.has(rating.place_key ?? key)) {
      // 预检条目要显示"地点名 + 评分"，不能只有 key（5.11）
      const name = rating.name ?? key;
      const score = rating.score ? `（评分 ${rating.score}）` : '';
      issues.push(
        makeIssue({
          code: ISSUE_CODES.XREF_ORPHAN_RATING,
          severity: 'blocking',
          category: 'xref',
          message: `口碑「${name}」${score} 没有对应的地点，是孤儿口碑`,
          location: locate(`/trip/ratings/${key}`, `口碑 · ${name}`, {
            place_key: key,
            entity: 'rating',
          }),
          impact: '该口碑不会出现在任何地点卡片上',
          // 两条必须写死的差异化校验规则 规则一：默认动作 = 自动补建地点
          autoFix: { actionId: 'create_placeholder_place', note: '已自动补建占位地点' },
          alternatives: [
            { actionId: 'drop_orphan_rating', label: '忽略该条口碑' },
            { actionId: 'keep_as_is', label: '原样导入为游离口碑' },
          ],
        }),
      );
    }
  }

  const segmentRefs = new Set(
    (data.segments ?? []).map((segment) => `${segment.day_no}|${segment.from_key}>${segment.to_key}`),
  );
  for (const ref of Object.keys(data.transit_details ?? {})) {
    if (!segmentRefs.has(ref)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.XREF_ORPHAN_TRANSIT,
          severity: 'warn',
          category: 'xref',
          message: `公交/班线明细「${ref}」没有对应的交通段`,
          location: locate(`/trip/transit_details/${ref}`, `公交明细 · ${ref}`, { entity: 'transit' }),
          impact: '该明细不会显示在交通卡上',
          autoFix: { actionId: 'ignore_reference', label: '丢弃该明细' },
        }),
      );
    }
  }

  /* ── 数值合法性 ───────────────────────────────────── */
  for (const item of data.budget_items ?? []) {
    if (item.low < 0 || item.high < 0) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.NUM_NEGATIVE_AMOUNT,
          severity: 'blocking',
          category: 'numeric',
          message: `预算项「${item.item}」的金额为负`,
          location: locate(`/trip/budget_items/${item.item}`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '合计会出现负数，污染预算汇总',
          autoFix: { actionId: 'clamp_to_zero' },
          alternatives: [{ actionId: 'abs_amount', label: '取绝对值' }],
        }),
      );
    }
    if (item.low > item.high) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.NUM_LOW_GT_HIGH,
          severity: 'blocking',
          category: 'numeric',
          message: `预算项「${item.item}」的节俭价（${item.low}）大于舒适价（${item.high}）`,
          location: locate(`/trip/budget_items/${item.item}`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '均价口径失去意义',
          autoFix: { actionId: 'swap_low_high' },
        }),
      );
    }
    if (!Number.isInteger(item.low) || !Number.isInteger(item.high)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.NUM_FRACTION_YUAN,
          severity: 'info',
          category: 'numeric',
          message: `预算项「${item.item}」的金额含小数，将四舍五入到元`,
          location: locate(`/trip/budget_items/${item.item}`, `预算 · ${item.item}`, {
            day_no: item.day_no,
            entity: 'budget_item',
          }),
          impact: '仅影响展示精度',
          autoFix: { actionId: 'round_budget_amount' },
        }),
      );
    }
  }

  /* ── 内容维度完整性 ───────────────────────────────── */
  const hasContent: Record<ContentDimension, boolean> = {
    places: (data.places ?? []).length > 0,
    place_infos: Object.keys(data.place_infos ?? {}).length > 0,
    days: (data.days ?? []).length > 0,
    meals: Object.keys(data.meals ?? {}).length > 0,
    segments: (data.segments ?? []).length > 0,
    transit_details: Object.keys(data.transit_details ?? {}).length > 0,
    ratings: Object.keys(data.ratings ?? {}).length > 0,
    budget_items: (data.budget_items ?? []).length > 0,
  };
  for (const dimension of CONTENT_DIMENSIONS) {
    if (hasContent[dimension]) continue;
    issues.push(
      makeIssue({
        code: ISSUE_CODES.CONTENT_DIMENSION_MISSING,
        severity: 'warn',
        category: 'content',
        message: `内容维度「${CONTENT_DIMENSION_LABELS[dimension]}」整体缺失`,
        location: locate(`/trip/${dimension}`, `内容 · ${CONTENT_DIMENSION_LABELS[dimension]}`, {
          entity: 'trip',
        }),
        impact: `「${CONTENT_DIMENSION_LABELS[dimension]}」将以"内容未提供"占位`,
        autoFix: { actionId: 'ignore_reference', label: '以占位内容填充' },
      }),
    );
  }

  // 逐交通段的公交明细缺失：步行与市内短途不要求班线明细
  for (const segment of data.segments ?? []) {
    if (segment.mode === 'walk' || segment.mode === 'within') continue;
    const ref = `${segment.day_no}|${segment.from_key}>${segment.to_key}`;
    if (data.transit_details?.[ref]) continue;
    const isLongHaul = segment.mode === 'air' || segment.mode === 'road';
    issues.push(
      makeIssue({
        code: isLongHaul
          ? ISSUE_CODES.CONTENT_TRANSIT_MISSING_LONGHAUL
          : ISSUE_CODES.CONTENT_TRANSIT_MISSING,
        severity: isLongHaul ? 'blocking' : 'warn',
        category: 'content',
        message: isLongHaul
          ? `第 ${segment.day_no} 天的${segment.mode === 'air' ? '航班' : '城际公路'}段（${segment.from_key} → ${segment.to_key}）缺少班次 / 购票渠道`
          : `第 ${segment.day_no} 天的交通段（${segment.from_key} → ${segment.to_key}）缺少公交 / 班线明细`,
        location: locate(`/trip/segments/${segment.id}/transit`, `第 ${segment.day_no} 天 · 交通段`, {
          day_no: segment.day_no,
          entity: 'segment',
        }),
        impact: isLongHaul
          ? '长途段的班次与购票渠道是订票关键信息，缺失将直接影响出行'
          : '交通卡不显示「线路 / 首末班 / 购票渠道」区块',
        autoFix: { actionId: 'ignore_reference', label: '以占位内容填充' },
      }),
    );
  }

  /* ── 日期一致性 ───────────────────────────────────── */
  const from = options.planDateRange?.from ?? data.meta?.date_from;
  const to = options.planDateRange?.to ?? data.meta?.date_to;
  const seenDayNos = new Set<number>();
  for (const day of data.days ?? []) {
    if (seenDayNos.has(day.day_no)) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.DATE_DUPLICATE_DAY_NO,
          severity: 'blocking',
          category: 'date',
          message: `第 ${day.day_no} 天出现了两次`,
          location: locate(`/trip/days/${day.day_no}`, `行程 · 第 ${day.day_no} 天`, {
            day_no: day.day_no,
            entity: 'day',
          }),
          impact: '时间轴与阶段归属会出现歧义',
          autoFix: { actionId: 'ignore_reference', label: '重新编号' },
        }),
      );
    }
    seenDayNos.add(day.day_no);

    if (!day.date) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.DATE_MISSING_DAY_DATE,
          severity: 'warn',
          category: 'date',
          message: `第 ${day.day_no} 天缺少日期`,
          location: locate(`/trip/days/${day.day_no}/date`, `第 ${day.day_no} 天 · 日期`, {
            day_no: day.day_no,
            entity: 'day',
          }),
          impact: '日期一致性无法校验，账单按天挂靠需要人工确认',
          autoFix: { actionId: 'use_plan_dates', note: '按计划起始日 + day_no 推导' },
        }),
      );
      continue;
    }
    if (from && day.date < from) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.DATE_OUT_OF_PLAN_RANGE,
          severity: 'blocking',
          category: 'date',
          message: `第 ${day.day_no} 天的日期（${day.date}）早于出发日期（${from}）`,
          location: locate(`/trip/days/${day.day_no}/date`, `第 ${day.day_no} 天 · 日期`, {
            day_no: day.day_no,
            entity: 'day',
          }),
          impact: '该天会落在计划区间之外',
          autoFix: { actionId: 'truncate_days', note: '可一键裁剪超出区间的行程日' },
          alternatives: [{ actionId: 'use_itinerary_dates', label: '以行程日期为准更新计划' }],
        }),
      );
    }
    if (to && day.date > to) {
      issues.push(
        makeIssue({
          code: ISSUE_CODES.DATE_OUT_OF_PLAN_RANGE,
          severity: 'blocking',
          category: 'date',
          message: `第 ${day.day_no} 天的日期（${day.date}）晚于返回日期（${to}）`,
          location: locate(`/trip/days/${day.day_no}/date`, `第 ${day.day_no} 天 · 日期`, {
            day_no: day.day_no,
            entity: 'day',
          }),
          impact: '该天会落在计划区间之外',
          autoFix: { actionId: 'truncate_days', note: '可一键裁剪超出区间的行程日' },
          alternatives: [{ actionId: 'use_itinerary_dates', label: '以行程日期为准更新计划' }],
        }),
      );
    }
  }

  if (options.travelers !== undefined && data.meta?.travelers !== options.travelers) {
    issues.push(
      makeIssue({
        code: ISSUE_CODES.PLAN_HEADCOUNT_MISMATCH,
        severity: 'info',
        category: 'numeric',
        message: `行程内人数（${data.meta?.travelers ?? '未知'}）与计划人数（${options.travelers}）不一致`,
        location: locate('/trip/meta/travelers', '行程 · 出行人数', { entity: 'trip' }),
        impact: '人均口径按行程内人数计算',
      }),
    );
  }

  return issues;
}
