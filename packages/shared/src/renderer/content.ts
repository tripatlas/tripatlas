/**
 * 渲染内容函数（**唯一一份实现**）。
 * ---------------------------------------------------------------
 * 【同源渲染原则】
 * 本文件是**唯一**的渲染实现：
 * - Node 端：`renderTripHtml` 调用这些函数，产出静态 HTML（App 内 `dangerouslySetInnerHTML` 挂载）；
 * - 浏览器端：导出的 HTML 内联同一批函数的源码，由运行时脚本在用户改动数据区 JSON 后
 * **重新渲染**；Web 宿主（`TripSurface`）跑的是同一段脚本。
 * 两端跑的是**同一份代码**，因此"App 里看到的"必然等于"AI 侧预览的"。
 *
 * 【自包含约束】
 * 每个函数只能引用：自身参数、局部变量、以及运行时作用域内声明的自由变量
 * （`escapeHtml` / `formatYuan` / `assertIntegerAmount` / `avgOf` / `perPerson` /
 * `budgetItemAvg` / `summarizeBudget` / `summarizeBudgetByCategory` /
 * `filterBudgetItems` / `worldXY` + `../live` 的投影函数）。
 * 新增内联函数时**必须**同步 `runtimeProgram.ts` 的 `INLINE_RENDERERS`，
 * 否则浏览器端会 ReferenceError（回归用例见 `test/renderer/export-selfcontained.test.ts`）。
 *
 * 【日卡片排版】
 * 一天的正文按「早餐 → 上午 → 午餐 → 下午 → 晚餐 → 晚上」展开，交通段与景点
 * 插入它们所属的时段（归属由 `../live` 的 `planDayNodes` 判定，导出页、Web、App 共用）；
 * 判不出时段的落到「当天其他」。空时段不渲染。
 */

import type { CostCategory, Place, Segment, SegmentMode, TripData } from '../types/index.js';
import { escapeHtml, formatYuan } from './format.js';
// 金额展示口径只有 money 一份实现（`¥1,234` / `¥1,234.50`）。
import { avgOf, formatCents } from '../money/index.js';
// 这三个函数在渲染器运行时脚本里以"自由变量"形式被内联（同一份实现），此处显式导入。
import { budgetItemAvg, filterBudgetItems, summarizeBudget } from '../budget/index.js';
// 节点投影与时段字典：导出 HTML 的运行时也会内联它们（见 runtimeProgram.ts）。
import {
  LIVE_OTHER_LABEL,
  LIVE_SLOT_LABELS,
  LIVE_SLOT_ORDER,
  placeHighlights,
  placeNotes,
  planDayNodes,
  type LiveNode,
} from '../live/index.js';
import type { RenderContext } from './context.js';

/**
 * 行程子 Tab 的筛选条件。
 *
 * 【为什么没有 `mode`】需求明确「筛选栏去掉方式」，方式筛选连同图例一起去掉；
 * 留着字段只会让宿主以为还能按方式筛（点了没反应）。
 */
export interface DayFilter {
  /** 只看某一天。 */
  day_no?: number;
}

/** 费用 Tab 的筛选条件。 */
export interface CostFilter {
  /** 只看某一天。 */
  day_no?: number;
  /** 只看某个类别（与预算 / 账单共用的费用类别）。 */
  category?: CostCategory;
}

/**
 * 费用面板实际记账区块的逐笔数据（**宿主注入**）。
 *
 * 【为什么由宿主给，而不是渲染器自己取】
 * 实际支出是账单域（`Expense`，分），**不进 `TripData`**、不进分享 DTO。
 * 渲染器只能消费 `TripData`，因此这一块的数据走「宿主注入逐笔描述符 + 渲染器
 * 统一渲染机制」：区块标题与口径说明也由宿主提供 —— 导出 HTML / 分享页的宿主
 * 拿不到账单，自然连这些字样都不会出现在产物里。
 *
 * 【金额单位】全部是**分**（账单域单位）；渲染时经 `formatCents` 先换算再格式化，
 * 不做任何浮点中间运算。
 */
export interface CostActualEntry {
  /** 归属行程日（日期命中行程日时）；行程外 / 无日期缺省。 */
  day_no?: number;
  /** 原始发生日期（YYYY-MM-DD，可缺省）。 */
  date?: string;
  /** 账单类别（与预算共用 `CostCategory` 口径；旧值已归一）。 */
  category: string;
  /** 金额（整数分）。 */
  amount: number;
  /** 展示用备注（已去掉旧节点前缀）。 */
  note: string;
  /** 付款人显示名（可缺省）。 */
  paid_by?: string;
  /** 关联的预算项 id（找不到对应项时按未关联展示）。 */
  budget_item_id?: string;
  /** 关联的行程节点 key。 */
  node_key?: string;
}

/** 费用面板「实际记账」区块的数据（宿主注入；导出 / 分享不注入）。 */
export interface CostActuals {
  /** 区块标题（宿主提供，例如「实际记账」）。 */
  header: string;
  /** 区块口径说明（宿主提供；空串则不渲染）。 */
  note: string;
  /** 逐笔实际账单（宿主已按角色裁剪）。 */
  entries: CostActualEntry[];
}

/**
 * 建立 key → 地点 的索引。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出，
 * 且不得引用任何未内联的模块级标识符。
 */
export function indexPlaces(data: TripData): Record<string, Place> {
  const map: Record<string, Place> = {};
  for (const place of data.places) {
    map[place.key] = place;
  }
  return map;
}

/**
 * 取某段交通对应的公交/班线明细。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function transitOf(data: TripData, segment: Segment): string {
  const detail = data.transit_details[`${segment.day_no}|${segment.from_key}>${segment.to_key}`];
  if (!detail) return '';
  const parts: string[] = [];
  if (detail.line) parts.push(`<div class="line2"><b>线路/班次</b>：${escapeHtml(detail.line)}</div>`);
  if (detail.first_last) {
    parts.push(`<div class="time2"><b>首末班</b>：${escapeHtml(detail.first_last)}</div>`);
  }
  if (detail.ticket_channel) {
    parts.push(`<div class="buy2"><b>购票/预约</b>：${escapeHtml(detail.ticket_channel)}</div>`);
  }
  return parts.join('');
}

/**
 * 渲染总览 KPI 网格。
 */
export function renderKpis(ctx: RenderContext, data: TripData): string {
  const kpis = data.overview.kpis;
  if (kpis.length === 0) return '';
  return kpis
    .map((kpi) => {
      const hint = kpi.hint ? ` · ${escapeHtml(kpi.hint)}` : '';
      return `<div class="kpi"><b>${escapeHtml(kpi.value)}</b><span>${escapeHtml(kpi.label)}${hint}</span></div>`;
    })
    .join('');
}

/**
 * 渲染路线条（起点 → 各地 → 返回）。
 */
export function renderRouteBar(ctx: RenderContext, data: TripData): string {
  const nodes = data.overview.route;
  if (nodes.length === 0) return '';
  return nodes
    .map((node) => `<span class="rn rn-${node.kind}">${escapeHtml(node.name)}</span>`)
    .join('<i>→</i>');
}

/**
 * 渲染决策说明。
 */
export function renderDecisions(ctx: RenderContext, data: TripData): string {
  const decisions = data.overview.decisions;
  if (decisions.length === 0) return '';
  return `<ul class="decisions">${decisions
    .map((text) => `<li>${escapeHtml(text)}</li>`)
    .join('')}</ul>`;
}

/**
 * 渲染住宿分站卡。
 */
export function renderStayList(ctx: RenderContext, data: TripData): string {
  if (data.stays.length === 0) return '<p class="tiny">暂无住宿安排</p>';
  return data.stays
    .map((stay) => {
      const rows: string[] = [];
      if (stay.area) rows.push(`<div class="stayrow"><b>推荐片区</b><div>${escapeHtml(stay.area)}</div></div>`);
      if (stay.price_range) {
        rows.push(`<div class="stayrow"><b>参考价/晚</b><div>${escapeHtml(stay.price_range)}</div></div>`);
      }
      if (stay.reason) {
        rows.push(`<div class="stayrow"><b>选择理由</b><div>${escapeHtml(stay.reason)}</div></div>`);
      }
      if (stay.hotels && stay.hotels.length > 0) {
        rows.push(
          `<div class="stayrow"><b>参考住宿</b><div>${escapeHtml(stay.hotels.join('、'))}</div></div>`,
        );
      }
      return `<div class="staycard"><div class="stayhd">${escapeHtml(stay.city)} ${stay.nights} 晚</div>${rows.join('')}</div>`;
    })
    .join('');
}

/**
 * 渲染特别提醒列表。
 */
export function renderReminderList(ctx: RenderContext, data: TripData): string {
  if (data.reminders.length === 0) return '<p class="tiny">暂无特别提醒</p>';
  return `<ul class="tips">${data.reminders
    .map(
      (reminder) =>
        `<li><b>${escapeHtml(reminder.category)}：</b>${escapeHtml(reminder.content)}</li>`,
    )
    .join('')}</ul>`;
}

/**
 * 渲染一个景点 chip（`.spot[data-key]` 是地图联动与就地编辑的锚点）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param data 行程数据
 * @param key 地点 key
 */
export function spotHtml(data: TripData, key: string): string {
  const place = data.places.find((item) => item.key === key);
  const name = place ? place.name : key;
  const rating = data.ratings[key];
  if (!rating) {
    return `<span class="spot spot-link" data-key="${escapeHtml(key)}" role="button" tabindex="0">${escapeHtml(name)}</span>`;
  }
  const skipClass = rating.verdict === '可跳过' ? ' skip' : '';
  const score = rating.score ? `<i class="st">★${escapeHtml(rating.score)}</i>` : '';
  const verdictClass =
    rating.verdict === '必去' ? ' vd-must' : rating.verdict === '可跳过' ? ' vd-skip' : ' vd-good';
  const verdict = rating.verdict
    ? `<i class="vd${verdictClass}">${escapeHtml(rating.verdict)}</i>`
    : '';
  const title = [
    rating.score ? `口碑 ★${rating.score}` : '',
    rating.platform ?? '',
    rating.verdict ?? '',
    rating.duration ? `建议 ${rating.duration}` : '',
    rating.ticket ?? '',
    rating.evidence ?? '',
  ]
    .filter((part) => part !== '')
    .join('｜');
  return (
    `<span class="spot spot-link${skipClass}" data-key="${escapeHtml(key)}" role="button" tabindex="0" title="${escapeHtml(title)}">` +
    `${escapeHtml(name)}${score}${verdict}</span>`
  );
}

/**
 * 渲染一条交通段（`.mini[data-from][data-to]` 是地图联动与就地编辑的锚点）。
 *
 * `怎么坐 / 班线 / 提醒` 折进 `<details>`：长段默认收起，行高稳定（需求 1.7）。
 * 耗时与费用留在摘要行（扫一眼就知道这一趟多久、多少钱）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据
 * @param segment 交通段
 */
export function segmentHtml(ctx: RenderContext, data: TripData, segment: Segment): string {
  const placeMap = indexPlaces(data);
  const from = placeMap[segment.from_key];
  const to = placeMap[segment.to_key];
  const fromName = from ? from.name : segment.from_key;
  const toName = to ? to.name : segment.to_key;
  const metaParts: string[] = [];
  if (segment.duration) {
    metaParts.push(`<span class="mchip"><b>耗时</b>${escapeHtml(segment.duration)}</span>`);
  }
  if (segment.cost_text) {
    metaParts.push(`<span class="mchip"><b>费用</b>${escapeHtml(segment.cost_text)}</span>`);
  }
  const meta = metaParts.length > 0 ? `<div class="meta2">${metaParts.join('')}</div>` : '';
  const how = segment.how ? `<div class="how2"><b>怎么坐</b>${escapeHtml(segment.how)}</div>` : '';
  const alert = segment.alert
    ? `<div class="cny2"><b>特别提醒</b>${escapeHtml(segment.alert)}</div>`
    : '';
  const more = how + transitOf(data, segment) + alert;
  return (
    `<div class="mini t-${segment.mode}" data-mode="${segment.mode}"` +
    ` data-segment-id="${escapeHtml(segment.id)}"` +
    ` data-from="${escapeHtml(segment.from_key)}" data-to="${escapeHtml(segment.to_key)}">` +
    `<div class="top"><span class="mini-mode">${escapeHtml(
      ctx.segmentModeLabels[segment.mode] ?? segment.mode,
    )}</span><span class="mini-route">${escapeHtml(fromName)}<i class="arr" aria-hidden="true">→</i>${escapeHtml(toName)}</span></div>` +
    meta +
    (more === ''
      ? ''
      : `<details class="more2"><summary>怎么坐 / 提醒</summary><div class="more-body">${more}</div></details>`) +
    `</div>`
  );
}

/**
 * 渲染一个节点（时段正文 / 交通段 / 景点）。
 *
 * 每个节点都带 `data-live-node`：宿主的「记一笔」叠加层按它挂按钮与小计，
 * 因此筛选重画后重新挂载即可自愈（不需要宿主自己维护节点列表）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据
 * @param node 投影后的节点
 * @param hideLabel 时段标题已展示同一名称时隐藏节点重复标签
 */
export function renderLiveNode(
  ctx: RenderContext,
  data: TripData,
  node: LiveNode,
  hideLabel = false,
): string {
  const detail = node.detail ?? [];
  if (node.kind === 'spot') {
    const ref = node.ref ?? '';
    const placeKey = ref.indexOf('place:') === 0 ? ref.slice('place:'.length) : node.text;
    const highlights = placeHighlights(data, placeKey);
    const metaParts: string[] = [];
    if (highlights.duration) {
      metaParts.push(`<span class="mchip"><b>建议</b>${escapeHtml(highlights.duration)}</span>`);
    }
    if (highlights.ticket) {
      metaParts.push(`<span class="mchip"><b>门票</b>${escapeHtml(highlights.ticket)}</span>`);
    }
    const meta = metaParts.length > 0 ? `<div class="meta2">${metaParts.join('')}</div>` : '';
    const notes = placeNotes(data, placeKey);
    // 景点标题行已展示评分 / 取舍 / 建议时长 / 门票，展开区只放不重复的长文本说明。
    const more =
      notes.length === 0
        ? ''
        : `<details class="more2"><summary>看点与贴士</summary><ul class="livedetail">${notes
            .map((line) => `<li>${escapeHtml(line)}</li>`)
            .join('')}</ul></details>`;
    return (
      `<li class="livenode sub" data-live-node="${escapeHtml(node.key)}" data-kind="spot">` +
      `<div class="noderow"><div class="nodebody">${spotHtml(data, placeKey)}${meta}${more}</div></div>` +
      `</li>`
    );
  }
  if (node.kind === 'segment') {
    const ref = node.ref ?? '';
    const segments = data.segments.filter((item) => `segment:${item.id}` === ref);
    const segment = segments.length > 0 ? segments[0] : undefined;
    return (
      `<li class="livenode sub" data-live-node="${escapeHtml(node.key)}" data-kind="segment">` +
      `<div class="noderow">${segment ? segmentHtml(ctx, data, segment) : escapeHtml(node.text)}</div>` +
      `</li>`
    );
  }
  const leadClass = node.kind === 'meal' ? 'lead meal' : 'lead';
  return (
    `<li class="livenode ${leadClass}" data-live-node="${escapeHtml(node.key)}" data-kind="${node.kind}">` +
    `<div class="noderow">` +
    (hideLabel ? '' : `<span class="nodelab">${escapeHtml(node.label)}</span>`) +
    `<div class="livebody"><p>${escapeHtml(node.text)}</p></div>` +
    `</div>` +
    (detail.length === 0
      ? ''
      : `<ul class="livedetail">${detail.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`) +
    `</li>`
  );
}

/**
 * 把某天的节点按「时段分组」（空时段不出现；末组可能是「当天其他」）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param nodes 当天节点（`planDayNodes` 的产物）
 */
export function groupDayNodes(
  nodes: readonly LiveNode[],
): Array<{ slot: string; label: string; nodes: LiveNode[] }> {
  const groups: Array<{ slot: string; label: string; nodes: LiveNode[] }> = [];
  for (const slot of LIVE_SLOT_ORDER) {
    const items = nodes.filter((node) => node.slot === slot);
    if (items.length > 0) groups.push({ slot, label: LIVE_SLOT_LABELS[slot], nodes: items });
  }
  const loose = nodes.filter((node) => node.slot === undefined);
  if (loose.length > 0) groups.push({ slot: 'other', label: LIVE_OTHER_LABEL, nodes: loose });
  return groups;
}

/**
 * 渲染行程日卡片列表（行程子 Tab 的主体：时段 → 节点的时间顺序排版）。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据
 * @param filter 日期筛选（只保留指定一天）
 */
export function renderDayCards(ctx: RenderContext, data: TripData, filter?: DayFilter): string {
  const days = data.days.filter((day) => {
    if (filter !== undefined && filter.day_no !== undefined && day.day_no !== filter.day_no) {
      return false;
    }
    return true;
  });
  if (days.length === 0) return '<p class="tiny">当前筛选下没有行程日</p>';

  const cards: string[] = [];
  for (const day of days) {
    const nodes = planDayNodes(data, day);
    const groups = groupDayNodes(nodes);
    const groupHtml = groups
      .map((group) => {
        const items = group.nodes
          .map((node) => {
            const hideLabel =
              node.kind !== 'spot' && node.kind !== 'segment' && node.label === group.label;
            return renderLiveNode(ctx, data, node, hideLabel);
          })
          .join('');
        return (
          `<li class="livegrp" data-live-group="${escapeHtml(group.slot)}">` +
          `<div class="livegrphead"><span class="lab">${escapeHtml(group.label)}</span>` +
          `<span class="grpsum" data-live-group-sum="${escapeHtml(group.slot)}"></span></div>` +
          `<ul class="livenodes">${items}</ul>` +
          `</li>`
        );
      })
      .join('');
    const note = day.note ? `<div class="daynote">${escapeHtml(day.note)}</div>` : '';
    cards.push(
      `<article class="daycard" data-d="${day.day_no}">` +
        `<header class="dayhd"><span class="dbadge">D${day.day_no}</span><h2>${escapeHtml(
          day.title,
        )}</h2></header>` +
        `<ol class="slots">${groupHtml}</ol>` +
        note +
        `<footer class="dayfoot"><span class="daysum" data-live-day-sum></span></footer>` +
        `</article>`,
    );
  }
  return cards.join('');
}

/** 地图点击看板的展示模型（字段名刻意中性，宿主只负责摆放，不重画内容）。 */
export interface PlaceCard {
  title: string;
  lines: string[];
  link?: { label: string; href: string };
}

/**
 * 构建地图点击看板的内容（**唯一一份实现**）。
 *
 * 导出 HTML 的运行时与 App 内的 MapView 都消费这个函数的结果：
 * 前者生成 InfoWindow，后者以纯文本节点摆放，宿主不直接读行程正文字段。
 *
 * @param data 行程数据（唯一真源）
 * @param key 地点 key
 */
export function buildPlaceCard(data: TripData, key: string): PlaceCard {
  const place = data.places.find((item) => item.key === key);
  if (!place) return { title: '', lines: [] };
  const info = data.place_infos[key];
  const rating = data.ratings[key];
  const lines: string[] = [];
  const ratingParts: string[] = [];
  if (rating?.score) ratingParts.push(`口碑 ★${rating.score}`);
  if (rating?.verdict) ratingParts.push(rating.verdict);
  if (rating?.duration) ratingParts.push(`建议 ${rating.duration}`);
  if (ratingParts.length > 0) lines.push(ratingParts.join(' · '));
  if (info?.desc) lines.push(info.desc);
  if (info?.food) lines.push(`吃什么：${info.food}`);
  if (info?.ticket_note) lines.push(`票务：${info.ticket_note}`);
  return {
    title: place.name,
    lines,
    ...(info?.guide_url ? { link: { label: '详细攻略 ↗', href: info.guide_url } } : {}),
  };
}

/**
 * 费用汇总里的预算筛选。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param data 行程数据
 * @param filter 日期 / 类别筛选
 */
export function costFilteredBudget(
  data: TripData,
  filter?: CostFilter,
): ReturnType<typeof filterBudgetItems> {
  return filterBudgetItems(data.budget_items, {
    ...(filter?.day_no !== undefined ? { day_no: filter.day_no } : {}),
    ...(filter?.category !== undefined ? { category: filter.category } : {}),
  });
}

/**
 * 当前筛选下的实际账单（日期与类别对预算、实际两块同时生效）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param actuals 宿主注入的实际数据
 * @param filter 日期 / 类别筛选
 */
export function costFilteredActualEntries(
  actuals: CostActuals,
  filter?: CostFilter,
): CostActualEntry[] {
  return actuals.entries.filter((entry) => {
    if (filter?.day_no !== undefined && entry.day_no !== filter.day_no) return false;
    if (filter?.category !== undefined && entry.category !== filter.category) return false;
    return true;
  });
}

/**
 * 某个预算项已关联的实际金额（分）；没有关联账单时返回 `undefined`。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function actualSumForItem(entries: readonly CostActualEntry[], itemId: string | undefined): number | undefined {
  if (!itemId) return undefined;
  let sum = 0;
  let hit = false;
  for (const entry of entries) {
    if (entry.budget_item_id === itemId) {
      sum += entry.amount;
      hit = true;
    }
  }
  return hit ? sum : undefined;
}

/**
 * 某个类别在当前筛选下的实际金额（分，含未关联账单）；没有账单时返回 `undefined`。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function actualSumForCategory(entries: readonly CostActualEntry[], category: string): number | undefined {
  let sum = 0;
  let hit = false;
  for (const entry of entries) {
    if (entry.category === category) {
      sum += entry.amount;
      hit = true;
    }
  }
  return hit ? sum : undefined;
}

/**
 * 渲染费用概览：预算估算（均价为主 + 区间 + 人均）；有实际数据时并列实际已记。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function renderCostSummary(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const summary = summarizeBudget(rows, data.meta.travelers);
  const budget =
    `<div class="costkpi costkpi--budget">` +
    `<span class="costkpi-label">预计花费（均价）</span>` +
    `<b class="costkpi-main">${escapeHtml(formatYuan(summary.avg))}</b>` +
    `<span class="costkpi-sub">节俭 ${escapeHtml(formatYuan(summary.low))} — 舒适 ${escapeHtml(formatYuan(summary.high))}</span>` +
    `<span class="costkpi-sub">人均 ${escapeHtml(formatYuan(summary.per_person))}（${summary.travelers} 人）</span>` +
    `</div>`;
  if (!actuals) return budget;
  const entries = costFilteredActualEntries(actuals, filter);
  let total = 0;
  for (const entry of entries) total += entry.amount;
  const ratio =
    summary.avg > 0 ? Math.round((total / (summary.avg * 100)) * 1000) / 10 : null;
  const actual =
    `<div class="costkpi costkpi--actual">` +
    `<span class="costkpi-label">${escapeHtml(actuals.header)}</span>` +
    `<b class="costkpi-main">${escapeHtml(formatCents(total))}</b>` +
    `<span class="costkpi-sub">${entries.length} 笔${ratio === null ? '' : ` · 约为预算均价的 ${ratio}%`}</span>` +
    `</div>`;
  return budget + actual;
}

/**
 * 当前筛选下的日期集合（费用筛选「日期 ∩ 类型」的唯一推导实现）。
 *
 * 【为什么收进渲染器】筛选 chip 在渲染器里（导出 HTML 与 Web 共用），
 * 地图（宿主）需要同一套「哪些天还在筛选里」——各写一份必然漂移：
 * 明细是三行、地图却画五天的路段。
 *
 * @param data 行程数据
 * @param filter 费用筛选（日期 / 类型，取交集）
 * @returns 命中的行程日（顺序按 `data.days`）
 */
export function costFilterDays(data: TripData, filter?: CostFilter): number[] {
  const rows = filterBudgetItems(data.budget_items, {
    ...(filter?.day_no !== undefined ? { day_no: filter.day_no } : {}),
    ...(filter?.category !== undefined ? { category: filter.category } : {}),
  });
  const hit: Record<string, boolean> = {};
  for (const row of rows) hit[String(row.day_no)] = true;
  const out: number[] = [];
  for (const day of data.days) {
    if (hit[String(day.day_no)]) out.push(day.day_no);
  }
  return out;
}

/**
 * 渲染费用明细（预算）：按天分组的列表。
 *
 * 天头给出天数 / 日期与当天均价（有实际数据时附当天实际合计），
 * 每项只显示项目名 + 类别 + 均价；仅当节俭价 ≠ 舒适价时补充区间小字。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据
 * @param filter 日期 / 类型筛选（取交集）
 * @param actuals 宿主注入的实际数据（缺省 → 不渲染实际关联与当天实际）
 */
export function renderCostDetail(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const dayTitle: Record<number, string> = {};
  const dayActual: Record<string, number> = {};
  for (const day of data.days) dayTitle[day.day_no] = day.title;
  const entries = actuals ? costFilteredActualEntries(actuals, filter) : [];
  for (const entry of entries) {
    if (typeof entry.day_no === 'number') {
      const key = String(entry.day_no);
      dayActual[key] = (dayActual[key] ?? 0) + entry.amount;
    }
  }

  const html: string[] = [];
  let lastDay = -1;
  let open = false;
  for (const row of rows) {
    if (row.day_no !== lastDay) {
      if (open) html.push('</ul></section>');
      lastDay = row.day_no;
      open = true;
      const title = dayTitle[row.day_no] ?? '';
      const shortTitle = title.split(' · ')[0] ?? title;
      let dayLow = 0;
      let dayHigh = 0;
      for (const item of rows) {
        if (item.day_no === row.day_no) {
          dayLow += item.low;
          dayHigh += item.high;
        }
      }
      let sumText = `预算均价 ${escapeHtml(formatYuan(avgOf(dayLow, dayHigh)))}`;
      if (actuals) {
        const spentToday = dayActual[String(row.day_no)];
        sumText += ` · 实际 ${spentToday === undefined ? '—' : escapeHtml(formatCents(spentToday))}`;
      }
      html.push(
        `<section class="costday" data-day="${row.day_no}">` +
          `<header class="costdayhd"><span class="costday-title">D${row.day_no}${
            shortTitle ? ` · ${escapeHtml(shortTitle)}` : ''
          }</span><span class="costday-sum">${sumText}</span></header>` +
          `<ul class="costlist">`,
      );
    }
    const itemAvg = budgetItemAvg(row);
    const subs: string[] = [];
    if (row.low !== row.high) {
      subs.push(
        `<span class="costitem-range">区间 ${escapeHtml(formatYuan(row.low))} – ${escapeHtml(
          formatYuan(row.high),
        )}</span>`,
      );
    }
    if (actuals) {
      const spent = actualSumForItem(entries, row.id);
      if (spent !== undefined) {
        const diff = spent - itemAvg * 100;
        const diffText =
          diff > 0
            ? `超 ${formatCents(diff)}`
            : diff < 0
              ? `余 ${formatCents(-diff)}`
              : '持平';
        subs.push(
          `<span class="costitem-actual">已记 ${escapeHtml(formatCents(spent))}</span>` +
            `<span class="costitem-diff${diff > 0 ? ' is-over' : ''}">${escapeHtml(diffText)}</span>`,
        );
      }
    }
    const idAttr = row.id ? ` data-budget-id="${escapeHtml(row.id)}"` : '';
    html.push(
      `<li class="costitem"${idAttr}>` +
        `<div class="costitem-main"><span class="costcat">${escapeHtml(row.category)}</span>` +
        `<span class="costitem-name">${escapeHtml(row.item)}</span>` +
        `<span class="costitem-amt">${escapeHtml(formatYuan(itemAvg))}</span></div>` +
        (subs.length > 0 ? `<div class="costitem-sub">${subs.join('')}</div>` : '') +
        (row.note ? `<p class="costitem-note">${escapeHtml(row.note)}</p>` : '') +
        `</li>`,
    );
  }
  if (open) html.push('</ul></section>');
  if (rows.length === 0) html.push(`<p class="cost-empty">当前筛选下没有预算条目</p>`);
  return html.join('');
}

/**
 * 渲染分类汇总（预算均价 / 区间 + 同类别实际合计）。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function renderCostTypeSummary(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const summary = summarizeBudget(rows, data.meta.travelers);
  const entries = actuals ? costFilteredActualEntries(actuals, filter) : [];
  const totalAvg = summary.avg;
  const html = summary.by_category
    .map((row) => {
      const pct = totalAvg > 0 ? Math.max(4, Math.round((row.avg / totalAvg) * 100)) : 0;
      const spent = actuals ? actualSumForCategory(entries, row.category) : undefined;
      const act = actuals
        ? `<span class="costcat-act">${spent === undefined ? '—' : `实 ${escapeHtml(formatCents(spent))}`}</span>`
        : '';
      const range =
        row.low !== row.high
          ? `<small>${escapeHtml(formatYuan(row.low))} – ${escapeHtml(formatYuan(row.high))}</small>`
          : '';
      return (
        `<div class="costcatrow">` +
        `<span class="costcatname">${escapeHtml(row.category)}</span>` +
        `<span class="costcatbar"><i style="width:${pct}%"></i></span>` +
        `<span class="costcatval"><b>${escapeHtml(formatYuan(row.avg))}</b>${range}</span>` +
        act +
        `</div>`
      );
    })
    .join('');
  return html === '' ? `<p class="cost-empty">当前筛选下没有预算类别</p>` : html;
}

/**
 * 费用概览里的筛选口径说明：当前筛选命中预算项数与账单笔数。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function renderCostOverviewMeta(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const count = `<span>预算项 <b>${rows.length}</b> 项</span>`;
  if (!actuals) return count;
  const entries = costFilteredActualEntries(actuals, filter);
  return `${count}<span>账单 <b>${entries.length}</b> 笔</span>`;
}

/**
 * 渲染「实际记账」区块（仅宿主注入实际数据时产出；导出 / 分享为空串）。
 *
 * 逐笔列出全部账单（含手动记账、购物 / 娱乐 / 其他），按行程日分组；
 * 日期不在行程区间内的归入「行程外」并显示原日期。
 *
 * ⚠️ 本函数会被**内联**进导出 HTML 的运行时脚本，因此必须导出。
 */
export function renderCostActualSection(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  if (!actuals) return '';
  const entries = costFilteredActualEntries(actuals, filter);
  const budgetById: Record<string, { category: string; item: string }> = {};
  for (const item of data.budget_items) {
    if (typeof item.id === 'string' && item.id !== '') {
      budgetById[item.id] = { category: item.category, item: item.item };
    }
  }
  let total = 0;
  for (const entry of entries) total += entry.amount;
  const head =
    `<div class="costactual-hd"><span class="secttl">${escapeHtml(actuals.header)}</span>` +
    `<span class="costactual-sum">${entries.length} 笔 · ${escapeHtml(formatCents(total))}</span></div>` +
    (actuals.note !== '' ? `<p class="tiny costactual-note">${escapeHtml(actuals.note)}</p>` : '');
  if (entries.length === 0) {
    return `<section class="costactual" data-testid="cost-actuals">${head}<p class="cost-empty">当前筛选下还没有记账</p></section>`;
  }

  const knownDays: number[] = [];
  for (const day of data.days) knownDays.push(day.day_no);
  const byDay: Record<string, CostActualEntry[]> = {};
  const outside: CostActualEntry[] = [];
  for (const entry of entries) {
    if (typeof entry.day_no === 'number' && knownDays.indexOf(entry.day_no) >= 0) {
      const key = String(entry.day_no);
      if (!byDay[key]) byDay[key] = [];
      byDay[key]?.push(entry);
    } else {
      outside.push(entry);
    }
  }

  const renderItems = (list: CostActualEntry[], showDate: boolean): string =>
    list
      .map((entry) => {
        const parts: string[] = [];
        if (showDate && entry.date) parts.push(escapeHtml(entry.date));
        if (entry.paid_by) parts.push(escapeHtml(entry.paid_by));
        let link = '未关联';
        if (entry.budget_item_id) {
          const item = budgetById[entry.budget_item_id];
          link = item
            ? `关联预算：${escapeHtml(item.category)} · ${escapeHtml(item.item)}`
            : '原预算项已变更';
        } else if (entry.node_key) {
          link = '关联行程节点';
        }
        parts.push(link);
        const idAttr = entry.budget_item_id
          ? ` data-budget-id="${escapeHtml(entry.budget_item_id)}"`
          : '';
        return (
          `<li class="actitem"${idAttr}>` +
          `<span class="costcat">${escapeHtml(entry.category)}</span>` +
          `<span class="actitem-body"><span class="actitem-note">${escapeHtml(
            entry.note || entry.category,
          )}</span><span class="actitem-meta">${parts.join(' · ')}</span></span>` +
          `<span class="actitem-amt">${escapeHtml(formatCents(entry.amount))}</span></li>`
        );
      })
      .join('');

  const groups: string[] = [];
  for (const day of data.days) {
    const list = byDay[String(day.day_no)];
    if (!list || list.length === 0) continue;
    let sum = 0;
    for (const entry of list) sum += entry.amount;
    const shortTitle = (day.title || '').split(' · ')[0] || '';
    groups.push(
      `<section class="costday" data-day="${day.day_no}">` +
        `<header class="costdayhd"><span class="costday-title">D${day.day_no}${
          shortTitle ? ` · ${escapeHtml(shortTitle)}` : ''
        }</span><span class="costday-sum">${escapeHtml(formatCents(sum))}</span></header>` +
        `<ul class="actlist">${renderItems(list, false)}</ul></section>`,
    );
  }
  if (outside.length > 0) {
    let sum = 0;
    for (const entry of outside) sum += entry.amount;
    groups.push(
      `<section class="costday" data-day="outside">` +
        `<header class="costdayhd"><span class="costday-title">行程外</span><span class="costday-sum">${escapeHtml(
          formatCents(sum),
        )}</span></header>` +
        `<ul class="actlist">${renderItems(outside, true)}</ul></section>`,
    );
  }
  return `<section class="costactual" data-testid="cost-actuals">${head}${groups.join('')}</section>`;
}

/**
 * 渲染"计费口径"说明条（收在费用概览卡的可展开区里）。
 */
export function renderCostScope(ctx: RenderContext, data: TripData): string {
  const travelers = data.meta.travelers;
  return (
    `计费口径：共 <b>${travelers} 人</b>；机票 / 门票 / 餐饮 / 当地交通按 ${travelers} 人计；` +
    `住宿按整间计价（<b>不随人数翻倍</b>）。此处为<b>预算估算</b>，与实际支出分开统计、不相加。`
  );
}

/**
 * 筛选条件是否保留某段交通（地图与降级示意图共用同一套口径）。
 *
 * @param segment 交通段
 * @param filter 筛选条件
 */
export function segmentMatchesFilter(
  segment: { day_no: number; mode: SegmentMode | string },
  filter: { day_no?: number; mode?: string; days?: number[] } | null | undefined,
): boolean {
  if (!filter) return true;
  const byDay = typeof filter.day_no === 'number' && filter.day_no > 0;
  const byMode = typeof filter.mode === 'string' && filter.mode !== '';
  const hasDays = Array.isArray(filter.days);
  if (!byDay && !byMode && !hasDays) return true;
  if (byDay && segment.day_no !== filter.day_no) return false;
  if (byMode && segment.mode !== filter.mode) return false;
  if (hasDays) {
    const days = filter.days ?? [];
    if (days.indexOf(segment.day_no) < 0) return false;
  }
  return true;
}
