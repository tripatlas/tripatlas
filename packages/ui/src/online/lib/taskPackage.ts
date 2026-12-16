/**
 * 任务包构造（取材出口的纯函数内核）。
 * ---------------------------------------------------------------
 * 【同源渲染红线】任务包里的 HTML **只能**由 `@tripatlas/shared/renderer` 的
 * `renderTripHtml` 产出；本文件只做「数据层面裁剪 + 文案拼装」，绝不自造外壳。
 * 这里引渲染器是**取材材料导出**，不是第二个行程挂载点 —— 渲染仍走共享包同一份实现。
 *
 * 三个产出物：
 * 1. `html` —— 一个可直接拖进 AI 附件框的单文件 HTML（数据块 + 骨架 + 令牌层）；
 * 2. `opening`—— 已复制到剪贴板的开场白（中文，说清「是什么 / 改哪 / 怎么回」）；
 * 3. `checklist` —— 「这次会带走什么」清单（可勾除预算等项）。
 *
 * 纯函数、零副作用，便于单测。
 */

import type { TripData } from '@tripatlas/shared/types';
import { renderTripHtml } from '@tripatlas/shared/renderer';

import { exportContractPackage } from '@tripatlas/shared/export';

/** 「想干什么」场景卡（不是输入框）。 */
export type ScenarioId = 'plan' | 'tired' | 'rain' | 'budget' | 'restyle' | 'recolor';

/** 取材范围。 */
export type TaskScope = 'all' | 'day' | 'transport' | 'stay' | 'budget' | 'style';

/** 任务包构造入参。 */
export interface TaskPackageInput {
  /** 真源行程数据（当前查看版本）。 */
  trip: TripData;
  /** 取材范围。 */
  scope: TaskScope;
  /** 范围 = `day` 时的具体第几天。 */
  dayNo?: number;
  /** 场景卡。 */
  scenario: ScenarioId;
  /** 用户补充的修改要求（会附在任务包开场白里）。 */
  requirement?: string;
  /** 带走清单里的预算勾选项。 */
  includeBudget: boolean;
  /** 成员姓名（默认不带，需显式勾选）。 */
  includeMembers: boolean;
  /** 精简模式：压缩数据区、省略附录与地图坐标，省 AI 上下文。 */
  compact?: boolean;
}

/** 每项勾选状态。 */
export interface TaskChecklistItem {
  /** 稳定键（`itinerary` / `budget` / `coords` / `style` / `members`）。 */
  key: string;
  /** 展示文案。 */
  label: string;
  /** 本次是否带走。 */
  included: boolean;
}

/** 任务包。 */
export interface TaskPackage {
  /** 下载文件名，如 `大理三日-给AI改.html`。 */
  fileName: string;
  /** 可直接拖进 AI 附件框的单文件 HTML。 */
  html: string;
  /** 已复制到剪贴板的开场白。 */
  opening: string;
  /** 「这次会带走什么」清单。 */
  checklist: TaskChecklistItem[];
}

/** 场景卡文案（选中即用，点卡片即选中）。 */
export const SCENARIO_LABELS: Readonly<Record<ScenarioId, string>> = {
  plan: '帮我排一版',
  tired: '这天太赶了',
  rain: '下雨备选',
  budget: '预算超了',
  restyle: '换个风格',
  recolor: '只调颜色',
};

/** 场景卡在开场白里的诉求句（含测试断言要命中的关键词）。 */
export const SCENARIO_GUIDE: Readonly<Record<ScenarioId, string>> = {
  plan: '帮我重新排一版更省心的安排',
  tired: '这一天太赶了，帮我安排得宽松顺路一些',
  rain: '帮我准备一个下雨时的备选方案',
  budget: '预算超了，帮我把整体花费压下来',
  restyle: '帮我换一个更合我口味的内容风格',
  recolor: '只调整整体配色，内容不要改',
};

/** 范围文案（用于文件名 / 开场白）。 */
const SCOPE_LABELS: Readonly<Record<TaskScope, string>> = {
  all: '整份行程',
  day: '某一天',
  transport: '交通部分',
  stay: '住宿部分',
  budget: '预算部分',
  style: '样式部分',
};

/** 全空的集合字段（用于把不需要的内容清空后再渲染）。 */
function emptyCollections(): Pick<
  TripData,
  | 'days'
  | 'places'
  | 'place_infos'
  | 'ratings'
  | 'meals'
  | 'segments'
  | 'transit_details'
  | 'budget_items'
  | 'stays'
  | 'reminders'
  | 'overview'
> {
  return {
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
    stays: [],
    reminders: [],
    overview: { kpis: [], route: [], decisions: [] },
  };
}

/** 保留的头部字段（标题 / 版本 / 基础信息，任何 scope 都要有，用于文件名与上下文）。 */
function headerFields(trip: TripData): Pick<
  TripData,
  'contract_version' | 'renderer_version' | 'title' | 'subtitle' | 'meta'
> {
  return {
    contract_version: trip.contract_version,
    renderer_version: trip.renderer_version,
    title: trip.title,
    subtitle: trip.subtitle,
    meta: trip.meta,
  };
}

/** 按 day_no 过滤「每日餐食」字典。 */
function filterMealsByDay(trip: TripData, dayNo: number): TripData['meals'] {
  const result: TripData['meals'] = {};
  for (const [id, meal] of Object.entries(trip.meals)) {
    if (meal.day_no === dayNo) result[id] = meal;
  }
  return result;
}

/**
 * 按范围在**数据层面**裁剪行程，再交给同源渲染器。
 *
 * | scope | 保留 | 清空 |
 * |---|---|---|
 * | `all` | 全部（预算按勾选） | — |
 * | `day` | 该天 + 全部 places/place_infos/ratings（避免引用断裂）+ 该天餐食/交通/预算 | 其余天 |
 * | `transport` | 全部交通段 + 明细 + 地点坐标 | 天 / 住宿 / 预算 / 餐食 |
 * | `stay` | 住宿分站 | 天 / 地点 / 交通 / 预算 |
 * | `budget` | 预算项 | 天 / 地点 / 交通 / 住宿 |
 * | `style` | 仅头部（样式令牌由渲染器恒出） | 所有内容 |
 *
 * @param trip 真源
 * @param scope 范围
 * @param dayNo 天数（`day` 时生效）
 * @param includeBudget 是否带预算
 * @returns 裁剪后的新对象（不改动入参）
 */
export function clipTripForScope(
  trip: TripData,
  scope: TaskScope,
  dayNo: number | undefined,
  includeBudget: boolean,
): TripData {
  const budget = includeBudget ? trip.budget_items : [];

  switch (scope) {
    case 'all':
      return { ...trip, budget_items: budget };

    case 'day': {
      const target = dayNo ?? trip.days[0]?.day_no ?? 1;
      const day = trip.days.find((item) => item.day_no === target);
      return {
        ...trip,
        days: day ? [day] : [],
        // 地点 / 补充 / 口碑保持全量：即使只带一天，地点 key 引用也不能断。
        places: trip.places,
        place_infos: trip.place_infos,
        ratings: trip.ratings,
        meals: filterMealsByDay(trip, target),
        segments: trip.segments.filter((segment) => segment.day_no === target),
        transit_details: trip.transit_details,
        budget_items: budget.filter((item) => item.day_no === target),
      };
    }

    case 'transport':
      return {
        ...headerFields(trip),
        ...emptyCollections(),
        // 交通段靠地点坐标成线，必须带上地点字典。
        places: trip.places,
        place_infos: trip.place_infos,
        ratings: trip.ratings,
        segments: trip.segments,
        transit_details: trip.transit_details,
      };

    case 'stay':
      return {
        ...headerFields(trip),
        ...emptyCollections(),
        stays: trip.stays,
      };

    case 'budget':
      return {
        ...headerFields(trip),
        ...emptyCollections(),
        budget_items: budget,
      };

    case 'style':
    default:
      // 只要样式：清空全部内容；样式令牌（`:root` CSS 变量）由渲染器恒定输出。
      return {
        ...headerFields(trip),
        ...emptyCollections(),
      };
  }
}

/** 构造下载文件名。 */
function buildFileName(trip: TripData, scope: TaskScope, dayNo: number | undefined): string {
  const base = (trip.title ?? '').trim() || '我的行程';
  const daySuffix = scope === 'day' ? `-第${dayNo ?? trip.days[0]?.day_no ?? 1}天` : '';
  return `${base}${daySuffix}-给AI改.html`;
}

/** 范围在开场白里的措辞。 */
function openingScopeText(scope: TaskScope, dayNo: number | undefined): string {
  if (scope === 'day') return `第 ${dayNo ?? 1} 天`;
  return SCOPE_LABELS[scope];
}

/**
 * 构造开场白（一句话：文件是什么 / 要你改哪 / 改完怎么回）。
 *
 * 【界面红线】不得出现：`MCP` / `连接器` / `Action` / `L0–L3` / `//` /
 * `JSON Patch` / `ops` / `契约包`。
 */
function buildOpening(
  trip: TripData,
  scope: TaskScope,
  dayNo: number | undefined,
  scenario: ScenarioId,
  requirement?: string,
): string {
  const title = (trip.title ?? '').trim() || '我的行程';
  const scopeText = openingScopeText(scope, dayNo);
  const guide = SCENARIO_GUIDE[scenario];
  const base = `这是我${title}的行程文件，请重点看${scopeText}：${guide}。改完把完整文件回给我，我再导入确认。`;
  const extra = (requirement ?? '').trim();
  return extra ? `${base}\n我的补充要求：${extra}` : base;
}

/**
 * 构造「这次会带走什么」清单。
 *
 * @param scope 范围
 * @param includeBudget 是否带预算
 * @param includeMembers 是否带成员姓名
 * @returns 至少 4 项，每项带 `included` 状态
 */
export function buildChecklist(
  scope: TaskScope,
  includeBudget: boolean,
  includeMembers: boolean,
): TaskChecklistItem[] {
  const hasContent = scope === 'all' || scope === 'day' || scope === 'transport' || scope === 'stay';
  const hasBudget = includeBudget && (scope === 'all' || scope === 'day' || scope === 'budget');
  const hasCoords = scope === 'all' || scope === 'day' || scope === 'transport';
  return [
    { key: 'itinerary', label: '行程内容', included: hasContent },
    { key: 'budget', label: '预算估算', included: hasBudget },
    { key: 'coords', label: '地点坐标', included: hasCoords },
    { key: 'style', label: '样式', included: true },
    { key: 'members', label: '成员姓名（默认不带）', included: includeMembers },
  ];
}

/**
 * 构造任务包。
 *
 * @param input 入参
 * @returns 任务包（`html` 由同源渲染器产出）
 */
export function buildTaskPackage(input: TaskPackageInput): TaskPackage {
  const { trip, scope, dayNo, scenario, requirement, includeBudget, includeMembers, compact = false } = input;

  const clipped = clipTripForScope(trip, scope, dayNo, includeBudget);
  const html = compact
    ? exportContractPackage(clipped, { compact: true })
    : renderTripHtml(clipped);
  const fileName = buildFileName(trip, scope, dayNo);
  const opening = buildOpening(trip, scope, dayNo, scenario, requirement);
  const checklist = buildChecklist(scope, includeBudget, includeMembers);

  return { fileName, html, opening, checklist };
}
