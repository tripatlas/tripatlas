/**
 * 住宿基地推导（阶段推导的原料，按住宿推导阶段的精确公式）。
 * ---------------------------------------------------------------
 * 阶段**由住宿基地自动推导**。本模块从行程数据里把"每晚住哪儿"还原出来：
 *
 * 1. 找出所有 `type === 'hotel'` 的地点（住宿基地候选）；
 * 2. 逐日扫描当天的交通段，**最后出现的酒店端点**即当天的住宿基地；
 * 当天没有酒店端点时，**继承前一天的基地**（当天只是路过）；
 * 3. 计数晚数：
 * - 「确立基地的那天」贡献一晚（当天换住宿，睡在新宿）；
 * - 「非最后一天」贡献一晚（继续住原地）；
 * - 「最后一天且未确立基地」**不**贡献一晚（当天返程，不产生住宿）。
 * 4. 连续同基地合并为一段住宿，得到 `{place_key, city, nights, start_day_no}`。
 *
 * 城市名推导：取其起终点地点名（如「龙陵 → 芒市市区」→「芒市」），并做别名归一
 * （景洪 → 西双版纳，仅当归一目标出现在本行程的城市候选集合中才生效）。
 */

import type { Place, Segment, TripData } from '../types/index.js';

/** 住宿基地输入（推导阶段的原料）。 */
export interface StayBaseInput {
  /** 住宿地点 key（对应 `Place.key`，类型通常为 hotel）。 */
  place_key: string;
  /** 所属城市。 */
  city?: string;
  /** 晚数（该基地连住晚数）。 */
  nights: number;
  /** 起始日（第一晚所在日）。缺省时按上一段顺推。 */
  start_day_no?: number;
  /** 阶段名（缺省时由 `city + 晚数` 生成）。 */
  name?: string;
}

/** 城市别名归一表（目标必须出现在本行程的城市候选集合中才生效）。 */
const CITY_ALIAS: Readonly<Record<string, string>> = {
  景洪: '西双版纳',
  勐泐: '西双版纳',
};

/** 去掉括注、店名与行政后缀，得到城市短名（如「云岭·听松客栈（住宿）」→「云岭」）。 */
function cleanCity(raw: string): string {
  let text = raw.trim();
  text = text.replace(/[（(][^)）]*[)）]/g, '').trim();
  const dot = text.indexOf('·');
  if (dot > 0) text = text.slice(0, dot).trim();
  text = text.replace(/(市区|县城|县|镇|景区|古城|古镇|片区|机场|新区|开发区|服务区)$/u, '');
  return text.trim();
}

/** 在候选城市里匹配端点名称（如「云岭白鹭机场」→「云岭」）。 */
function resolveCity(rawName: string, candidates: readonly string[]): string {
  const cleaned = cleanCity(rawName);
  if (!cleaned) return '';
  if (candidates.includes(cleaned)) return cleaned;
  const matched = candidates
    .filter((city) => city.length >= 2 && (cleaned.startsWith(city) || cleaned.includes(city)))
    .sort((a, b) => b.length - a.length)[0];
  return matched ?? cleaned;
}

/** 建立地点 key → 地点名索引。 */
function placeNames(places: readonly Place[] = []): Map<string, string> {
  const map = new Map<string, string>();
  for (const place of places) map.set(place.key, place.name);
  return map;
}

/** 取交通段某个端点的地点名。 */
function endpointName(segment: Segment, key: 'from_key' | 'to_key', names: Map<string, string>): string {
  const placeKey = segment[key];
  return names.get(placeKey) ?? placeKey;
}

/** 收集本行程中出现的城市候选：优先住宿 / 城市 / 公路地点，缺失时退回城际交通段两端。 */
export function collectCityCandidates(segments: readonly Segment[], places: readonly Place[] = []): string[] {
  const seen = new Set<string>();
  const push = (value: string): void => {
    const city = cleanCity(value);
    if (city && !seen.has(city)) seen.add(city);
  };
  for (const place of places) {
    if (place.type === 'hotel' || place.type === 'city' || place.type === 'road') push(place.name);
  }
  if (seen.size > 0) return [...seen];
  const names = placeNames(places);
  for (const segment of segments) {
    if (segment.mode !== 'air' && segment.mode !== 'road') continue;
    push(endpointName(segment, 'from_key', names));
    push(endpointName(segment, 'to_key', names));
  }
  return [...seen];
}

/** 推导出发城市（第一个城际/公路交通段的起点城市）。 */
export function deriveOriginCity(segments: readonly Segment[], places: readonly Place[] = []): string | undefined {
  const first = segments.find((segment) => segment.mode === 'air' || segment.mode === 'road');
  if (!first) return undefined;
  const candidates = collectCityCandidates([first], places);
  const city = resolveCity(endpointName(first, 'from_key', placeNames(places)), candidates);
  return city || undefined;
}

/** 推导某一天所对应住宿基地的城市名。 */
export function deriveStayCity(
  segments: readonly Segment[],
  dayNo: number,
  candidates: readonly string[],
  places: readonly Place[] = [],
): string | undefined {
  const names = placeNames(places);
  const interCity = segments.filter(
    (segment) => segment.day_no === dayNo && (segment.mode === 'air' || segment.mode === 'road'),
  );
  const last = interCity[interCity.length - 1];
  if (!last) return undefined;
  const city = resolveCity(endpointName(last, 'to_key', names), candidates);
  if (!city) return undefined;
  const alias = CITY_ALIAS[city];
  if (alias && candidates.includes(alias)) return alias;
  return city;
}

/**
 * 由行程数据推导住宿基地序列。
 *
 * @param data 行程数据
 */
export function deriveStayBases(data: TripData): StayBaseInput[] {
  const days = [...data.days].sort((a, b) => a.day_no - b.day_no);
  if (days.length === 0) return [];

  const hotelKeys = new Set(
    data.places.filter((place) => place.type === 'hotel').map((place) => place.key),
  );
  const candidates = collectCityCandidates(data.segments, data.places);

  const segmentsByDay = new Map<number, Segment[]>();
  for (const segment of data.segments) {
    const list = segmentsByDay.get(segment.day_no);
    if (list) list.push(segment);
    else segmentsByDay.set(segment.day_no, [segment]);
  }

  const lastDayNo = days[days.length - 1]?.day_no ?? 0;
  const groups: Array<{ place_key: string; nights: number; start_day_no: number }> = [];
  let inherited: string | undefined;

  for (const day of days) {
    const segments = segmentsByDay.get(day.day_no) ?? [];
    let base: string | undefined;
    for (const segment of segments) {
      if (hotelKeys.has(segment.from_key)) base = segment.from_key;
      if (hotelKeys.has(segment.to_key)) base = segment.to_key;
    }
    const established = base !== undefined && base !== inherited;
    if (base === undefined) base = inherited;

    const contributesNight = established || day.day_no < lastDayNo;
    if (base && contributesNight) {
      const last = groups[groups.length - 1];
      if (last && last.place_key === base) last.nights += 1;
      else groups.push({ place_key: base, nights: 1, start_day_no: day.day_no });
    }
    inherited = base;
  }

  return groups.map((group) => {
    const city = deriveStayCity(data.segments, group.start_day_no, candidates, data.places);
    return {
      place_key: group.place_key,
      ...(city ? { city } : {}),
      nights: group.nights,
      start_day_no: group.start_day_no,
    };
  });
}
