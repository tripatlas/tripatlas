/**
 * 尽力解析启发式。
 * ---------------------------------------------------------------
 * 目标：在**不执行任何脚本**的前提下，从自由 HTML 里捞出尽可能多的结构化内容。
 *
 * 启发式清单：
 * | 启发式 | 产出 | 置信度 |
 * | --- | --- | --- |
 * | `<title>` / 首个 `<h1>` | title | high |
 * | `<h1>` 后的 `<p>` / `.sub` | subtitle | medium |
 * | 标题里的 `2/5`、`2027-02-05`、`2月5日` | days[] | high |
 * | `<h3>/<h4>/<b>/<strong>` 文本 + 同级 `<a href>` | places[] | medium |
 * | 正则 `(-?\d{1,3}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})` | lat/lng | high |
 * | class/id 含 `seg/transport/traffic`，或文本含 `→` | segments[] | medium |
 * | 交通动词 → 交通方式 | mode | medium |
 * | 文本含 `¥` + 数字 | budget_items[] | medium |
 * | 文本含「早餐/午餐/晚餐」 | meals[] | high |
 * | 含「晚/住宿/民宿/酒店」且含数字 | stays[] | medium |
 * | 含「提醒/注意/建议/风险/订票」 | reminders[] | low |
 * | `const XXX = {…}` / `var XXX = […]` | 旧格式 8 对象 → 完整 TripData | high |
 *
 * 优先：能识别出旧格式对象时，直接走迁移器得到**高质量**结构化结果。
 */

import type { TripData } from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { migrateLegacyToTripData, type LegacyBundle } from '../migrate/legacy.js';
import { extractTopLevelLiterals, type LiteralValue } from './literal.js';
import type { ImportIssue } from './types.js';

/** 启发式解析结果。 */
export interface HeuristicResult {
  /** 解析出的草稿数据（无内容时为 null）。 */
  trip: TripData | null;
  /** 置信度。 */
  confidence: 'high' | 'medium' | 'low';
  /** 警告。 */
  warnings: string[];
  /** 问题。 */
  issues: ImportIssue[];
}

/** 去掉标签，保留纯文本。 */
function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 交通方式关键词 → 枚举（尽力解析启发式）。 */
export function detectSegmentMode(text: string): 'air' | 'road' | 'city' | 'walk' | 'within' {
  if (/航班|飞机|直飞|机场/.test(text)) return 'air';
  if (/城际|高速|大巴|班车|自驾/.test(text)) return 'road';
  if (/园内|观光车|园|景区内/.test(text)) return 'within';
  if (/步行|走路/.test(text)) return 'walk';
  return 'city';
}

/** 判断一个字面量对象是否像旧格式的 `P`（地点字典）。 */
function looksLikeLegacyPlaces(value: LiteralValue): value is Record<string, { n?: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([, item]) => Boolean(item) && typeof item === 'object' && 'n' in (item as object));
}

/**
 * 判断抽取到的字面量集合是否构成旧格式数据包。
 */
export function detectLegacyBundle(literals: Record<string, LiteralValue>): LegacyBundle | null {
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(literals, name);
  if (!has('P') || !has('DAYINFO')) return null;
  if (!looksLikeLegacyPlaces(literals['P'] as LiteralValue)) return null;
  const unknown = literals as unknown as Record<string, unknown>;
  return {
    P: unknown['P'] as LegacyBundle['P'],
    INFO: (unknown['INFO'] ?? {}) as LegacyBundle['INFO'],
    RATE: (unknown['RATE'] ?? {}) as LegacyBundle['RATE'],
    MEALS: (unknown['MEALS'] ?? {}) as LegacyBundle['MEALS'],
    DAYINFO: unknown['DAYINFO'] as LegacyBundle['DAYINFO'],
    S: (unknown['S'] ?? []) as LegacyBundle['S'],
    TRANSIT: (unknown['TRANSIT'] ?? {}) as LegacyBundle['TRANSIT'],
    COST: (unknown['COST'] ?? []) as LegacyBundle['COST'],
  };
}

/** 从文本中提取标题。 */
function extractTitle(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (title?.[1]) return stripTags(title[1]);
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1?.[1]) return stripTags(h1[1]);
  return '';
}

/** 从文本中提取副标题。 */
function extractSubtitle(html: string): string {
  const sub = /<p[^>]*class="[^"]*sub[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  if (sub?.[1]) return stripTags(sub[1]);
  const afterH1 = /<h1[^>]*>[\s\S]*?<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  if (afterH1?.[1]) return stripTags(afterH1[1]);
  return '';
}

/** 提取坐标候选（`lat, lng`）。 */
function extractCoordinates(html: string): Array<{ lat: number; lng: number }> {
  const re = /(-?\d{1,3}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/g;
  const out: Array<{ lat: number; lng: number }> = [];
  let match: RegExpExecArray | null = re.exec(html);
  while (match !== null) {
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) out.push({ lat, lng });
    match = re.exec(html);
  }
  return out;
}

/**
 * 尽力解析。
 *
 * @param html 自由 HTML 全文
 */
export function parseFreeHtml(html: string): HeuristicResult {
  const warnings: string[] = [];
  const issues: ImportIssue[] = [];

  // ① 优先尝试识别旧格式 8 对象
  const literals = extractTopLevelLiterals(html);
  const legacy = detectLegacyBundle(literals);
  if (legacy) {
    const migrated = migrateLegacyToTripData(legacy);
    warnings.push('识别到旧格式对象（P / INFO / RATE / MEALS / DAYINFO / S / TRANSIT / COST），已按迁移规则还原');
    for (const issue of migrated.issues) {
      issues.push({
        code: issue.code,
        severity: 'warn',
        category: 'enum',
        message: issue.message,
        location: { path: `/${issue.location}`, label: issue.location },
        impact: '迁移过程中已按兜底值处理',
      });
    }
    return { trip: migrated.data, confidence: 'high', warnings, issues };
  }

  // ② 通用启发式
  const title = extractTitle(html);
  const subtitle = extractSubtitle(html);
  const coordinates = extractCoordinates(html);
  const text = stripTags(html);

  const places: TripData['places'] = [];
  const headingRe = /<(h2|h3|h4|b|strong)[^>]*>([\s\S]*?)<\/\1>/gi;
  let headingMatch: RegExpExecArray | null = headingRe.exec(html);
  let index = 0;
  while (headingMatch !== null && places.length < 60) {
    const name = stripTags(headingMatch[2] ?? '');
    if (name && name.length <= 40) {
      const coordinate = coordinates[index];
      const place: TripData['places'][number] = {
        key: `p${index + 1}`,
        name,
        type: 'spot',
      };
      if (coordinate) {
        place.lat = coordinate.lat;
        place.lng = coordinate.lng;
      }
      places.push(place);
      index += 1;
    }
    headingMatch = headingRe.exec(html);
  }

  const segments: TripData['segments'] = [];
  const arrowRe = /([^→\n]{2,40})\s*→\s*([^→\n]{2,40})/g;
  let arrowMatch: RegExpExecArray | null = arrowRe.exec(text);
  while (arrowMatch !== null && segments.length < 60) {
    segments.push({
      id: `s${segments.length + 1}`,
      day_no: 1,
      mode: detectSegmentMode(arrowMatch[0] ?? ''),
      from_key: places[0]?.key ?? 'p1',
      to_key: places[1]?.key ?? 'p1',
      name: `${arrowMatch[1]?.trim()} → ${arrowMatch[2]?.trim()}`,
    });
    arrowMatch = arrowRe.exec(text);
  }

  const budgetItems: TripData['budget_items'] = [];
  const priceRe = /¥\s*(\d+(?:\.\d+)?)\s*(?:[-–—~至]\s*¥?\s*(\d+(?:\.\d+)?))?/g;
  let priceMatch: RegExpExecArray | null = priceRe.exec(text);
  while (priceMatch !== null && budgetItems.length < 60) {
    const low = Math.round(Number(priceMatch[1]));
    const high = priceMatch[2] ? Math.round(Number(priceMatch[2])) : low;
    budgetItems.push({
      day_no: 1,
      category: '门票',
      item: `${priceMatch[0]}（启发式识别）`,
      low: Math.min(low, high),
      high: Math.max(low, high),
    });
    priceMatch = priceRe.exec(text);
  }

  const meals: TripData['meals'] = {};
  const mealRe = /(早餐|午餐|晚餐)[：:]\s*([^，。\n]{2,60})/g;
  let mealMatch: RegExpExecArray | null = mealRe.exec(text);
  let mealIndex = 0;
  while (mealMatch !== null && mealIndex < 30) {
    const slot = mealMatch[1] === '早餐' ? 'breakfast' : mealMatch[1] === '午餐' ? 'lunch' : 'dinner';
    const id = `m-heuristic-${mealIndex + 1}`;
    meals[id] = { id, day_no: 1, slot, text: mealMatch[2]?.trim() ?? '' };
    mealIndex += 1;
    mealMatch = mealRe.exec(text);
  }

  const days: TripData['days'] = [];
  const dateRe = /(\d{1,2})\s*[月/]\s*(\d{1,2})/g;
  const dateMatch = dateRe.exec(title || text);
  if (dateMatch) {
    const month = Number(dateMatch[1]);
    const day = Number(dateMatch[2]);
    days.push({
      day_no: 1,
      date: `2027-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      title: title || `第 1 天`,
      place_keys: places.map((place) => place.key),
      slots: { morning: '', afternoon: '', evening: '' },
      meal_ids: Object.keys(meals),
    });
  }

  if (places.length < 3) {
    warnings.push('内容识别不完整（地点少于 3 个），推荐使用沙箱预览或手工补录');
  }

  const trip: TripData = {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title: title || '未命名行程',
    subtitle,
    meta: {
      travelers: 1,
      origin: '',
      destinations: [],
      date_from: days[0]?.date ?? '',
      date_to: days[days.length - 1]?.date ?? '',
      days: days.length,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days,
    places,
    place_infos: {},
    ratings: {},
    meals,
    segments,
    transit_details: {},
    budget_items: budgetItems,
  };

  return {
    trip,
    confidence: places.length >= 3 ? 'medium' : 'low',
    warnings,
    issues,
  };
}
