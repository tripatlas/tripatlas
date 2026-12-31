/**
 * 渲染内容函数（**唯一一份实现**）。
 * ---------------------------------------------------------------
 * 【同源渲染原则】
 * 本文件是**唯一**的渲染实现：
 * - Node 端：`renderTripHtml` 调用这些函数，产出静态 HTML（App 内 `dangerouslySetInnerHTML` 挂载）；
 * - 浏览器端：渲染产物内联同一批函数的源码，由运行时脚本在用户改动数据区 JSON 后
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
 * 一天的正文严格按编译器产出的 `day.timeline` 展开（`../live` 的 `planDayNodes` 投影，
 * 分享页、Web、App 共用）；连续相同时段归为一组，不再二次按固定枚举分桶。空时段不渲染。
 */

import type { CostCategory, Place, Segment, SegmentMode, TripData } from '../types/index.js';
import { escapeHtml, formatYuan, sanitizeHttpUrl } from './format.js';
// 金额展示口径只有 money 一份实现（`¥1,234` / `¥1,234.50`）。
import { avgOf, formatCents } from '../money/index.js';
// 这三个函数在渲染器运行时脚本里以"自由变量"形式被内联（同一份实现），此处显式导入。
import { budgetItemAvg, filterBudgetItems, summarizeBudget } from '../budget/index.js';
// 节点投影与时段字典：渲染器运行时也会内联它们（见 runtimeProgram.ts）。
import {
  LIVE_SLOT_LABELS,
  planDayNodes,
  resolveExpenseAttribution,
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
  /** 费用明细「隐藏未记账」开关（仅影响明细列表，不影响概览 / 分类汇总）。 */
  hide_unspent?: boolean;
}

/**
 * 费用面板实际记账区块的逐笔数据（**宿主注入**）。
 *
 * 【为什么由宿主给，而不是渲染器自己取】
 * 实际支出是账单域（`Expense`，分），**不进 `TripData`**、不进分享 DTO。
 * 渲染器只能消费 `TripData`，因此这一块的数据走「宿主注入逐笔描述符 + 渲染器
 * 统一渲染机制」：区块标题与口径说明也由宿主提供 —— 分享页的宿主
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
  /** 账单创建时间（ISO 8601，可缺省；用于同日账单的记账先后排序）。 */
  created_at?: string;
  /** 账单类别（与预算共用 `CostCategory` 口径）。 */
  category: string;
  /** 金额（整数分）。 */
  amount: number;
  /** 展示用备注。 */
  note: string;
  /** 付款人显示名（可缺省）。 */
  paid_by?: string;
  /** 关联的预算项 id（找不到对应项时按未关联展示）。 */
  budget_item_id?: string;
  /** 关联的行程节点 key。 */
  node_key?: string;
}

/** 费用面板「实际记账」区块的数据（宿主注入；分享页不注入）。 */
export interface CostActuals {
  /** 宿主按完整账单口径校验过的可比项目；筛选后的部分账单不能重新判为可比。 */
  comparableItemIds?: string[];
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
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出，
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
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 */
export function transitOf(data: TripData, segment: Segment): { timing: string; more: string } {
  const detail = data.transit_details[`${segment.day_no}|${segment.from_key}>${segment.to_key}`];
  if (!detail) return { timing: '', more: '' };
  const parts: string[] = [];
  if (detail.line) parts.push(`<div class="line2"><b>线路/班次</b>：${escapeHtml(detail.line)}</div>`);
  if (detail.ticket_channel) {
    parts.push(`<div class="buy2"><b>购票/预约</b>：${escapeHtml(detail.ticket_channel)}</div>`);
  }
  return {
    timing: detail.first_last ? `<div class="time2"><b>首末班</b>${escapeHtml(detail.first_last)}</div>` : '',
    more: parts.join(''),
  };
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
  return `<ul class="decisions" data-overview-part="decisions">${decisions
    .map((text) => `<li>${escapeHtml(text)}</li>`)
    .join('')}</ul>`;
}

/**
 * 渲染住宿分站卡。
 */
export function renderStayList(ctx: RenderContext, data: TripData): string {
  if (data.stays.length === 0) return '<p class="tiny">暂无住宿安排</p>';
  return data.stays
    .map((stay, index) => {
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
      return `<div class="staycard" data-stay-index="${index}"><div class="stayhd">${escapeHtml(stay.city)} ${stay.nights} 晚</div>${rows.join('')}</div>`;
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
      (reminder, index) =>
        `<li data-reminder-index="${index}"><b>${escapeHtml(reminder.category)}：</b>${escapeHtml(reminder.content)}</li>`,
    )
    .join('')}</ul>`;
}

/**
 * 渲染一个景点 chip（`.spot[data-key]` 是地图联动与就地编辑的锚点）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
 * 首末班与明确提醒常显，乘车说明、票价和购票信息在原地展开。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
  const duration = segment.duration ? `<span class="mini-duration">${escapeHtml(segment.duration)}</span>` : '';
  const cost = segment.cost_text ? `<div class="buy2"><b>费用</b>${escapeHtml(segment.cost_text)}</div>` : '';
  const how = segment.how ? `<div class="how2"><b>怎么坐</b>${escapeHtml(segment.how)}</div>` : '';
  const alert = segment.alert
    ? `<div class="cny2"><b>特别提醒</b>${escapeHtml(segment.alert)}</div>`
    : '';
  const transit = transitOf(data, segment);
  const more = how + transit.more + cost;
  return (
    `<div class="mini t-${segment.mode}" role="button" aria-pressed="false" tabindex="0" data-mode="${segment.mode}"` +
    ` data-segment-id="${escapeHtml(segment.id)}"` +
    ` data-from="${escapeHtml(segment.from_key)}" data-to="${escapeHtml(segment.to_key)}">` +
    `<div class="top"><span class="mini-mode">${escapeHtml(
      segment.mode_label ?? ctx.segmentModeLabels[segment.mode] ?? segment.mode,
    )}</span>${duration}</div><div class="mini-route">${escapeHtml(fromName)}<i class="arr" aria-hidden="true">→</i>${escapeHtml(toName)}</div>` +
    transit.timing + alert +
    (more === ''
      ? ''
      : `<details class="more2" data-segment-details><summary>怎么坐</summary><div class="more-body">${more}</div></details>`) +
    `</div>`
  );
}

/**
 * 渲染一个节点（时段正文 / 交通段 / 景点）。
 *
 * 每个节点都带 `data-live-node`：宿主的「记一笔」叠加层按它挂按钮与小计，
 * 因此筛选重画后重新挂载即可自愈（不需要宿主自己维护节点列表）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
    const card = buildPlaceCard(data, placeKey);
    // 口碑标签由 spotHtml 提供；票务归入详情，风险提示不随详情折叠。
    const typeTag = card.typeLabel
      ? `<span class="ptype" data-place-type>${escapeHtml(card.typeLabel)}</span>`
      : '';
    const badges = (key: string) => card.badges
      .filter((badge) => badge.key === key)
      .map(
        (badge) =>
          `<span class="mchip" data-place-badge="${escapeHtml(badge.key)}"><b>${escapeHtml(badge.label)}</b>${escapeHtml(badge.value)}</span>`,
      ).join('');
    const meta = badges('duration');
    const risk = card.fields.find((field) => field.key === 'risk');
    const warning = risk ? `<ul class="livedetail"><li class="ld-row" data-field="risk"><span class="ld-label">${escapeHtml(risk.label)}</span><span class="ld-value">${escapeHtml(risk.value)}</span></li></ul>` : '';
    const groups: Array<{ key: string; title: string }> = [
      { key: 'info', title: '实用信息' },
      { key: 'tips', title: '看点与贴士' },
      { key: 'rating', title: '口碑依据' },
    ];
    let detailHtml = badges('ticket');
    for (const group of groups) {
      const rows = card.fields.filter((field) => field.group === group.key && field.key !== 'risk');
      if (rows.length === 0) continue;
      detailHtml +=
        `<div class="livedetail-group" data-field-group="${group.key}">` +
        `<div class="livedetail-title">${group.title}</div>` +
        `<ul class="livedetail">${rows
          .map(
            (field) =>
              `<li class="ld-row" data-field="${escapeHtml(field.key)}"><span class="ld-label">${escapeHtml(field.label)}</span><span class="ld-value">${escapeHtml(field.value)}</span></li>`,
          )
          .join('')}</ul></div>`;
    }
    const guide = card.link
      ? `<div class="livedetail-group livedetail-group--link"><a class="livedetail-link" href="${escapeHtml(card.link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(card.link.label)}</a></div>`
      : '';
    const more =
      detailHtml === '' && guide === ''
        ? ''
        : `<details class="more2" data-place-details><summary>地点详情</summary>${detailHtml}${guide}</details>`;
    return (
      `<li class="livenode sub" data-live-node="${escapeHtml(node.key)}" data-kind="spot">` +
      `<div class="noderow"><div class="nodebody" data-place-key="${escapeHtml(placeKey)}"><div>${spotHtml(data, placeKey)} ${typeTag}</div>${meta}${warning}${more}</div></div>` +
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
 * 把某天的节点按「时段分组」（按时间轴顺序连续同 slot 归组；空时段不出现，
 * 无 slot 的节点归「当天其他」）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 *
 * @param nodes 当天节点（`planDayNodes` 的产物）
 */
export function groupDayNodes(
  nodes: readonly LiveNode[],
): Array<{ slot: string; label: string; nodes: LiveNode[] }> {
  const groups: Array<{ slot: string; label: string; nodes: LiveNode[] }> = [];
  for (const node of nodes) {
    const slot = node.slot ?? 'other';
    const last = groups[groups.length - 1];
    if (last && last.slot === slot) {
      last.nodes.push(node);
      continue;
    }
    groups.push({
      slot,
      label: node.slot ? LIVE_SLOT_LABELS[node.slot] : '',
      nodes: [node],
    });
  }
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
          `<div class="livegrphead">` +
          (group.label ? `<span class="lab">${escapeHtml(group.label)}</span>` : '') +
          `<span class="grpsum" data-live-group-sum="${escapeHtml(group.slot)}"></span></div>` +
          `<ul class="livenodes">${items}</ul>` +
          `</li>`
        );
      })
      .join('');
    const dateText = /^\d{4}-\d{2}-\d{2}$/.test(day.date ?? '')
      ? `${Number(day.date!.slice(5, 7))}月${Number(day.date!.slice(8, 10))}日`
      : (day.date ?? '');
    const dateHtml = dateText ? `<span class="daydate" data-day-date>${escapeHtml(dateText)}</span>` : '';
    const noteRow = day.note
      ? `<div class="daynote-row" data-day-note-row>` +
        `<span class="daynote-label">备注</span>` +
        `<div class="daynote" data-day-note>${escapeHtml(day.note)}</div>` +
        `</div>`
      : '';
    const note = day.note && (day.note.length > 60 || day.note.includes('\n'))
      ? `<details class="more2 daynote-details"><summary>当天备注</summary>${noteRow}</details>`
      : noteRow;
    cards.push(
      `<article class="daycard" data-d="${day.day_no}">` +
        `<header class="dayhd" data-day-head><span class="dbadge">D${day.day_no}</span><div class="dayhd-main">${dateHtml}<h2>${escapeHtml(
          day.title,
        )}</h2></div></header>` +
        `<ol class="slots">${groupHtml}</ol>` +
        `<footer class="dayfoot"><span class="daysum" data-live-day-sum></span></footer>` +
        note +
        `</article>`,
    );
  }
  return cards.join('');
}

/** 地点卡片字段分组：实用信息 / 看点与贴士 / 口碑依据。 */
export type PlaceCardGroup = 'info' | 'tips' | 'rating';

/** 地点卡片的一条「字段名 + 详情」项；每日行程地点行、编辑面板与地图弹窗共用同一组名称。 */
export interface PlaceCardField {
  key: string;
  group: PlaceCardGroup;
  label: string;
  value: string;
}

/** 地点卡片摘要要点（取舍 / 建议时长 / 门票）。 */
export interface PlaceCardBadge {
  key: string;
  label: string;
  value: string;
}

/** 地点卡片的展示模型（字段名刻意中性，宿主只负责摆放，不重画内容）。 */
export interface PlaceCard {
  title: string;
  typeLabel: string;
  badges: PlaceCardBadge[];
  fields: PlaceCardField[];
  link?: { label: string; href: string };
}

/**
 * 构建地点卡片的内容（**唯一一份实现**）。
 *
 * 每日行程地点行、渲染器运行时 InfoWindow 与 App 内的 MapView 都消费这个函数的结果：
 * 前两者生成带字段名/详情层级的 DOM，后者以 React 文本节点摆放，宿主不直接读行程正文字段。
 * 字段名称与编辑面板保持一致（[data-field] 的 key 对应编辑表单项）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须自包含（只调用 sanitizeHttpUrl）。
 *
 * @param data 行程数据（唯一真源）
 * @param key 地点 key
 */
export function buildPlaceCard(data: TripData, key: string): PlaceCard {
  const place = data.places.find((item) => item.key === key);
  const typeLabels: Record<string, string> = {
    spot: '景点',
    food: '餐饮',
    city: '城市',
    area: '片区',
    station: '车站',
    airport: '机场',
    hotel: '住宿',
    air: '机场',
    road: '车站',
  };
  if (!place) return { title: '', typeLabel: '', badges: [], fields: [] };
  const info = data.place_infos[key];
  const rating = data.ratings[key];
  const guideUrl = sanitizeHttpUrl(info?.guide_url);
  const rawType = String(place.place_type ?? place.type ?? '');
  const typeLabel = typeLabels[rawType] ?? '地点';
  const badges: PlaceCardBadge[] = [];
  if (rating?.verdict) badges.push({ key: 'verdict', label: '取舍', value: rating.verdict });
  if (rating?.duration) badges.push({ key: 'duration', label: '建议时长', value: rating.duration });
  if (rating?.ticket) badges.push({ key: 'ticket', label: '门票', value: rating.ticket });
  const fields: PlaceCardField[] = [];
  const pushField = (fieldKey: string, group: PlaceCardGroup, label: string, value: string | undefined | null): void => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text !== '') fields.push({ key: fieldKey, group, label, value: text });
  };
  // 名称作标题、类型作标签、坐标由地图呈现；其余字段与地点编辑面板一一对应。
  pushField('address', 'info', '地址', place.address);
  pushField('open_note', 'info', '开放说明', place.open_note);
  pushField('tips_note', 'tips', '看点', info?.desc);
  pushField('getting_there', 'tips', '怎么到', info?.getting_there);
  pushField('food', 'tips', '吃什么', info?.food);
  pushField('dress', 'tips', '着装', info?.dress_note);
  pushField('ticket_note', 'tips', '票务说明', info?.ticket_note);
  pushField('risk', 'tips', '注意事项', rating?.risk_flag);
  pushField('evidence', 'rating', '口碑依据', rating?.evidence);
  return {
    title: place.name,
    typeLabel,
    badges,
    fields,
    ...(guideUrl ? { link: { label: '详细攻略 ↗', href: guideUrl } } : {}),
  };
}

/**
 * 费用汇总里的预算筛选。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
 * 把宿主注入的逐笔账单对齐到「有效归属」：挂了预算项 → 预算项的类别 / 节点；
 * 否则 → 账单自身类别（归一化）+ node_key。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 */
export function costResolvedEntries(
  data: TripData,
  entries: readonly CostActualEntry[],
): CostActualEntry[] {
  const out: CostActualEntry[] = [];
  for (const entry of entries) {
    const attr = resolveExpenseAttribution(data.budget_items, entry);
    const next: CostActualEntry = {
      ...entry,
      category: attr.category,
    };
    if (attr.budgetItemId) next.budget_item_id = attr.budgetItemId;
    if (attr.nodeKey) next.node_key = attr.nodeKey;
    out.push(next);
  }
  return out;
}

/**
 * 当前筛选下的实际账单（日期与有效类别对预算、实际两块同时生效）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 *
 * @param data 行程数据（用于解析账单的有效归属）
 * @param actuals 宿主注入的实际数据
 * @param filter 日期 / 类别筛选
 */
export function costFilteredActualEntries(
  data: TripData,
  actuals: CostActuals,
  filter?: CostFilter,
): CostActualEntry[] {
  const resolved = costResolvedEntries(data, actuals.entries);
  return resolved.filter((entry) => {
    if (filter?.day_no !== undefined && entry.day_no !== filter.day_no) return false;
    if (filter?.category !== undefined && entry.category !== filter.category) return false;
    return true;
  });
}

/**
 * 某个预算项已关联的实际金额（分）；没有关联账单时返回 `undefined`。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
  const entries = costFilteredActualEntries(data, actuals, filter);
  let total = 0;
  for (const entry of entries) total += entry.amount;
  const actual =
    `<div class="costkpi costkpi--actual">` +
    `<span class="costkpi-label">${escapeHtml(actuals.header)}</span>` +
    `<b class="costkpi-main">${escapeHtml(formatCents(total))}</b>` +
    `<span class="costkpi-sub">${entries.length} 笔</span>` +
    `</div>`;
  return budget + actual;
}

/**
 * 当前筛选下的日期集合（费用筛选「日期 ∩ 类型」的唯一推导实现）。
 *
 * 【为什么收进渲染器】筛选 chip 在渲染器里（分享页与 Web 共用），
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
 * 渲染费用明细：预算项按天 + 节点顺序排列，关联账单内嵌在对应预算项下；
 * 未关联预算 / 预算项失效 / 无预算类别的账单归入当天「当天其他记账」，
 * 日期不命中任何行程日的账单兜底归入末尾「其他日期记账」（带原日期）。
 *
 * 传入 `filter.hide_unspent` 时只展示已有关联账单的预算项（开关只作用于明细列表）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据
 * @param filter 日期 / 类型 / 隐藏未记账筛选
 * @param actuals 宿主注入的实际数据（缺省 → 不渲染实际关联与当天实际）
 */
export function renderCostDetail(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const entries = actuals ? costFilteredActualEntries(data, actuals, filter) : [];
  const hideUnspent = !!(actuals && filter?.hide_unspent);
  const budgetById: Record<string, boolean> = {};
  for (const item of data.budget_items) {
    if (typeof item.id === 'string' && item.id !== '') budgetById[item.id] = true;
  }
  const linkedByItem: Record<string, CostActualEntry[]> = {};
  const unlinkedByDay: Record<string, CostActualEntry[]> = {};
  const outside: CostActualEntry[] = [];
  const knownDays: Record<string, boolean> = {};
  const dayTitle: Record<number, string> = {};
  const nodeOrderByDay: Record<string, Record<string, number>> = {};
  for (const day of data.days) {
    knownDays[String(day.day_no)] = true;
    dayTitle[day.day_no] = day.title;
    const order: Record<string, number> = {};
    const nodes = planDayNodes(data, day);
    for (let i = 0; i < nodes.length; i += 1) {
      const nodeKey = nodes[i]?.key;
      if (nodeKey) order[nodeKey] = i;
    }
    nodeOrderByDay[String(day.day_no)] = order;
  }
  for (const entry of entries) {
    if (entry.budget_item_id && budgetById[entry.budget_item_id]) {
      const key = entry.budget_item_id;
      if (!linkedByItem[key]) linkedByItem[key] = [];
      linkedByItem[key].push(entry);
    } else if (typeof entry.day_no === 'number' && knownDays[String(entry.day_no)]) {
      const key = String(entry.day_no);
      if (!unlinkedByDay[key]) unlinkedByDay[key] = [];
      unlinkedByDay[key].push(entry);
    } else {
      outside.push(entry);
    }
  }

  /**
   * 账单按 occurred_on 升序；同一天再按创建时间升序（记账先后），
   * 两者都相同的保持原顺序（没有创建时间的旧描述符也保持原顺序）。
   */
  const sortEntries = (list: CostActualEntry[]): CostActualEntry[] =>
    list
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => {
        const da = a.entry.date || '9999-12-31';
        const db = b.entry.date || '9999-12-31';
        if (da !== db) return da < db ? -1 : 1;
        const ca = a.entry.created_at ?? '';
        const cb = b.entry.created_at ?? '';
        if (ca !== cb) {
          if (ca === '') return 1;
          if (cb === '') return -1;
          return ca < cb ? -1 : 1;
        }
        return a.index - b.index;
      })
      .map((item) => item.entry);

  const renderActs = (list: CostActualEntry[]): string =>
    sortEntries(list)
      .map((entry) => {
        const tip = entry.paid_by ? ` title="付款人：${escapeHtml(entry.paid_by)}"` : '';
        return (
          `<li class="costitem-act"${tip}><span class="costitem-act-note">${escapeHtml(
            entry.note || entry.category,
          )}</span><span class="costitem-act-amt">${escapeHtml(formatCents(entry.amount))}</span></li>`
        );
      })
      .join('');

  const renderUnlinked = (list: CostActualEntry[], withDate: boolean): string =>
    sortEntries(list)
      .map((entry) => {
        const tip = entry.paid_by ? ` title="付款人：${escapeHtml(entry.paid_by)}"` : '';
        const date = withDate
          ? `<span class="unlinkeditem-date">${escapeHtml(entry.date || '未填日期')}</span>`
          : '';
        return (
          `<li class="unlinkeditem"${tip}>${date}<span class="costcat">${escapeHtml(
            entry.category,
          )}</span><span class="unlinkeditem-note">${escapeHtml(
            entry.note || '未填写备注',
          )}</span><span class="unlinkeditem-amt">${escapeHtml(formatCents(entry.amount))}</span></li>`
        );
      })
      .join('');

  /**
   * 当天预算行按节点顺序（`planDayNodes`：时段 / 节点顺序）排序；
   * 未绑定节点或未知节点排当天最后，保持原相对顺序。
   */
  const orderRowsForDay = (dayNo: number): typeof rows => {
    const order = nodeOrderByDay[String(dayNo)] ?? {};
    return rows
      .filter((row) => row.day_no === dayNo)
      .map((row, index) => {
        const nodeKey = row.node_key;
        const hit = nodeKey ? order[nodeKey] : undefined;
        return {
          row,
          index,
          pos: hit === undefined ? Number.MAX_SAFE_INTEGER : hit,
        };
      })
      .sort((a, b) => (a.pos === b.pos ? a.index - b.index : a.pos - b.pos))
      .map((item) => item.row);
  };

  const dayNoSet: Record<string, number> = {};
  for (const row of rows) dayNoSet[String(row.day_no)] = row.day_no;
  for (const key of Object.keys(unlinkedByDay)) dayNoSet[key] = Number(key);
  const dayNos = Object.keys(dayNoSet)
    .map((key) => dayNoSet[key] as number)
    .filter((value, index, arr) => arr.indexOf(value) === index)
    .sort((a, b) => a - b);

  const spentOf = (rowId: string | undefined): number | undefined =>
    actuals ? actualSumForItem(entries, rowId) : undefined;
  const isUnspent = (spent: number | undefined): boolean => spent === undefined || spent === 0;
  let unspentCount = 0;
  if (actuals) {
    for (const row of rows) {
      if (isUnspent(spentOf(row.id))) unspentCount += 1;
    }
  }

  const html: string[] = [];
  const chip = actuals
    ? `<button type="button" class="costdetail-chip${hideUnspent ? ' on' : ''}" data-cspent="1" aria-pressed="${
        hideUnspent ? 'true' : 'false'
      }" title="只统计已有关联账单记录的预算项">隐藏未记账（${unspentCount}）</button>`
    : '';
  html.push(`<div class="costdetail-hd"><span class="secttl">费用明细</span>${chip}</div>`);
  if (rows.length === 0) html.push(`<p class="cost-empty">当前筛选下没有预算条目</p>`);

  let sectionCount = 0;
  for (const dayNo of dayNos) {
    const allDayRows = orderRowsForDay(dayNo);
    const dayRows = hideUnspent ? allDayRows.filter((row) => !isUnspent(spentOf(row.id))) : allDayRows;
    const dayUnlinked = sortEntries(unlinkedByDay[String(dayNo)] ?? []);
    if (dayRows.length === 0 && dayUnlinked.length === 0) continue;
    const title = dayTitle[dayNo] ?? '';
    const shortTitle = title.split(' · ')[0] ?? title;
    let dayLow = 0;
    let dayHigh = 0;
    for (const item of dayRows) {
      dayLow += item.low;
      dayHigh += item.high;
    }
    let sumText =
      dayRows.length > 0 ? `预算均价 ${escapeHtml(formatYuan(avgOf(dayLow, dayHigh)))}` : '无预算项';
    if (actuals) {
      let spentToday = 0;
      let hasToday = false;
      for (const entry of entries) {
        if (entry.day_no === dayNo) {
          spentToday += entry.amount;
          hasToday = true;
        }
      }
      sumText += ` · 实际 ${hasToday ? escapeHtml(formatCents(spentToday)) : '—'}`;
    }
    sectionCount += 1;
    html.push(
      `<section class="costday" data-day="${dayNo}">` +
        `<header class="costdayhd"><span class="costday-title">D${dayNo}${
          shortTitle ? ` · ${escapeHtml(shortTitle)}` : ''
        }</span><span class="costday-sum">${sumText}</span></header>`,
    );
    if (dayRows.length > 0) {
      html.push(`<ul class="costlist">`);
      for (const row of dayRows) {
        const itemAvg = budgetItemAvg(row);
        const subs: string[] = [];
        if (row.low !== row.high) {
          subs.push(
            `<span class="costitem-range">区间 ${escapeHtml(formatYuan(row.low))} – ${escapeHtml(
              formatYuan(row.high),
            )}</span>`,
          );
        }
        const spent = spentOf(row.id);
        if (actuals && spent !== undefined) {
          subs.push(`<span class="costitem-actual">已记 ${escapeHtml(formatCents(spent))}</span>`);
        }
        if (actuals && spent !== undefined && (actuals.comparableItemIds?.includes(row.id) ??
          actuals.entries.every(entry => entry.budget_item_id !== row.id || entry.day_no === row.day_no))) {
          const diff = spent - itemAvg * 100;
          const diffText =
            diff > 0
              ? `超 ${formatCents(diff)}`
              : diff < 0
                ? `余 ${formatCents(-diff)}`
                : '持平';
          subs.push(
            `<span class="costitem-diff${diff > 0 ? ' is-over' : ''}">${escapeHtml(diffText)}</span>`,
          );
        }
        const linked = row.id ? (linkedByItem[row.id] ?? []) : [];
        const idAttr = row.id ? ` data-budget-id="${escapeHtml(row.id)}"` : '';
        html.push(
          `<li class="costitem"${idAttr}>` +
            `<div class="costitem-main"><span class="costcat">${escapeHtml(row.category)}</span>` +
            `<span class="costitem-name">${escapeHtml(row.item)}</span>` +
            `<span class="costitem-amt">${escapeHtml(formatYuan(itemAvg))}</span></div>` +
            (subs.length > 0 ? `<div class="costitem-sub">${subs.join('')}</div>` : '') +
            (linked.length > 0 ? `<ul class="costitem-acts">${renderActs(linked)}</ul>` : '') +
            (row.note ? `<p class="costitem-note">${escapeHtml(row.note)}</p>` : '') +
            `</li>`,
        );
      }
      html.push(`</ul>`);
    }
    if (dayUnlinked.length > 0) {
      html.push(
        `<div class="costday-unlinked"><span class="costday-unlinked-title">当天其他记账</span><ul class="unlinkedlist">${renderUnlinked(
          dayUnlinked,
          false,
        )}</ul></div>`,
      );
    }
    html.push(`</section>`);
  }

  if (hideUnspent && sectionCount === 0 && rows.length > 0) {
    html.push(`<p class="cost-empty">当前筛选下没有已记账条目</p>`);
  }

  const sortedOutside = sortEntries(outside);
  if (sortedOutside.length > 0) {
    let outsideSum = 0;
    for (const entry of sortedOutside) outsideSum += entry.amount;
    html.push(
      `<section class="costday costday--outside" data-day="outside">` +
        `<header class="costdayhd"><span class="costday-title">其他日期记账</span><span class="costday-sum">${escapeHtml(
          formatCents(outsideSum),
        )}</span></header>` +
        `<ul class="unlinkedlist">${renderUnlinked(sortedOutside, true)}</ul></section>`,
    );
  }
  return html.join('');
}

/**
 * 渲染分类汇总（预算均价 / 区间 + 同类别实际合计）。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
 */
export function renderCostTypeSummary(
  ctx: RenderContext,
  data: TripData,
  filter?: CostFilter,
  actuals?: CostActuals,
): string {
  const rows = costFilteredBudget(data, filter);
  const summary = summarizeBudget(rows, data.meta.travelers);
  const entries = actuals ? costFilteredActualEntries(data, actuals, filter) : [];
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
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须导出。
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
  const entries = costFilteredActualEntries(data, actuals, filter);
  return `${count}<span>账单 <b>${entries.length}</b> 笔</span>`;
}

/**
 * 渲染"计费口径"说明条（收在费用概览卡的可展开区里）。
 */
export function renderCostScope(ctx: RenderContext, data: TripData): string {
  const travelers = data.meta.travelers;
  return (
    `计费口径：共 <b>${travelers} 人</b>；城际交通 / 门票 / 餐饮 / 当地交通按 ${travelers} 人计；` +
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
