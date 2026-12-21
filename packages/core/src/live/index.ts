/**
 * 行程执行投影（「行程」子 Tab 的节点模型）—— **唯一实现**。
 * ---------------------------------------------------------------
 * 【为什么放在共享包】
 * 同一份节点模型有三个消费者：Web 渲染器的日卡片（同源 HTML）、Web 宿主的
 * 「记一笔」叠加层、以及客户端 App 的执行页。各写一份的后果是：
 * - 节点顺序、时段映射、餐食归属在三端漂移（改一边忘另一边）；
 * - 更严重的是它**会二次消费行程正文**（`day.slots` / `meals` / `segments` / `places`），
 * 而「行程正文的呈现权属于渲染器」是产品红线。
 *
 * 因此把「把 TripData 投影成可执行节点」这件事收进共享包：
 * 三端只消费 `LiveNode`，不直接读行程正文字段。
 *
 * 【它不是渲染器】这里不产出任何 HTML/CSS —— 只做**数据投影**。
 *
 * 【节点顺序 = 当天时间顺序】
 * 顺序唯一来自编译器产出的 `ItineraryDay.timeline`（作者步骤顺序 + 可选显式时刻），
 * 不再从三段正文猜归属。没有时间轴的旧数据不猜测，直接返回空序列。
 *
 * 【地点类型保留真实语义】
 * `LiveNode.place_type` 区分景点 / 餐饮 / 住宿 / 车站 / 机场 / 片区，
 * 标签与默认记账分类据此映射，不把所有地点都当成景点门票。
 */

import type {
  BudgetItem,
  CostCategory,
  ItineraryDay,
  PlaceRating,
  SegmentMode,
  TripData,
  Verdict,
} from '../types/index.js';

/** 节点类型。 */
export type LiveNodeKind = 'meal' | 'slot' | 'segment' | 'spot';

/**
 * 时段键（**时间线顺序**）。
 *
 * 与 `ItineraryDay.slots` 的键不同：这里多出三餐（`breakfast` / `lunch` / `dinner`），
 * 因为餐食在时间线上排在对应时段之前（早餐 → 上午 → 午餐 → 下午 → 晚餐 → 晚上）。
 */
export type LiveSlot = 'breakfast' | 'morning' | 'lunch' | 'afternoon' | 'dinner' | 'evening';

/** 时段顺序（时间线渲染顺序，三端共用）。 */
export const LIVE_SLOT_ORDER: readonly LiveSlot[] = [
  'breakfast',
  'morning',
  'lunch',
  'afternoon',
  'dinner',
  'evening',
];

/** 时段中文（**唯一一份**；渲染器、Web 叠加层、完整渲染页面 共用）。 */
export const LIVE_SLOT_LABELS: Readonly<Record<LiveSlot, string>> = {
  breakfast: '早餐',
  morning: '上午',
  lunch: '午餐',
  afternoon: '下午',
  dinner: '晚餐',
  evening: '晚上',
};

/** 「未判定时段」的节点组名（当天末尾）。 */
export const LIVE_OTHER_LABEL = '当天其他';

/** 节点类型中文（节点行左侧的短标签）。 */
export const LIVE_KIND_LABELS: Readonly<Record<LiveNodeKind, string>> = {
  meal: '餐饮',
  slot: '安排',
  segment: '交通',
  spot: '景点',
};

/**
 * 交通方式中文（节点短标签）。
 *
 * 导出是为了让渲染器运行时把它当自由变量内联（见 `renderer/runtimeProgram.ts`）。
 */
export const MODE_LABELS: Readonly<Record<string, string>> = {
  air: '飞机',
  road: '公路',
  city: '城际',
  walk: '步行',
  within: '市内',
};

/**
 * 交通节点可选的出行方式（执行页直接渲染成 chip）。
 *
 * 【为什么按 `mode` 给候选，而不是一份通用清单】
 * 「去机场」和「市区两公里」的合理选项完全不同：给飞机段列「地铁/公交」是噪音，
 * 给步行段列「高铁」更荒谬。候选按交通方式收窄，`按行程` / `其他` 永远在最后。
 */
export const MODE_OPTIONS: Readonly<Record<SegmentMode, readonly string[]>> = {
  air: ['飞机', '机场大巴', '打车', '按行程', '其他'],
  road: ['自驾', '包车', '大巴', '打车', '按行程', '其他'],
  // 城际段的两头往往还在市内（「小区 → 机场」就属于这一类），
  // 所以地铁 / 公交必须留在候选里 —— 用户去机场真的会坐地铁。
  city: ['高铁', '动车', '地铁', '公交', '大巴', '包车', '打车', '按行程', '其他'],
  walk: ['步行', '打车', '按行程', '其他'],
  within: ['地铁', '公交', '打车', '步行', '包车', '按行程', '其他'],
};

/** 节点在当天结构里的位置：时段正文（主线）/ 挂在时段下的补充项。 */
export type LiveNodePosition = 'lead' | 'sub';

/** 一个可执行的行程节点。 */
export interface LiveNode {
  /** 稳定 key（三端都用它记住「当前节点」与归集账单）。 */
  key: string;
  /** 第几天。 */
  day_no: number;
  /** 类型。 */
  kind: LiveNodeKind;
  /** 短标签（早餐 / 上午 / 飞机 / 景点）。 */
  label: string;
  /** 正文（来自行程内容，原样透传）。 */
  text: string;
  /** 归属时段（`undefined` = 当天时段外补充项，落在「当天其他」）。 */
  slot?: LiveSlot;
  /** 时段正文（`lead`）还是挂在时段下的补充项（`sub`）。 */
  position: LiveNodePosition;
  /** 正文里的显式时刻（`HH:MM`，无则 undefined）——同段内按它排序。 */
  at?: string;
  /** 快捷记账的默认分类（与预算/账单共用 `CostCategory`；不记账的节点为 undefined）。 */
  category?: CostCategory;
  /** 明细行（交通：怎么坐 / 耗时 / 费用 / 提醒；景点：评分 / 取舍 / 门票）。 */
  detail?: string[];
  /** 交通节点的候选出行方式（非交通节点为 undefined）。 */
  modes?: string[];
  /** 结构引用：`segment:<id>` / `place:<key>`（就地编辑拿它回指数据）。 */
  ref?: string;
  /** 地点节点的原始类型（spot / food / hotel / station / airport / area / city 等）。 */
  place_type?: string;
}

/**
 * 定位状态（**可序列化**，落在本设备 localStorage 里）。
 *
 * 【为什么是三级区间而不是一个节点 key】
 * 「记一笔」按 `Expense.node_key` 归集账单，节点 key 含天 / 时段 / 段 id；
 * 用户在某天某时段就地记的每一笔都必须共享同一个节点 key，
 * 否则分散在多个节点 key 上的账单无法归集回同一个节点。
 * 同时，只点日期不点节点时记的账必须归到「那一天」而不是「那天第一条」——
 * 因此定位分三级：节点（含时段）> 时段 > 当天。
 */
export interface LiveLocation {
  /** 第几天。 */
  day_no: number;
  /** 时段（缺省 = 当天整体）。 */
  slot?: LiveSlot;
  /** 具体节点 key（缺省 = 该时段 / 当天整体）。 */
  key?: string;
}

/** 本次设备会话 id 在存储里的键。 */
export const LIVE_SESSION_KEY = 'tripatlas.live.session';

/** 定位键前缀（`tripatlas.live.loc.<session>.<userId>.<planId>`）。 */
export const LIVE_LOCATION_KEY_PREFIX = 'tripatlas.live.loc';

/** 最小存储接口（只用到读写两件事；便于测试注入）。 */
export interface LiveStorage {
  getItem: (key: string) => string | null;
  setItem?: (key: string, value: string) => void;
}

/**
 * 取全局 `localStorage`（SSR / 无 DOM 环境返回 `null`，不抛）。
 *
 * 用 `globalThis` 的动态索引取值，避免在无 DOM 的宿主环境中
 * 直接引用 `localStorage` 类型。
 */
function defaultStorage(): LiveStorage | null {
  try {
    const box = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    if (!box || typeof box !== 'object') return null;
    return box as LiveStorage;
  } catch {
    return null;
  }
}

/**
 * 校验 / 归一化一段定位（接受已解析对象或 JSON 文本）。
 *
 * @param raw 原始文本或对象
 * @returns 合法定位；不合法返回 `null`
 */
export function parseLiveLocation(raw: unknown): LiveLocation | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const dayNo = source.day_no;
  if (typeof dayNo !== 'number' || !Number.isInteger(dayNo) || dayNo < 1) return null;
  const out: LiveLocation = { day_no: dayNo };
  const slot = source.slot;
  if (typeof slot === 'string' && (LIVE_SLOT_ORDER as readonly string[]).includes(slot)) {
    out.slot = slot as LiveSlot;
  }
  const key = source.key;
  if (typeof key === 'string' && key !== '') out.key = key;
  return out;
}

/**
 * 从给定存储读定位。
 *
 * @param key 存储键
 * @param storage 存储实现（默认全局 `localStorage`）
 */
export function readLiveLocation(key: string, storage?: LiveStorage): LiveLocation | null {
  const box = storage ?? defaultStorage();
  if (!box) return null;
  try {
    return parseLiveLocation(box.getItem(key));
  } catch {
    return null;
  }
}

/**
 * 向给定存储写定位（失败只是「不记忆」，不抛 —— 隐私模式下 localStorage 会拒写）。
 *
 * @param key 存储键
 * @param location 定位
 * @param storage 存储实现（默认全局 `localStorage`）
 */
export function writeLiveLocation(
  key: string,
  location: LiveLocation,
  storage?: LiveStorage,
): void {
  const box = storage ?? defaultStorage();
  if (!box?.setItem) return;
  try {
    box.setItem(key, JSON.stringify(location));
  } catch {
    /* 存不下只是不记忆 */
  }
}

/**
 * 本次设备会话 id（**只在该设备内有效**）。
 *
 * 【为什么按会话隔离】定位是「最近记过哪一笔」的界面状态：换账号 / 换
 * 设备登录不该照搬别人的记账上下文。因此存储键带会话 id 与用户 id。
 *
 * @param storage 存储实现（默认全局 `localStorage`）
 * @returns 会话 id；无存储环境返回空串（调用方随即退化为「不记忆」）
 */
export function liveSessionId(storage?: LiveStorage): string {
  const box = storage ?? defaultStorage();
  if (!box?.setItem) return '';
  try {
    const existing = box.getItem(LIVE_SESSION_KEY);
    if (existing && existing.length > 0) return existing;
    const fresh = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    box.setItem(LIVE_SESSION_KEY, fresh);
    return fresh;
  } catch {
    return '';
  }
}

/**
 * 定位的成键规则：`tripatlas.live.loc.<session>.<userId>.<planId>`。
 *
 * @param session 会话 id
 * @param userId 用户 id
 * @param planId 计划 id
 */
export function liveLocationKey(session: string, userId: string, planId: string): string {
  return `${LIVE_LOCATION_KEY_PREFIX}.${session || 'guest'}.${userId || 'anon'}.${planId}`;
}

/** 交通段明细的引用键（与 `trip.transit_details` 的键口径一致）。 */
export function transitRef(dayNo: number, fromKey: string, toKey: string): string {
  return `${dayNo}|${fromKey}>${toKey}`;
}

/**
 * 从正文里取显式时刻（同段内排序依据）。
 *
 * @param text 节点正文
 * @returns `HH:MM`（补零）；没有则 `undefined`
 */
export function timeOfText(text: string): string | undefined {
  const trimmed = (text ?? '').trim();
  // 只认行首写法（「12:55 的航班」这种中间出现的时刻是航班时刻，不是节点时刻）。
  // 正则写成函数内的字面量：本函数会被内联进渲染器运行时，不能引用模块级常量。
  const match = /^(\d{1,2})[:：](\d{2})/.exec(trimmed);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** 景点摘要要点（渲染器直接展示在景点标题行，避免与展开详情重复）。 */
export interface PlaceHighlights {
  score?: string;
  verdict?: Verdict;
  duration?: string;
  ticket?: string;
}

/**
 * 取景点的摘要要点（评分 / 取舍 / 建议时长 / 门票）。
 *
 * @param trip 行程数据
 * @param placeKey 地点 key
 */
export function placeHighlights(trip: TripData, placeKey: string): PlaceHighlights {
  const rating: PlaceRating | undefined = trip.ratings[placeKey];
  if (!rating) return {};
  const out: PlaceHighlights = {};
  if (rating.score) out.score = rating.score;
  if (rating.verdict) out.verdict = rating.verdict;
  if (rating.duration) out.duration = rating.duration;
  if (rating.ticket) out.ticket = rating.ticket;
  return out;
}

/**
 * 取景点的展开说明（口碑依据 / 注意 / 开放 / 票务 / 着装提示）。
 *
 * @param trip 行程数据
 * @param placeKey 地点 key
 */
export function placeNotes(trip: TripData, placeKey: string): string[] {
  const place = trip.places.find((item) => item.key === placeKey);
  const rating: PlaceRating | undefined = trip.ratings[placeKey];
  const info = trip.place_infos[placeKey];
  const lines: string[] = [];
  if (place?.address) lines.push(`地址 ${place.address}`);
  if (info?.desc) lines.push(info.desc);
  if (info?.food) lines.push(`吃什么 ${info.food}`);
  if (place?.open_note) lines.push(`开放 ${place.open_note}`);
  if (info?.ticket_note) lines.push(`票务 ${info.ticket_note}`);
  if (info?.dress_note) lines.push(`着装 ${info.dress_note}`);
  if (rating?.platform) lines.push(`口碑来源 ${rating.platform}`);
  if (rating?.evidence) lines.push(rating.evidence);
  if (rating?.risk_flag) lines.push(`注意 ${rating.risk_flag}`);
  return lines;
}

/**
 * 景点的完整明细行（摘要要点 + 展开说明，供只消费 `LiveNode.detail` 的宿主使用）。
 *
 * @param trip 行程数据
 * @param placeKey 地点 key
 * @returns 明细行（没有可展示内容时返回空数组）
 */
export function detailOfPlace(trip: TripData, placeKey: string): string[] {
  const highlights = placeHighlights(trip, placeKey);
  const lines: string[] = [];
  if (highlights.score) lines.push(`评分 ${highlights.score}`);
  if (highlights.verdict) lines.push(highlights.verdict);
  if (highlights.duration) lines.push(`建议 ${highlights.duration}`);
  if (highlights.ticket) lines.push(`门票 ${highlights.ticket}`);
  lines.push(...placeNotes(trip, placeKey));
  return lines;
}

/** 一条账单在「有效归属」下的类别 / 预算项 / 行程节点。 */
export interface ExpenseAttribution {
  /** 有效类别（有预算项时以预算项类别为准，否则取账单自身类别）。 */
  category: CostCategory;
  /** 命中预算项时的预算项 id；没有或已失效时为 `null`。 */
  budgetItemId: string | null;
  /** 有效行程节点 key（预算项绑定的节点优先，其次账单自身 node_key）。 */
  nodeKey: string | null;
  /** 命中的预算项；没有时为 `null`。 */
  budgetItem: BudgetItem | null;
}

/**
 * 账单的有效归属（三端共用：费用面板、节点小计、记账表单）。
 *
 * 规则：
 * 1. 账单的 `budget_item_id` 命中预算项 → 以预算项的 `category` 与 `node_key`
 *    为主（改挂了别的预算项，账单就跟着预算项走，不再同时算在原节点名下）；
 * 2. 没挂预算项（未关联 / 原预算项已删除）→ 按账单自身的 `category` + `node_key`。
 *
 * 合法类别直接取用，未知值回退 `其他`；函数自包含以满足内联进渲染器运行时的要求。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须自包含、不引用模块内其它函数。
 */
export function resolveExpenseAttribution(
  budgetItems: readonly BudgetItem[],
  expense: {
    category?: string | null;
    budget_item_id?: string | null;
    node_key?: string | null;
  },
): ExpenseAttribution {
  const rawId = typeof expense.budget_item_id === 'string' && expense.budget_item_id !== '' ? expense.budget_item_id : null;
  let matched: BudgetItem | null = null;
  if (rawId) {
    for (const row of budgetItems) {
      if (row.id === rawId) {
        matched = row;
        break;
      }
    }
  }
  if (matched) {
    const category = String(matched.category ?? '');
    const valid =
      category === '城际交通' ||
      category === '住宿' ||
      category === '当地交通' ||
      category === '门票' ||
      category === '餐饮' ||
      category === '购物' ||
      category === '娱乐' ||
      category === '其他';
    const itemNode = typeof matched.node_key === 'string' && matched.node_key !== '' ? matched.node_key : null;
    return {
      category: (valid ? category : '其他') as CostCategory,
      budgetItemId: matched.id,
      nodeKey: itemNode ?? (expense.node_key ?? null),
      budgetItem: matched,
    };
  }
  const raw = String(expense.category ?? '');
  const valid =
    raw === '城际交通' ||
    raw === '住宿' ||
    raw === '当地交通' ||
    raw === '门票' ||
    raw === '餐饮' ||
    raw === '购物' ||
    raw === '娱乐' ||
    raw === '其他';
  return {
    category: (valid ? raw : '其他') as CostCategory,
    budgetItemId: null,
    nodeKey: expense.node_key ?? null,
    budgetItem: null,
  };
}

/**
 * 把**单天**投影成节点序列（严格按编译产出的 `day.timeline` 顺序）。
 *
 * 不再从时段正文推断归属：时段 lead / 餐食 / 交通段 / 地点都按时间轴的
 * `ref` 回指对应实体。没有 `timeline` 的旧数据不猜测，返回空数组。
 *
 * 【为什么单独导出】渲染器的日卡片、地图目录与宿主的记账叠加层都用同一份顺序；
 * 各自调用再过滤的话，任何一处加新规则都会漂移。
 *
 * @param trip 行程数据
 * @param day 某一天
 * @returns 该天节点序列（无时间轴或空天返回空数组）
 */
export function planDayNodes(trip: TripData, day: ItineraryDay): LiveNode[] {
  if (!Array.isArray(day.timeline)) return [];
  const placeIndex = new Map(trip.places.map((place) => [place.key, place]));
  const segmentIndex = new Map(trip.segments.map((segment) => [segment.id, segment]));
  const meals = (day.meal_ids ?? [])
    .map((id) => trip.meals[id])
    .filter((meal): meal is NonNullable<typeof meal> => Boolean(meal));
  const placeLabels: Record<string, string> = {
    spot: '景点',
    food: '餐饮',
    hotel: '住宿',
    airport: '机场',
    station: '车站',
    city: '片区',
    area: '片区',
    road: '路段',
  };
  const placeCategories: Record<string, CostCategory | undefined> = {
    spot: '门票',
    food: '餐饮',
    hotel: '住宿',
    airport: '当地交通',
    station: '当地交通',
    road: '当地交通',
  };
  const out: LiveNode[] = [];

  for (const item of day.timeline) {
    if (item.ref.startsWith('slot:')) {
      const slotKey = item.ref.slice('slot:'.length);
      if (slotKey !== 'morning' && slotKey !== 'afternoon' && slotKey !== 'evening') continue;
      const text = day.slots[slotKey] ?? '';
      if (!text.trim()) continue;
      const at = item.time ?? timeOfText(text);
      out.push({
        key: item.key,
        day_no: day.day_no,
        kind: 'slot',
        label: LIVE_SLOT_LABELS[slotKey],
        text,
        slot: slotKey,
        position: 'lead',
        ...(at ? { at } : {}),
      });
      continue;
    }

    if (item.ref.startsWith('meal:')) {
      const mealSlot = item.ref.slice('meal:'.length);
      const meal =
        meals.find((entry) => entry.slot === mealSlot && entry.day_no === day.day_no) ??
        trip.meals[`m${day.day_no}-${mealSlot}`];
      if (!meal) continue;
      const slot = item.slot ?? meal.slot;
      const at = item.time ?? timeOfText(meal.text);
      out.push({
        key: item.key,
        day_no: day.day_no,
        kind: 'meal',
        label: LIVE_SLOT_LABELS[slot],
        text: meal.text,
        slot,
        position: 'lead',
        ...(at ? { at } : {}),
        category: '餐饮',
      });
      continue;
    }

    if (item.ref.startsWith('segment:')) {
      const segmentId = item.ref.slice('segment:'.length);
      const segment = segmentIndex.get(segmentId);
      if (!segment) continue;
      const from = placeIndex.get(segment.from_key);
      const to = placeIndex.get(segment.to_key);
      const detail = [segment.how, segment.duration, segment.cost_text, segment.alert].filter(
        (value): value is string => Boolean(value && value.trim()),
      );
      const transit = trip.transit_details[transitRef(day.day_no, segment.from_key, segment.to_key)];
      if (transit?.line) detail.push(`班线 ${transit.line}`);
      if (transit?.first_last) detail.push(`首末班 ${transit.first_last}`);
      if (transit?.ticket_channel) detail.push(`购票 ${transit.ticket_channel}`);
      out.push({
        key: item.key,
        day_no: day.day_no,
        kind: 'segment',
        label: segment.mode_label ?? MODE_LABELS[segment.mode] ?? segment.mode,
        text: `${from?.name ?? segment.from_key} → ${to?.name ?? segment.to_key}${segment.how ? ` · ${segment.how}` : ''}`,
        ...(item.slot ? { slot: item.slot } : {}),
        position: 'sub',
        ...(item.time ? { at: item.time } : {}),
        category: segment.mode === 'air' || segment.mode === 'road' ? '城际交通' : '当地交通',
        modes: [...(MODE_OPTIONS[segment.mode] ?? MODE_OPTIONS.within)],
        ref: item.ref,
        ...(detail.length > 0 ? { detail } : {}),
      });
      continue;
    }

    if (item.ref.startsWith('place:')) {
      const placeKey = item.ref.slice('place:'.length);
      const place = placeIndex.get(placeKey);
      if (!place) continue;
      const detail = detailOfPlace(trip, placeKey);
      const rawType = String(place.place_type ?? place.type);
      const placeType = rawType === 'air' ? 'airport' : rawType;
      const category = placeCategories[placeType];
      out.push({
        key: item.key,
        day_no: day.day_no,
        kind: 'spot',
        label: placeLabels[placeType] ?? '地点',
        text: place.name,
        ...(item.slot ? { slot: item.slot } : {}),
        position: 'sub',
        ...(item.time ? { at: item.time } : {}),
        ...(category ? { category } : {}),
        ref: item.ref,
        place_type: placeType,
        ...(detail.length > 0 ? { detail } : {}),
      });
    }
  }
  return out;
}

/**
 * 把整份行程摊平成节点序列（**按天、按当天时间顺序**）。
 *
 * @param trip 行程数据
 * @returns 节点序列（行程为空时返回空数组）
 */
export function buildLiveNodes(trip: TripData): LiveNode[] {
  const nodes: LiveNode[] = [];
  for (const day of trip.days) nodes.push(...planDayNodes(trip, day));
  return nodes;
}

/**
 * 某天的全部节点。
 *
 * @param nodes 节点序列
 * @param dayNo 行程日
 */
export function dayNodesOf(nodes: readonly LiveNode[], dayNo: number): LiveNode[] {
  return nodes.filter((node) => node.day_no === dayNo);
}

/**
 * 按小时推断当前时段（早餐 / 上午 / 午餐 / 下午 / 晚餐 / 晚上）。
 *
 * @param hour 0–23
 * @returns 时段键（与 `buildLiveNodes` 生成的 `slot` 一致）
 */
export function slotOfHour(hour: number): LiveSlot {
  if (hour < 9) return 'breakfast';
  if (hour < 12) return 'morning';
  if (hour < 14) return 'lunch';
  if (hour < 18) return 'afternoon';
  if (hour < 20) return 'dinner';
  return 'evening';
}

/** 两个 `YYYY-MM-DD` 相差的天数（首尾都算）。 */
export function dayOffset(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * 把定位（三级区间）落到一个具体节点。
 *
 * 顺序：`key` 命中 → 该时段第一个节点 → 当天第一个时段（`lead`）节点 →
 * 当天第一个节点。**绝不跨天**：定位说了哪一天，就只在那一天里找。
 *
 * @param nodes 节点序列
 * @param location 定位
 * @returns 命中的节点；该天没有节点时返回 null
 */
export function locateNode(
  nodes: readonly LiveNode[],
  location: LiveLocation | null | undefined,
): LiveNode | null {
  if (nodes.length === 0) return null;
  if (location) {
    const sameDay = nodes.filter((node) => node.day_no === location.day_no);
    if (sameDay.length === 0) return null;
    if (location.key) {
      const hit = sameDay.find((node) => node.key === location.key);
      if (hit) return hit;
    }
    if (location.slot) {
      const inSlot = sameDay.find((node) => node.slot === location.slot);
      if (inSlot) return inSlot;
    }
    const lead = sameDay.find((node) => node.position === 'lead');
    return lead ?? sameDay[0] ?? null;
  }
  return nodes[0] ?? null;
}

/**
 * 今天（或默认落点）对应第几天。
 *
 * @param trip 行程数据
 * @param now 当前时间
 */
export function todayDayNo(trip: TripData, now: Date = new Date()): number {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const first = trip.days[0]?.day_no ?? 1;
  const start = trip.meta.date_from;
  if (!start) return first;
  const offset = dayOffset(start, today);
  if (offset >= 0 && offset < trip.days.length) return trip.days[offset]?.day_no ?? first;
  return first;
}

/**
 * 推断「此刻应该停在哪一个节点」。
 *
 * 规则：今天落在行程区间内 → 用今天对应的那一天；否则用第 1 天。
 * 再按小时落到具体时段；该时段没有节点则退到当天第一个时段 / 当天第一个节点。
 *
 * @param trip 行程数据
 * @param nodes 节点序列（`buildLiveNodes` 的产物）
 * @param now 当前时间（默认 `new Date`，便于测试注入）
 * @returns 节点 key；没有节点时返回 null
 */
export function inferCurrentNodeKey(
  trip: TripData,
  nodes: readonly LiveNode[],
  now: Date = new Date(),
): string | null {
  if (nodes.length === 0) return null;
  const dayNo = todayDayNo(trip, now);
  const hit = locateNode(nodes, { day_no: dayNo, slot: slotOfHour(now.getHours()) });
  return hit?.key ?? nodes[0]?.key ?? null;
}

/**
 * 默认定位（用户还没点过任何节点时）。
 *
 * 【为什么默认是「天 + 时段」】用户没主动选时，记账应落在「今天此刻」的时段
 * 主线上；换天 / 换时段只在用户主动点选时发生。
 *
 * @param trip 行程数据
 * @param now 当前时间（默认 `new Date`）
 */
export function defaultLiveLocation(trip: TripData, now: Date = new Date()): LiveLocation {
  return { day_no: todayDayNo(trip, now), slot: slotOfHour(now.getHours()) };
}

/**
 * 当前节点的 key（定位优先；定位不可用或那天没节点时按此刻时间推断）。
 *
 * @param trip 行程数据
 * @param nodes 节点序列
 * @param location 设备本地定位
 * @param now 当前时间
 */
export function pickCurrentNodeKey(
  trip: TripData,
  nodes: readonly LiveNode[],
  location: LiveLocation | null | undefined,
  now: Date = new Date(),
): string | null {
  if (location) {
    const located = locateNode(nodes, location);
    // 定位落在别的天（那天没有节点）时不算命中 —— 交给时间推断，不能跨天凑一个。
    if (located && located.day_no === location.day_no) return located.key;
  }
  return inferCurrentNodeKey(trip, nodes, now);
}

/** 一个时段分组（`slot` 缺省 = 当天其他）。 */
export interface LiveGroup {
  /** 时段（`undefined` = 当天其他）。 */
  slot?: LiveSlot;
  /** 组标题（时段中文 / 当天其他）。 */
  label: string;
  /** 组内节点（按时间顺序）。 */
  nodes: LiveNode[];
}

/**
 * 某天的「时段 → 节点」分组（按时间轴节点顺序连续同 slot 归组）。
 *
 * 不再按 `LIVE_SLOT_ORDER` 二次分桶：时间轴若因显式时刻出现
 * 「上午 → 下午 → 上午」的合法顺序，分组也保持同一顺序。
 *
 * @param nodes 节点序列
 * @param dayNo 行程日
 * @returns 非空分组（无 slot 的节点按「当天其他」连续归组）
 */
export function groupLiveNodes(nodes: readonly LiveNode[], dayNo: number): LiveGroup[] {
  const groups: LiveGroup[] = [];
  for (const node of dayNodesOf(nodes, dayNo)) {
    const last = groups[groups.length - 1];
    if (last && last.slot === node.slot) {
      last.nodes.push(node);
      continue;
    }
    groups.push({
      ...(node.slot ? { slot: node.slot } : {}),
      label: node.slot ? LIVE_SLOT_LABELS[node.slot] : LIVE_OTHER_LABEL,
      nodes: [node],
    });
  }
  return groups;
}
