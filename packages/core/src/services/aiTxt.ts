/**
 * 机器可读纯文本视图（`GET /plan/:planId/ai.txt`，规格 / §2.7）。
 *
 * 【纯函数】入参是行程数据（+ 可选阶段），**不碰数据库、不读配置** ——
 * 便于单测，也保证「同一个版本渲染出的文本永远一致」。
 *
 * 【永不输出记账域】本视图只读 `TripData` 的行程字段：
 * `expenses` / `paid` / `payer` / `balances` / 成员姓名一律不存在于输出里。
 * 预算估算（`budget_items`）属于行程域，按规格允许出现，但只出**合计**。
 *
 * 输出的固定小标题（便于 AI 读懂）：
 * ```
 * # 行程：<title>
 * > 出发地 <origin> · <days> 天 <nights> 晚 · <from>—<to> · <travelers> 人
 * ## 第 N 天 <date>
 * ### 上午 / 下午 / 晚上
 * ### 餐食 / 当日交通 / 看点 / 备注
 * ## 住宿
 * ## 预算估算（合计，单位：元）
 * ## 特别提醒
 * ```
 */
import { BUDGET_CATEGORY_ORDER } from '@tripatlas/shared';
import type { MealSlot, Phase, SegmentMode, TripData } from '@tripatlas/shared';

/** 三段时段（顺序固定，与 `DaySlotKey` 对齐）。 */
const SLOT_TITLES = [
  ['morning', '上午'],
  ['afternoon', '下午'],
  ['evening', '晚上'],
] as const;

/** 餐食时段 → 中文标签。 */
const MEAL_TITLES: Readonly<Record<MealSlot, string>> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
};

/** 餐食时段排序（未知时段排最后，保持确定性）。 */
const MEAL_RANK: Readonly<Record<MealSlot, number>> = {
  breakfast: 0,
  lunch: 1,
  dinner: 2,
};

/** 交通方式 → 中文标签。 */
const MODE_TITLES: Readonly<Record<SegmentMode, string>> = {
  air: '飞机',
  road: '驾车',
  city: '市内交通',
  walk: '步行',
  within: '内部交通',
};

/** 把任意值收窄为普通对象。 */
function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 把任意值收窄为数组。 */
function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 读字符串（去首尾空白，非法值降级为空串）。 */
function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 读数字（非法值降级为 `fallback`）。 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 读数字（非法值降级为 `null`）。 */
function readNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 千位分隔（如 `12400` → `12,400`）。
 *
 * 【自己写而不是 `toLocaleString`】结果不能依赖运行环境的 locale / ICU 数据。
 */
function groupThousands(value: number): string {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  const digits = Math.abs(rounded).toString();
  let output = '';
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) output += ',';
    output += digits[index];
  }
  return `${sign}${output}`;
}

/**
 * 在 `YYYY-MM-DD` 上加减天数。
 *
 * @returns 非法日期返回空串（不抛错 —— 文本视图不该因为一处脏数据整体失败）。
 */
function addDays(date: string, offset: number): string {
  const parts = date.split('-');
  if (parts.length < 3) return '';
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return '';
  const at = new Date(Date.UTC(year, month - 1, day));
  at.setUTCDate(at.getUTCDate() + offset);
  return at.toISOString().slice(0, 10);
}

/** 顶部摘要行（各段缺失时只拼存在的部分）。 */
function buildMetaLine(meta: Record<string, unknown>): string {
  const parts: string[] = [];

  const origin = readString(meta['origin']);
  if (origin) parts.push(`出发地 ${origin}`);

  const days = readNumberOrNull(meta['days']);
  const nights = readNumberOrNull(meta['nights']);
  if (days !== null || nights !== null) {
    const span = [days !== null ? `${days} 天` : '', nights !== null ? `${nights} 晚` : '']
      .filter((item) => item.length > 0)
      .join(' ');
    if (span) parts.push(span);
  }

  const from = readString(meta['date_from']);
  const to = readString(meta['date_to']);
  if (from || to) parts.push(`${from}${from && to ? '—' : ''}${to}`);

  const travelers = readNumberOrNull(meta['travelers']);
  if (travelers !== null) parts.push(`${travelers} 人`);

  return parts.join(' · ');
}

/** 地点字典：key → 名称。 */
function buildPlaceNames(places: unknown): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of toArray(places)) {
    const place = toRecord(raw);
    const key = readString(place['key']);
    if (!key) continue;
    map.set(key, readString(place['name']) || key);
  }
  return map;
}

/** 阶段区块（仅当传入了阶段时才输出）。 */
function appendPhases(lines: string[], phases: Phase[]): void {
  if (phases.length === 0) return;
  lines.push('## 阶段');
  for (const phase of phases) {
    const record = toRecord(phase);
    const name = readString(record['name']) || '阶段';
    const start = readNumber(record['start_day_no'], 1);
    const end = readNumber(record['end_day_no'], start);
    const nights = readNumberOrNull(record['nights']);
    const nightPart = nights !== null ? `，${nights} 晚` : '';
    lines.push(`- ${name}（第${start}–${end}天${nightPart}）`);
  }
  lines.push('');
}

/** 看点行：`大理古城（必去 · ★4.6）`。 */
function formatPlace(key: string, places: Map<string, string>, ratings: Record<string, unknown>): string {
  const name = places.get(key) ?? key;
  const rating = toRecord(ratings[key]);
  const suffix: string[] = [];
  const verdict = readString(rating['verdict']);
  const score = readString(rating['score']);
  if (verdict) suffix.push(verdict);
  if (score) suffix.push(`★${score}`);
  return suffix.length > 0 ? `${name}（${suffix.join(' · ')}）` : name;
}

/** 交通行：`飞机 昆明 → 大理（1h10m，¥900/人）`。 */
function formatSegment(segment: Record<string, unknown>, places: Map<string, string>): string {
  const mode = readString(segment['mode']) as SegmentMode;
  const modeLabel = MODE_TITLES[mode] ?? (readString(segment['mode']) || '交通');
  const fromKey = readString(segment['from_key']);
  const toKey = readString(segment['to_key']);
  const from = places.get(fromKey) || fromKey || '起点';
  const to = places.get(toKey) || toKey || '终点';
  const extras = [readString(segment['duration']), readString(segment['cost_text'])]
    .filter((item) => item.length > 0)
    .join('，');
  return `${modeLabel} ${from} → ${to}${extras ? `（${extras}）` : ''}`;
}

/** 单日区块（时段 / 餐食 / 交通 / 看点 / 备注）。 */
function appendDay(
  lines: string[],
  context: {
    day: Record<string, unknown>;
    dayNo: number;
    dateFrom: string;
    places: Map<string, string>;
    ratings: Record<string, unknown>;
    meals: Record<string, unknown>[];
    segments: Record<string, unknown>[];
  },
): void {
  const { day, dayNo, dateFrom, places, ratings, meals, segments } = context;

  const date = readString(day['date']) || (dateFrom ? addDays(dateFrom, dayNo - 1) : '');
  const dayTitle = readString(day['title']);
  const heading = `## 第 ${dayNo} 天${date ? ` ${date}` : ''}${dayTitle ? ` · ${dayTitle}` : ''}`;
  lines.push(heading, '');

  const slots = toRecord(day['slots']);
  for (const [key, label] of SLOT_TITLES) {
    const text = readString(slots[key]);
    if (!text) continue;
    lines.push(`### ${label}`, text, '');
  }

  const dayMeals = meals
    .filter((meal) => readNumber(meal['day_no'], -1) === dayNo)
    .sort((left, right) => {
      const leftRank = MEAL_RANK[readString(left['slot']) as MealSlot] ?? 9;
      const rightRank = MEAL_RANK[readString(right['slot']) as MealSlot] ?? 9;
      return leftRank - rightRank;
    });
  if (dayMeals.length > 0) {
    lines.push('### 餐食');
    for (const meal of dayMeals) {
      const slot = readString(meal['slot']) as MealSlot;
      const label = MEAL_TITLES[slot] ?? '餐食';
      lines.push(`- ${label}：${readString(meal['text'])}`);
    }
    lines.push('');
  }

  const daySegments = segments.filter((segment) => readNumber(segment['day_no'], -1) === dayNo);
  if (daySegments.length > 0) {
    lines.push('### 当日交通');
    for (const segment of daySegments) lines.push(`- ${formatSegment(segment, places)}`);
    lines.push('');
  }

  const placeKeys = toArray(day['place_keys']).filter((key): key is string => typeof key === 'string');
  if (placeKeys.length > 0) {
    lines.push('### 看点');
    for (const key of placeKeys) lines.push(`- ${formatPlace(key, places, ratings)}`);
    lines.push('');
  }

  const note = readString(day['note']);
  if (note) lines.push('### 备注', note, '');
}

/** 住宿区块。 */
function appendStays(lines: string[], stays: unknown[]): void {
  if (stays.length === 0) return;
  lines.push('## 住宿');
  for (const raw of stays) {
    const stay = toRecord(raw);
    const city = readString(stay['city']) || '住宿';
    const nights = readNumberOrNull(stay['nights']);
    const extras = [readString(stay['area']), readString(stay['price_range'])]
      .filter((item) => item.length > 0)
      .join('，');
    const reason = readString(stay['reason']);
    let line = `- ${city}${nights !== null ? ` ${nights} 晚` : ''}${extras ? `（${extras}）` : ''}`;
    if (reason) line += `：${reason}`;
    lines.push(line);
  }
  lines.push('');
}

/** 预算估算区块（只出分类合计，金额单位：元）。 */
function appendBudget(lines: string[], items: unknown[]): void {
  if (items.length === 0) return;

  const totals = new Map<string, { low: number; high: number }>();
  for (const raw of items) {
    const item = toRecord(raw);
    const category = readString(item['category']) || '其他';
    const low = readNumber(item['low'], 0);
    const high = readNumber(item['high'], 0);
    const current = totals.get(category) ?? { low: 0, high: 0 };
    current.low += low;
    current.high += high;
    totals.set(category, current);
  }

  const declared = BUDGET_CATEGORY_ORDER as readonly string[];
  const ordered = [...declared, ...[...totals.keys()].filter((category) => !declared.includes(category))];

  lines.push('## 预算估算（合计，单位：元）');
  for (const category of ordered) {
    const total = totals.get(category);
    if (!total) continue;
    lines.push(`- ${category} ${groupThousands(total.low)}（节俭）— ${groupThousands(total.high)}（舒适）`);
  }
  lines.push('');
}

/** 特别提醒区块。 */
function appendReminders(lines: string[], reminders: unknown[]): void {
  if (reminders.length === 0) return;
  lines.push('## 特别提醒');
  for (const raw of reminders) {
    const reminder = toRecord(raw);
    const title = readString(reminder['title']) || '提醒';
    const category = readString(reminder['category']);
    const content = readString(reminder['content']);
    const head = category ? `${title}（${category}）` : title;
    lines.push(`- ${head}${content ? `：${content}` : ''}`);
  }
  lines.push('');
}

/** 去掉末尾空行（保证输出以单个换行符结束）。 */
function trimTrailingBlank(lines: string[]): string[] {
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed;
}

/**
 * 渲染机器可读纯文本视图。
 *
 * @param data 行程数据（与 `itinerary_versions.data_json` 同构）。
 * @param phases 阶段定义（可选；为空则不输出「阶段」区块）。
 * @returns 以 `\n` 结尾的纯文本（不含 HTML 壳、不含账目）。
 */
export function renderAiTxt(data: TripData, phases: Phase[] = []): string {
  const trip = toRecord(data);
  const meta = toRecord(trip['meta']);
  const title = readString(trip['title']) || '未命名行程';

  const lines: string[] = [`# 行程：${title}`, ''];

  const metaLine = buildMetaLine(meta);
  if (metaLine) lines.push(`> ${metaLine}`, '');

  appendPhases(lines, phases ?? []);

  const places = buildPlaceNames(trip['places']);
  const ratings = toRecord(trip['ratings']);
  const meals = Object.values(toRecord(trip['meals'])).map((meal) => toRecord(meal));
  const segments = toArray(trip['segments']).map((segment) => toRecord(segment));
  const dateFrom = readString(meta['date_from']);

  const days = toArray(trip['days'])
    .map((raw, index) => {
      const day = toRecord(raw);
      return { day, dayNo: readNumber(day['day_no'], index + 1) };
    })
    .sort((left, right) => left.dayNo - right.dayNo);

  for (const { day, dayNo } of days) {
    appendDay(lines, { day, dayNo, dateFrom, places, ratings, meals, segments });
  }

  appendStays(lines, toArray(trip['stays']));
  appendBudget(lines, toArray(trip['budget_items']));
  appendReminders(lines, toArray(trip['reminders']));

  return `${trimTrailingBlank(lines).join('\n')}\n`;
}
