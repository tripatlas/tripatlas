/**
 * 运行时脚本构建器（**构建期**调用，不要在浏览器里调用）。
 * ---------------------------------------------------------------
 * 本模块产出「运行时脚本」的完整源码，由 `scripts/gen-runtime-script.mjs`
 * 在构建期执行一次，把结果固化成 `runtimeScript.generated.ts` 里的字符串常量。
 *
 * 【为什么必须构建期生成，而不是运行时生成】
 * 运行时脚本里的渲染函数来自 `Function.prototype.toString` —— 拿到的
 * 是**打包产物里的函数源码**。一旦经过压缩（Vite 生产构建 / esbuild minify），
 * 标识符会被改写：`renderDayCards` 变成 `sE`，它引用的 `escapeHtml` 变成 `d`，
 * 而脚本模板里写的仍是 `renderDayCards` / `escapeHtml` → 浏览器里直接
 * `ReferenceError`，整段运行时静默失效（筛选、看点、交通段、地图联动全哑）。
 * 这个故障在 dev 与 jsdom 测试里都不出现，只在**生产构建**里出现。
 *
 * 因此：源码里只保留「怎么生成」，产物里只保留「生成结果」。
 *
 * 【运行时负责什么】
 * 1. 把数据区 JSON 的最新内容**重新渲染**到三个 Tab 的容器里（调用的是
 * `../content.ts` 中**同一份**渲染函数，浏览器端与 Node 端共用）；
 * 2. 绑定日期 / 费用日期 / 费用类型的筛选交互，维护 Tab 激活态与侧栏折叠态；
 * 3. 把地图所需的序列化数据以事件方式交给前端 `MapView`（**不内嵌地图 SDK 逻辑**）；
 * 4. 交出「当前筛选」与 `trip:node`（点了哪个节点），供「记一笔」叠加层定位。
 *
 * 【为什么以「根元素」为界，而不是全局 document】
 * 同一页可能挂**多个**行程实例（草稿审核的「滑动对照」就挂两个 `TripSurface`）。
 * 用 `document.getElementById` 寻址会让两个实例互相覆盖：后跑的实例把先跑的
 * 容器的内容换掉，点击筛选还会串到另一个实例上。因此所有寻址都相对 `root`
 * （宿主自己的元素），事件也在 root 上派发（`bubbles: true`，冒泡到 document
 * 保证导出页与既有监听方照旧收得到）。
 *
 * 【宿主协议（`window.__tripRenderer*`）】
 * - `__tripRendererBoot(root, options)`：宿主自己以 root 为界启动（用户点过节点的
 * 状态由宿主从设备本地读出来，经 `options.state` 回放）；
 * - `__tripRendererSetActuals(actuals, root?)`：写入「实际记账」数据（宿主注入的
 * 描述符；导出 / 分享页永远不会调用它，因此产物里不出现该列）；
 * - `__tripRendererSetState(state, root?)` / `__tripRendererGetState(root?)`：读写筛选态；
 * - `__tripRendererSetData(data, root?)`：写入最新行程数据并只重画数据相关区块（不重挂外壳 / 地图）；
 * - `__tripRendererDestroy(root?)`：卸载时摘掉监听（React 严格模式双挂载必须）。
 *
 * 宿主在挂载 `innerHTML` 之前把启动参数挂到根元素的 `__tripBoot` 上：脚本自动启动
 * （以及被重复注入时的清扫）读同一份参数；宿主随后显式 `boot(host, options)` 会接管
 * 同一个根（先销毁自动启动的实例再重建），两条路径不会产生双实例。
 */

import { assertIntegerAmount, avgOf, formatCents, perPerson } from '../money/index.js';
import { bindChipRail, chipRailDesktop, revealChip } from './chipRail.js';
// summarizeBudgetByCategory 依赖它（类别固定顺序），因此必须继续注入运行时。
import { BUDGET_CATEGORIES } from '../constants/enums.js';
import {
  budgetItemAvg,
  filterBudgetItems,
  summarizeBudget,
  // summarizeBudget 内部会调用它：不是死代码，删掉会让导出 HTML 抛 ReferenceError。
  summarizeBudgetByCategory,
} from '../budget/index.js';
import {
  LIVE_SLOT_LABELS,
  MODE_LABELS,
  MODE_OPTIONS,
  detailOfPlace,
  placeHighlights,
  placeNotes,
  planDayNodes,
  resolveExpenseAttribution,
  timeOfText,
  transitRef,
} from '../live/index.js';
import { escapeHtml, formatYuan, sanitizeHttpUrl } from './format.js';
import { RUNTIME_CTX_PLACEHOLDER } from './runtimeCtx.js';
import {
  actualSumForCategory,
  actualSumForItem,
  buildPlaceCard,
  costFilterDays,
  costFilteredBudget,
  costFilteredActualEntries,
  costResolvedEntries,
  groupDayNodes,
  indexPlaces,
  renderCostDetail,
  renderCostOverviewMeta,
  renderCostScope,
  renderCostSummary,
  renderCostTypeSummary,
  renderDayCards,
  renderDecisions,
  renderKpis,
  renderLiveNode,
  renderReminderList,
  renderRouteBar,
  renderStayList,
  segmentMatchesFilter,
  segmentHtml,
  spotHtml,
  transitOf,
} from './content.js';
import { worldXY } from './mapSketch.js';
import { buildMapPayloadWithColors, hasMapPoint, mapEmptyText, selectMapScope } from './mapPayload.js';
import { positionMapPopup } from './popup.js';

/**
 * 需要内联到浏览器运行时的**常量**（值来自 `../constants` / `../live` 单一真源）。
 */
const INLINE_CONSTANTS: ReadonlyArray<{ name: string; value: unknown }> = [
  // BUDGET_CATEGORIES 被内联的 summarizeBudgetByCategory 使用（类别固定顺序）。
  { name: 'BUDGET_CATEGORIES', value: BUDGET_CATEGORIES },
  // 地图瓦片边长：`worldXY` 的自由变量，导出地图控制器与静态示意图共用同一口径。
  { name: 'TILE', value: 256 },
  // 时段字典与出行方式候选：日卡片渲染与节点投影共用（三端同一份）。
  { name: 'LIVE_SLOT_LABELS', value: LIVE_SLOT_LABELS },
  { name: 'MODE_LABELS', value: MODE_LABELS },
  { name: 'MODE_OPTIONS', value: MODE_OPTIONS },
];

/** 需要内联到浏览器运行时的渲染函数（顺序固定，保证产物确定性）。 */
const INLINE_RENDERERS = [
  bindChipRail,
  revealChip,
  // 地图数据派生与看板摆位（App 与导出 HTML 共用同一份实现）。
  buildMapPayloadWithColors,
  segmentMatchesFilter,
  hasMapPoint,
  mapEmptyText,
  selectMapScope,
  positionMapPopup,
  // 地图点击看板文案（App 与导出 HTML 共用同一份内容实现）。
  buildPlaceCard,
  // 被渲染函数直接依赖的模块级辅助函数，**必须一并内联**，
  // 否则导出的 HTML 在浏览器里会抛 ReferenceError（回归用例见 test/renderer/export-selfcontained.test.ts）
  indexPlaces,
  transitOf,
  // 节点投影（日卡片排版与宿主叠加层共用同一份）：连同它依赖的私有 helper 一起内联。
  transitRef,
  timeOfText,
  placeHighlights,
  placeNotes,
  detailOfPlace,
  planDayNodes,
  // 日卡片与节点
  spotHtml,
  segmentHtml,
  renderLiveNode,
  groupDayNodes,
  renderDayCards,
  // 费用（预算明细 / 分类汇总）
  resolveExpenseAttribution,
  costResolvedEntries,
  costFilteredBudget,
  costFilteredActualEntries,
  actualSumForItem,
  actualSumForCategory,
  costFilterDays,
  renderCostSummary,
  renderCostOverviewMeta,
  renderCostDetail,
  renderCostTypeSummary,
  // 数据增量更新时同步重画的总览 / 住宿 / 提醒与计费口径
  renderCostScope,
  renderKpis,
  renderRouteBar,
  renderDecisions,
  renderStayList,
  renderReminderList,
] as const;

/** 需要内联的引擎函数（来自 money / budget —— 口径只有这一份实现）。 */
const INLINE_ENGINE = [
  escapeHtml,
  sanitizeHttpUrl,
  formatYuan,
  formatCents,
  // 入参与**运算中间结果**的安全整数护栏是同一个函数（assertIntegerAmount），
  // 因此这里内联它一个就够 —— 不要另加私有 helper，
  // 否则导出的 HTML 在浏览器里会抛 ReferenceError
  // （回归用例见 test/renderer/export-selfcontained.test.ts）。
  assertIntegerAmount,
  avgOf,
  perPerson,
  budgetItemAvg,
  summarizeBudget,
  summarizeBudgetByCategory,
  filterBudgetItems,
  // 导出 HTML 的交互地图：瓦片选级 / 落点投影必须与静态示意图同一份实现。
  worldXY,
] as const;

/**
 * 规范化内联函数的源码。
 *
 * 【为什么需要这一步】
 * `Function.prototype.toString` 拿到的是**当前打包/编译产物**里的函数源码。
 * - 用 `tsc` 构建时（生产路径），函数体里引用的是普通标识符，与运行时作用域里的
 * `var indexPlaces = ...` 天然对应 ✅；
 * - 但在 **Vitest / Vite 的 SSR 转换**下，模块导入会被改写成命名空间访问
 * （如 `__vite_ssr_import_0__.indexPlaces`），直接内联到浏览器就会抛
 * `ReferenceError: __vite_ssr_import_0__ is not defined` ❌。
 *
 * 因此这里把「打包器加的命名空间前缀」剥掉，恢复成裸标识符。
 * 只对**已知依赖名单**里的名字做替换，避免误伤字符串字面量里的点号。
 */
function normalizeInlinedSource(source: string, scopeNames: ReadonlySet<string>): string {
  return source.replace(
    /__vite_ssr_import_\d+__\.([A-Za-z_$][\w$]*)/g,
    (match, name: string) => (scopeNames.has(name) ? name : match),
  );
}

/**
 * 生成运行时脚本源码（不含上下文，上下文处留占位符）。
 *
 * @returns 完整运行时脚本（可直接内联进 `<script>`）
 */
export function buildRuntimeScriptFromSource(): string {
  const declarations: string[] = [];

  // 自由变量：常量数组用 JSON 注入（值来自单一真源）。
  for (const constant of INLINE_CONSTANTS) {
    declarations.push(`var ${constant.name} = ${JSON.stringify(constant.value)};`);
  }

  const dependencies = [...INLINE_ENGINE, ...INLINE_RENDERERS];
  // 运行时作用域里声明的所有名字（函数 + 常量），用于把打包器的命名空间前缀还原成裸标识符。
  const scopeNames = new Set<string>([...dependencies.map((fn) => fn.name), ...INLINE_CONSTANTS.map((c) => c.name)]);

  for (const fn of dependencies) {
    declarations.push(`var ${fn.name} = ${normalizeInlinedSource(fn.toString(), scopeNames)};`);
  }

  declarations.push(`var CTX = ${RUNTIME_CTX_PLACEHOLDER};`);

  return `(function(){
"use strict";
${declarations.join('\n')}

/* 【单例】同一页可能挂多个宿主，每个宿主都会注入一次同一份脚本。
   已经装过就不要再装：否则每个脚本各有一份 instances 表，宿主后来的
   setActuals / setState 会发给「最后一次装的那份」，看不见别的宿主启动的实例。
   已有实例时只做一次 autoboot 清扫：同一文档里被替换过的宿主（例如测试里
   重挂整份导出 HTML）需要重建实例，否则已被移除的 DOM 仍被原实例持有。 */
if (typeof window !== 'undefined' && window.__tripRendererBoot) {
  if (typeof window.__tripRendererAutoboot === 'function') {
    try { window.__tripRendererAutoboot(); } catch (e) {}
  }
  return;
}

/* ── 根元素寻址：同一页可能挂多个实例，绝不能互相覆盖 ───────────────── */
/* 注意：这里的 document / window 是宿主作用域（浏览器全局或测试注入的参数），
   不要在本脚本里重新声明同名变量 —— 那会遮蔽它们，在只注入 document 的环境里直接失效。 */
var instances = [];

/* 实例级 DOM id 作用域：宿主在根元素上声明 data-trip-scope 时，tab 控件与
   label 关联使用带后缀的 id，防止同页多个 TripSurface 互相覆盖/串选。 */
var SCOPED_NODE_IDS = {
  'tab-trip': true,
  'tab-cost': true,
  'tab-stay': true,
  'collapse-toggle': true
};

function scopedId(root, id) {
  if (root && root !== document && typeof root.getAttribute === 'function') {
    var scope = root.getAttribute('data-trip-scope');
    if (scope && SCOPED_NODE_IDS[id]) return id + '-' + scope;
  }
  return id;
}

function nodeOf(root, id) {
  if (!root) return null;
  var resolved = scopedId(root, id);
  if (root === document) {
    return typeof document.getElementById === 'function' ? document.getElementById(resolved) : null;
  }
  if (typeof root.querySelector === 'function') {
    var hit = root.querySelector('#' + resolved);
    if (hit) return hit;
  }
  return null;
}

function setHtml(root, id, html) {
  var el = nodeOf(root, id);
  if (el) el.innerHTML = html;
}

function emit(root, name, detail) {
  try {
    var event = new CustomEvent(name, { detail: detail, bubbles: true });
    var target = root && typeof root.dispatchEvent === 'function' ? root : document;
    target.dispatchEvent(event);
  } catch (e) {}
}

/* 地图所需的序列化数据：先按 id 取（导出页 / 单实例），取不到再退回全局扫描。 */
function readJson(root, id) {
  var el = nodeOf(root, id);
  if (!el) return null;
  try { return JSON.parse(el.textContent); } catch (e) { return null; }
}

/* ── 单实例 ──────────────────────────────────────────────────────────── */
function startInstance(root, options) {
  // 同一文档可能同时挂多个行程渲染器（工作区 + 存档/草稿对照/覆盖层）。
  // 渲染器 tab 使用 radio group：多实例场景由构建产物在插入 DOM 前为本实例
  // 的 id / name / label[for] 加上 data-trip-scope 后缀（见 renderer/index.ts），
  // 从根上避免同名 radio 互相取消 checked。nodeOf 负责按同一后缀寻址。
  var multiInstance = false;
  if (root && root !== document && document.querySelectorAll) {
    multiInstance = document.querySelectorAll('#app[data-sk="app"]').length > 1;
  }
  var payload = readJson(root, 'trip-data');
  // 数据区载荷为 {trip, phases}；也接受直接传入 TripData。
  var data = payload && payload.trip ? payload.trip : payload;
  if (!data) return null;

  var opts = options || {};
  var dataEl = nodeOf(root, 'trip-data');
  var state = { day: 0, cday: 0, ctype: '', hideUnspent: false, spot: '' };
  var activeTab = 'tab-trip';
  var actuals = opts.actuals || null;
  var listeners = [];

  function listen(target, type, handler) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    listeners.push({ target: target, type: type, handler: handler });
  }

  // 多实例下 id 会重复：label[for] 的原生关联只认文档里第一个同名 id（往往属于
  // 另一个实例）。在 root 内接管 label 点击，只切换本实例自己的控件。
  if (multiInstance && root && root !== document) {
    listen(root, 'click', function (ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('label[for]') : null;
      if (!el) return;
      var forId = el.getAttribute('for');
      if (!forId) return;
      var control = nodeOf(root, forId);
      if (!control) return;
      ev.preventDefault();
      control.click();
    });
  }

  var selectedSegment = '';
  function markSegment(id) {
    selectedSegment = id || '';
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var segs = root.querySelectorAll('#daylist .mini[data-segment-id]');
    for (var i = 0; i < segs.length; i += 1) {
      var active = !!id && segs[i].getAttribute('data-segment-id') === String(id);
      segs[i].classList.toggle('on', active);
      segs[i].setAttribute('aria-pressed', String(active));
    }
  }

  // 选中行属于当前实例；.on 只是展示结果，不能作为点击切换的状态源。
  var selectedSpot = null;
  function markSpot(key, origin, dayNo, visit) {
    if (root === document || typeof root.querySelectorAll !== 'function') return;
    var spots = root.querySelectorAll('#daylist .spot[data-key]');
    // 同一地点可能跨天或当天重复出现。卡片操作优先选中原行，地图操作按天取首站。
    selectedSpot = null;
    var row = origin && origin.closest && origin.closest('.nodebody');
    for (var i = 0; i < spots.length; i += 1) {
      var spot = spots[i];
      spot.classList.remove('on');
      if (spot.hasAttribute('data-map-card')) spot.setAttribute('aria-pressed', 'false');
      if (!key || spot.getAttribute('data-key') !== key) continue;
      if (dayNo && spot.closest('.daycard')?.getAttribute('data-d') !== String(dayNo)) continue;
      if (!selectedSpot || (row && row.contains(spot)) || (visit &&
          spot.closest('[data-live-node]')?.getAttribute('data-live-node') === visit.node &&
          spot.closest('.daycard')?.getAttribute('data-d') === visit.day)) selectedSpot = spot;
    }
    if (selectedSpot) {
      selectedSpot.classList.add('on');
      if (selectedSpot.hasAttribute('data-map-card')) selectedSpot.setAttribute('aria-pressed', 'true');
    }
  }

  function costFilter() {
    return {
      day_no: state.cday || undefined,
      category: state.ctype || undefined,
      hide_unspent: state.hideUnspent || undefined
    };
  }

  function budgetMapFilter(cf) {
    var days = costFilterDays(data, cf);
    return {
      cost_day_no: cf.day_no,
      category: cf.category,
      days: days,
      budgetUnlinked: days.length === 0 && filterBudgetItems(data.budget_items, cf).length > 0 || undefined
    };
  }

  /* 地图只看当前页签，独立保留的 chip 值仍由 trip:state 回传。 */
  function filterState() {
    if (activeTab === 'tab-trip' && state.day) return { day_no: state.day };
    if (activeTab === 'tab-cost') {
      var cf = costFilter();
      if (cf.day_no || cf.category) return budgetMapFilter(cf);
    }
    return {};
  }

  function addMapFilterReset(hint) {
    var clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'chip';
    clear.textContent = '清除筛选';
    listen(clear, 'click', function () {
      if (activeTab === 'tab-cost') setState({ cday: 0, ctype: '' });
      else if (activeTab === 'tab-trip') setState({ day: 0, spot: '' });
    });
    hint.appendChild(clear);
    return clear;
  }

  function reconcileFilterSelection(detail) {
    if ((!state.spot && !selectedSegment) || (!detail.day_no && !detail.days)) return false;
    var scope = selectMapScope(data, buildMapPayloadWithColors(data, CTX.segmentModeColors), detail);
    var clearedSpot = !!state.spot && !scope.places.some(function (place) { return place.key === state.spot; });
    if (clearedSpot) {
      state.spot = '';
      markSpot('');
    }
    if (selectedSegment && !scope.segments.some(function (segment) { return segment.id === selectedSegment; })) {
      markSegment('');
    }
    return clearedSpot;
  }

  function emitFilter() {
    var detail = filterState();
    var clearedSpot = reconcileFilterSelection(detail);
    emit(root, 'trip:filter', detail);
    return clearedSpot;
  }

  function notifyHost() {
    if (typeof opts.onStateChange === 'function') {
      try { opts.onStateChange(getState()); } catch (e) {}
    }
    emit(root, 'trip:state', getState());
  }

  function getState() {
    return { day: state.day, cday: state.cday, ctype: state.ctype, spot: state.spot, hideUnspent: state.hideUnspent };
  }

  function markChip(container, attr, value) {
    var box = nodeOf(root, container);
    if (!box || typeof box.querySelectorAll !== 'function') return;
    var buttons = box.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i += 1) {
      var raw = buttons[i].getAttribute(attr);
      var selected = String(raw) === String(value);
      buttons[i].classList.toggle('on', selected);
      buttons[i].setAttribute('aria-pressed', String(selected));
      if (selected) revealChip(box, buttons[i]);
    }
  }

  /* 重画与筛选无关的控件状态（chip 高亮 / 侧栏折叠 / Tab），保证重绘后仍一致 */
  function paintChips() {
    markChip('daybar', 'data-day', state.day);
    markChip('costdaybar', 'data-cday', state.cday);
    markChip('costtypebar', 'data-ctype', state.ctype);
  }

  /* 总览决策列表没有独立 id 容器：有内容时替换、清空时移除，文案仍由渲染器产出。 */
  function paintDecisions() {
    var routecard = root && typeof root.querySelector === 'function' ? root.querySelector('.routecard') : null;
    if (!routecard) return;
    var html = renderDecisions(CTX, data);
    var existing = routecard.querySelector('.decisions');
    if (existing) {
      if (html === '') existing.parentNode.removeChild(existing);
      else existing.outerHTML = html;
      return;
    }
    if (html !== '' && typeof routecard.insertAdjacentHTML === 'function') {
      routecard.insertAdjacentHTML('beforeend', html);
    }
  }

  /* 账单可能在用户展开行程详情后才到达，刷新时保留日程 DOM 与焦点。 */
  function paintCosts() {
    var cf = costFilter();
    setHtml(root, 'costsum', renderCostSummary(CTX, data, cf, actuals || undefined));
    setHtml(root, 'costoverviewmeta', renderCostOverviewMeta(CTX, data, cf, actuals || undefined));
    setHtml(root, 'costdetail', renderCostDetail(CTX, data, cf, actuals || undefined));
    setHtml(root, 'costtypesum', renderCostTypeSummary(CTX, data, cf, actuals || undefined));
  }

  function paint() {
    // 同一地点可能一天内多次到访，重画后按日期和时间轴节点恢复，不退回首行。
    var visit = selectedSpot && {
      day: selectedSpot.closest('.daycard')?.getAttribute('data-d'),
      node: selectedSpot.closest('[data-live-node]')?.getAttribute('data-live-node')
    };
    setHtml(root, 'daylist', renderDayCards(CTX, data, { day_no: state.day || undefined }));
    markSegment(selectedSegment);
    markSpot(state.spot, null, null, visit);
    paintCosts();
    setHtml(root, 'costscope', renderCostScope(CTX, data));
    setHtml(root, 'kpis', renderKpis(CTX, data));
    setHtml(root, 'routebar', renderRouteBar(CTX, data));
    paintDecisions();
    setHtml(root, 'staylist', renderStayList(CTX, data));
    setHtml(root, 'reminderlist', renderReminderList(CTX, data));
    paintChips();
  }

  function applyTripFilter() {
    paint();
    if (activeTab === 'tab-trip') emitFilter();
  }

  function applyCostFilter() {
    paint();
    if (activeTab === 'tab-cost') emitFilter();
  }

  function setState(next, silent) {
    if (!next) return;
    if (typeof next.day === 'number') state.day = next.day;
    if (typeof next.cday === 'number') state.cday = next.cday;
    if (typeof next.ctype === 'string') state.ctype = next.ctype;
    if (typeof next.hideUnspent === 'boolean') state.hideUnspent = next.hideUnspent;
    if (typeof next.spot === 'string') state.spot = next.spot;
    paint();
    emitFilter();
    if (!silent) notifyHost();
  }

  function setActuals(next) {
    var normalized = next || null;
    if (JSON.stringify(actuals || null) === JSON.stringify(normalized)) return;
    actuals = normalized;
    paintCosts();
  }

  /**
   * 写入最新行程数据并只重画数据相关区块（不替换外壳 / #map、不重绑监听）。
   * 宿主在数据更新时优先走这里，避免每次改动都整页重挂与地图重建。
   */
  function setData(next) {
    var nextData = next && next.trip ? next.trip : next;
    if (!nextData) return false;
    data = nextData;
    if (dataEl) {
      try { dataEl.textContent = JSON.stringify({ trip: data }, null, 2); } catch (e) {}
    }
    paint();
    if (emitFilter()) notifyHost();
    try {
      var nextMap = buildMapPayloadWithColors(data, CTX.segmentModeColors);
      if (nextMap) {
        try { window.__TRIP_MAP_DATA__ = nextMap; } catch (e) {}
        emit(root, 'trip:map-data', nextMap);
      }
    } catch (e) {}
    return true;
  }

  /* 节点 key 拆出定位所需的三级区间（d2-meal-breakfast / d2-slot-morning / 段 / 景点） */
  function nodeDetail(el) {
    var key = el.getAttribute('data-live-node') || '';
    var kind = el.getAttribute('data-kind') || '';
    var match = /^d(\\d+)-/.exec(key);
    var dayNo = match ? parseInt(match[1], 10) : 0;
    var grp = el.closest ? el.closest('.livegrp[data-live-group]') : null;
    var group = grp ? grp.getAttribute('data-live-group') : '';
    var slot = group && group !== 'other' ? group : '';
    return { key: key, day_no: dayNo, slot: slot, kind: kind || 'node' };
  }

  var appEl = nodeOf(root, 'app');
  var clickTarget = (appEl && typeof appEl.addEventListener === 'function') ? appEl : (typeof root.addEventListener === 'function' ? root : null);
  function hostPlaceActions() {
    return typeof root.getAttribute === 'function' && root.getAttribute('data-trip-place-actions') === '1';
  }
  function focusPlace(key, origin, dayNo) {
    state.spot = key;
    markSegment('');
    markSpot(key, origin, dayNo);
    emit(root, 'trip:focus', { place_key: key, origin: key && hostPlaceActions() ? selectedSpot : null });
    notifyHost();
  }
  // 宿主的独立地图按钮与「查看这一站」可选中地点而不重画正文。
  listen(root, 'trip:locate-place', function (ev) {
    if (!hostPlaceActions() || ev.target !== root) return;
    var key = ev.detail && ev.detail.place_key;
    if (typeof key === 'string' && key) focusPlace(key, ev.detail.origin, ev.detail.day_no);
  });
  // 地图已完成选择，只同步正文，不向地图回发聚焦事件或重绘列表。
  listen(root, 'trip:map-selection', function (ev) {
    if (!hostPlaceActions() || ev.target !== root || !ev.detail) return;
    state.spot = ev.detail.place_key || '';
    markSpot(state.spot, null, ev.detail.day_no);
    markSegment(ev.detail.segment_id || '');
    notifyHost();
  });
  function reservedInteraction(el) {
    if (!el.closest) return false;
    if (el.closest('[data-ti-edit], [data-ta-overlay], summary, a')) return true;
    // 地点、交通的详情文字与整行留白属于卡片，仅 summary 控制展开。
    if (el.closest('details:not([data-place-details]):not([data-segment-details])')) return true;
    if (!el.closest('#daylist')) return false;
    if (el.closest('button, input, select, textarea, label, [contenteditable], [role="button"]:not(.spot):not(.mini)')) return true;
    return typeof root.getAttribute === 'function' && root.getAttribute('data-ta-editing') === '1';
  }
  var priorRange = null;
  function rememberSelection() {
    var selection = document.getSelection && document.getSelection();
    priorRange = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  }
  listen(clickTarget, 'pointerdown', rememberSelection);
  listen(clickTarget, 'click', function (ev) {
    var before = priorRange;
    priorRange = null;
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    /* 宿主注入的 UI（记一笔按钮 / 面板、宿主的输入框）与 <details> 展开箭头
       不参与节点定位 / 地图聚焦分派。 */
    if (ev.defaultPrevented || reservedInteraction(el)) return;
    if (el.closest && el.closest('#daylist')) {
      var selection = document.getSelection && document.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount) {
        var range = selection.getRangeAt(0);
        // 只拦截本次拖选产生的 click；已有选区不应锁住后续点按或键盘操作。
        if (range.intersectsNode(el) && (!before || before.startContainer !== range.startContainer ||
            before.startOffset !== range.startOffset || before.endContainer !== range.endContainer ||
            before.endOffset !== range.endOffset)) return;
      }
    }
    /* 「隐藏未记账」开关：只影响费用明细列表，不改变筛选口径。 */
    var spentBtn = el.closest ? el.closest('[data-cspent]') : null;
    if (spentBtn) {
      state.hideUnspent = !state.hideUnspent;
      paint();
      notifyHost();
      return;
    }
    /* 桌面整卡选择站点，无坐标时只联动站序；窄屏由独立按钮打开地图。 */
    var spotCard = el.closest ? el.closest('.nodebody[data-place-key]') : null;
    var spotEl = spotCard && spotCard.querySelector
      ? spotCard.querySelector('.spot[data-key]')
      : (el.closest ? el.closest('.spot[data-key]') : null);
    if (spotEl) {
      if (!hostPlaceActions() || spotEl.hasAttribute('data-map-card')) {
        var spotKey = spotEl.getAttribute('data-key');
        var sameSpot = state.spot === spotKey && (!selectedSpot || selectedSpot === spotEl);
        focusPlace(sameSpot ? '' : spotKey, spotEl);
      }
      return;
    }
    /* 当日交通段整张卡片都是地图入口：按段 id 选中/取消并聚焦两端。 */
    var segEl = el.closest ? el.closest('.mini[data-from][data-to]') : null;
    if (segEl) {
      var cardSegId = segEl.getAttribute('data-segment-id') || '';
      if (selectedSegment === cardSegId) cardSegId = '';
      state.spot = '';
      markSpot('');
      markSegment(cardSegId);
      emit(root, 'trip:focus-segment', {
        segment_id: cardSegId,
        from_key: segEl.getAttribute('data-from') || '',
        to_key: segEl.getAttribute('data-to') || ''
      });
      notifyHost();
      return;
    }
    if ((state.spot || selectedSegment) && el.closest && el.closest('.panel[data-panel="trip"]') &&
        !el.closest('button, input, select, textarea, label, [contenteditable], [role="button"]')) focusPlace('');
    /* 节点行：点它就是「下一步在这里记一笔」（定位区间交给宿主，界面由宿主叠加层画） */
    var nodeEl = el.closest ? el.closest('[data-live-node]') : null;
    if (nodeEl) {
      emit(root, 'trip:node', nodeDetail(nodeEl));
      return;
    }
    var v;
    if ((v = el.getAttribute('data-day')) !== null) {
      state.day = parseInt(v, 10) || 0;
      // 用户点「全部」是明确退出单点定位并查看全程；回放状态不经过此入口。
      if (activeTab === 'tab-trip' && !state.day) {
        state.spot = '';
        markSegment('');
        emit(root, 'trip:focus-segment', { segment_id: '' });
        emit(root, 'trip:focus', { place_key: '' });
      }
      applyTripFilter();
      notifyHost();
      return;
    }
    if ((v = el.getAttribute('data-cday')) !== null) {
      state.cday = parseInt(v, 10) || 0;
      applyCostFilter();
      notifyHost();
      return;
    }
    if ((v = el.getAttribute('data-ctype')) !== null) {
      state.ctype = v;
      applyCostFilter();
      notifyHost();
    }
  });
  if (clickTarget) {
    listen(clickTarget, 'keydown', function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      if (reservedInteraction(target)) return;
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      var hit = target;
      if (!hit.matches('.mini[data-from][data-to]') &&
          !(hit.matches('.spot[data-key]') && (!hostPlaceActions() || hit.hasAttribute('data-map-card')))) return;
      ev.preventDefault();
      if (!ev.repeat && typeof hit.click === 'function') {
        rememberSelection();
        hit.click();
      }
    });
  }

  function syncTabFilters(id) {
    activeTab = id;
    var isTrip = id === 'tab-trip';
    var isCost = id === 'tab-cost';
    var df = nodeOf(root, 'dayfrow');
    if (df) df.classList.toggle('hidden', !isTrip);
    var cdf = nodeOf(root, 'costdayfrow');
    if (cdf) cdf.classList.toggle('hidden', !isCost);
    var ctf = nodeOf(root, 'costtypefrow');
    if (ctf) ctf.classList.toggle('hidden', !isCost);
    paintChips();
  }

  ['tab-trip', 'tab-cost', 'tab-stay'].forEach(function (id) {
    var el = nodeOf(root, id);
    listen(el, 'change', function () {
      if (!el.checked) return;
      syncTabFilters(id);
      var labels = (root === document || typeof root.querySelectorAll !== 'function') ? [] : root.querySelectorAll('.tab');
      var forId = scopedId(root, id);
      for (var i = 0; i < labels.length; i += 1) {
        labels[i].classList.toggle(
          'on',
          labels[i].getAttribute('data-sk') === id || labels[i].getAttribute('for') === forId
        );
      }
      emit(root, 'trip:tab', { tab: id.replace('tab-', '') });
      if (emitFilter()) notifyHost();
    });
  });
  var costRadio = nodeOf(root, 'tab-cost');
  /* 宿主可能在 boot 后才标今天、显示保活面板或调整侧栏宽度。 */
  var disposeRails = [];
  ['daybar', 'costdaybar', 'costtypebar'].forEach(function (id) {
    var bar = nodeOf(root, id);
    if (bar) disposeRails.push(bindChipRail(bar, ${JSON.stringify(chipRailDesktop)}));
  });
  var stayRadio = nodeOf(root, 'tab-stay');
  syncTabFilters(costRadio && costRadio.checked ? 'tab-cost' : (stayRadio && stayRadio.checked ? 'tab-stay' : 'tab-trip'));

  var toggle = nodeOf(root, 'sidetoggle');
  var collapseBox = nodeOf(root, 'collapse-toggle');
  function syncCollapsed(collapsed) {
    document.body.classList.toggle('collapsed', collapsed);
    if (collapseBox) collapseBox.checked = collapsed;
    if (toggle) toggle.textContent = collapsed ? '▸ 展开' : '▾ 收起';
    try { window.dispatchEvent(new Event('resize')); } catch (e) {}
  }
  listen(toggle, 'click', function () {
    syncCollapsed(!document.body.classList.contains('collapsed'));
  });
  listen(collapseBox, 'change', function () {
    syncCollapsed(collapseBox.checked);
  });

  if (opts.state) setState(opts.state, true);
  else { paint(); emitFilter(); }

  /* ── 导出 HTML 地图：公开瓦片 + 拖拽 / 缩放 ─────────────────────
   * 静态 SVG 是不执行 JS 时的降级底图；脚本跑起来后换成真实瓦片平面，
   * 滚轮 / 双击 / 按钮缩放，拖拽平移。App / Web 的 #map 由宿主 MapView 接管，不升级。 */
  function tileUrl(x, y, z) {
    var host = 'webrd0' + (((x + y) % 4) + 1) + '.is.autonavi.com';
    return 'https://' + host + '/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=' + x + '&y=' + y + '&z=' + z;
  }

  function initInteractiveMap(mapData) {
    var mapEl = nodeOf(root, 'map');
    if (!mapEl) return;
    // App / Web / 分享页的 #map 由宿主 MapView 接管；只有独立打开的导出文件升级。
    var app = nodeOf(root, 'app');
    if (app && app.getAttribute('data-layout') === 'embedded') return;
    var stages = mapEl.querySelectorAll ? mapEl.querySelectorAll('.mpsvg__stage') : [];
    var stage = stages && stages[0];
    if (!stage || typeof stage.querySelector !== 'function') {
      var hint = mapEl.querySelector('.maphint');
      if (!hint) return;
      hint.classList.add('mpsvg__empty');
      hint.setAttribute('role', 'status');
      hint.textContent = '';
      var hintLabel = document.createTextNode('');
      hint.appendChild(hintLabel);
      var hintClear = addMapFilterReset(hint);
      var updateHint = function (detail) {
        var scope = selectMapScope(data, mapData, detail);
        hintLabel.nodeValue = mapEmptyText(scope.places, detail);
        hintClear.hidden = !(detail && (detail.day_no || Array.isArray(detail.days)));
      };
      listen(root, 'trip:filter', function (ev) { updateHint(ev.detail); });
      updateHint(filterState());
      return;
    }
    var mapAllPlaces = mapData.places || [];

    var view = document.createElement('div');
    view.className = 'mpsvg__view';
    var tileBox = document.createElement('div');
    tileBox.className = 'mpsvg__tiles';
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'mpsvg__overlay');
    // 覆盖层的静态 CSS 是 pointer-events:none（不挡拖拽）；这里改为可点，
    // 落点 / 路段点击才收得到。事件仍冒泡到 view，拖拽 / 滚轮照常工作。
    svg.style.pointerEvents = 'auto';
    view.appendChild(tileBox);
    view.appendChild(svg);
    stage.innerHTML = '';
    stage.appendChild(view);

    var tools = document.createElement('div');
    tools.className = 'mpsvg__zoom';
    var zin = document.createElement('button');
    zin.type = 'button';
    zin.textContent = '＋';
    zin.title = '放大';
    var zout = document.createElement('button');
    zout.type = 'button';
    zout.textContent = '－';
    zout.title = '缩小';
    var zreset = document.createElement('button');
    zreset.type = 'button';
    zreset.textContent = '⟲';
    zreset.title = '回到全程视野';
    tools.appendChild(zin);
    tools.appendChild(zout);
    tools.appendChild(zreset);
    stage.appendChild(tools);

    var MINZ = 3;
    var MAXZ = 17;
    var view3 = { z: 4, cx: 0, cy: 0 };
    var w = stage.clientWidth || 800;
    var h = stage.clientHeight || 600;
    var visiblePlaces = mapAllPlaces.filter(hasMapPoint);
    var scopedPlaces = mapAllPlaces;
    var visibleSegments = mapData.segments || [];
    var activeSegmentId = '';
    var activeSpot = '';
    var filterActive = false;
    var lastFilter = {};
    var infoKey = '';
    var animFrame = 0;

    function stopAnim() {
      if (animFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(animFrame);
      animFrame = 0;
    }

    function reduceMotion() {
      try {
        return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      } catch (e) { return false; }
    }

    function animateView(target, duration) {
      stopAnim();
      if (reduceMotion() || typeof requestAnimationFrame !== 'function') {
        view3.z = target.z;
        view3.cx = target.cx;
        view3.cy = target.cy;
        render();
        return;
      }
      var fromZ = view3.z;
      var fromScale = Math.pow(2, fromZ);
      var targetScale = Math.pow(2, target.z);
      var fromX = view3.cx / fromScale;
      var fromY = view3.cy / fromScale;
      var toX = target.cx / targetScale;
      var toY = target.cy / targetScale;
      var started = 0;
      var total = duration || 220;
      render();
      function frame(now) {
        if (!started) started = now;
        var t = Math.min(1, (now - started) / total);
        var e = 1 - Math.pow(1 - t, 3);
        var z = fromZ + (target.z - fromZ) * e;
        var scale = Math.pow(2, z);
        view3.z = z;
        view3.cx = (fromX + (toX - fromX) * e) * scale;
        view3.cy = (fromY + (toY - fromY) * e) * scale;
        render();
        if (t < 1) animFrame = requestAnimationFrame(frame);
        else animFrame = 0;
      }
      animFrame = requestAnimationFrame(frame);
    }

    /* 地图点击看板：内容全部来自数据区同一份 TripData（buildPlaceCard），不在地图里另写一套。 */
    var popup = document.createElement('div');
    popup.className = 'mpsvg__popup';
    popup.style.cssText = 'position:absolute;z-index:5;max-width:280px;box-sizing:border-box;' +
      'padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#fff;' +
      'box-shadow:0 4px 16px rgba(15,23,42,.18);font:12px/1.6 sans-serif;color:#334155';
    popup.hidden = true;
    view.appendChild(popup);
    var popupArrow = document.createElement('span');
    popupArrow.style.cssText = 'position:absolute;width:10px;height:10px;background:#fff;transform:rotate(45deg);pointer-events:none';
    popup.addEventListener('pointerdown', function (ev) {
      if (ev.stopPropagation) ev.stopPropagation();
    });
    popup.addEventListener('wheel', function (ev) {
      if (ev.stopPropagation) ev.stopPropagation();
    }, { passive: true });

    /* 空交集提示：筛选生效但一个地点都不剩时明确告诉用户，不回退成全量地图。 */
    var emptyHint = document.createElement('div');
    emptyHint.className = 'mpsvg__empty';
    emptyHint.hidden = true;
    emptyHint.setAttribute('role', 'status');
    var emptyLabel = document.createTextNode('');
    emptyHint.appendChild(emptyLabel);
    var clearFilterButton = addMapFilterReset(emptyHint);
    emptyHint.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
      'font:12px/1.8 sans-serif;color:#64748b;background:rgba(255,255,255,.9);' +
      'border:1px solid #cbd5e1;border-radius:8px;padding:6px 12px;z-index:2';
    view.appendChild(emptyHint);
    var scopeLabel = mapEl.querySelector('.mpsvg__head > span');
    var scopeLabelText = scopeLabel ? scopeLabel.textContent : '';

    function hideInfo() {
      popup.hidden = true;
      popup.innerHTML = '';
      infoKey = '';
    }

    function showInfo(key) {
      var card = buildPlaceCard(data, key);
      if (!card || !card.title) return;
      while (popup.firstChild) popup.removeChild(popup.firstChild);
      var head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:8px';
      var title = document.createElement('b');
      title.style.cssText = 'flex:1';
      title.textContent = card.title;
      var close = document.createElement('button');
      close.type = 'button';
      close.title = '关闭';
      close.setAttribute('data-close-info', '1');
      close.style.cssText = 'border:0;background:transparent;color:#64748b;cursor:pointer';
      close.textContent = '✕';
      head.appendChild(title);
      if (card.typeLabel) {
        var typeTag = document.createElement('span');
        typeTag.style.cssText = 'flex:none;padding:1px 6px;border-radius:999px;background:#e2f3ef;color:#0f766e;font-size:10.5px;font-weight:700';
        typeTag.textContent = card.typeLabel;
        head.appendChild(typeTag);
      }
      head.appendChild(close);
      popup.appendChild(head);
      if (card.badges && card.badges.length > 0) {
        var badgeBox = document.createElement('div');
        badgeBox.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:6px';
        for (var bi = 0; bi < card.badges.length; bi += 1) {
          var badge = document.createElement('span');
          badge.style.cssText = 'display:inline-flex;align-items:baseline;gap:4px;padding:1px 6px;border-radius:6px;background:#f1f5f9;font-size:11px;line-height:1.6';
          var badgeLabel = document.createElement('b');
          badgeLabel.style.cssText = 'color:#64748b;font-weight:600';
          badgeLabel.textContent = card.badges[bi].label;
          var badgeValue = document.createElement('span');
          badgeValue.style.cssText = 'color:#0f172a';
          badgeValue.textContent = card.badges[bi].value;
          badge.appendChild(badgeLabel);
          badge.appendChild(badgeValue);
          badgeBox.appendChild(badge);
        }
        popup.appendChild(badgeBox);
      }
      var groupTitles = { info: '实用信息', tips: '看点与贴士', rating: '口碑依据' };
      var lastGroup = '';
      for (var r = 0; r < card.fields.length; r += 1) {
        var field = card.fields[r];
        if (field.group !== lastGroup) {
          lastGroup = field.group;
          var groupTitle = document.createElement('div');
          groupTitle.style.cssText = 'margin-top:8px;font-size:11px;font-weight:700;color:#64748b;line-height:1.5';
          groupTitle.textContent = groupTitles[field.group] || '';
          popup.appendChild(groupTitle);
        }
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:6px;margin-top:3px;white-space:normal;word-break:break-word';
        var label = document.createElement('span');
        label.style.cssText = 'flex:none;min-width:52px;color:#64748b;font-weight:600';
        label.textContent = field.label;
        var valueEl = document.createElement('span');
        valueEl.style.cssText = 'flex:1;min-width:0;color:#334155';
        valueEl.textContent = field.value;
        row.appendChild(label);
        row.appendChild(valueEl);
        popup.appendChild(row);
      }
      if (card.link) {
        var linkBox = document.createElement('div');
        linkBox.style.cssText = 'margin-top:8px';
        var link = document.createElement('a');
        link.href = card.link.href;
        link.target = '_blank';
        link.rel = 'noopener';
        link.style.color = '#0f766e';
        link.textContent = card.link.label;
        linkBox.appendChild(link);
        popup.appendChild(linkBox);
      }
      popup.appendChild(popupArrow);
      popup.hidden = false;
      infoKey = key;
      popup.style.animation = 'none';
      if (typeof popup.getBoundingClientRect === 'function') popup.getBoundingClientRect();
      popup.style.animation = 'mpsvg-pop .16s ease-out';
      positionPopup();
    }

    function positionPopup() {
      if (popup.hidden || !infoKey) return;
      var place = null;
      for (var pi = 0; pi < mapAllPlaces.length; pi += 1) {
        if (mapAllPlaces[pi].key === infoKey) { place = mapAllPlaces[pi]; break; }
      }
      if (!place) return;
      if (typeof place.lat !== 'number' || typeof place.lng !== 'number') {
        popup.classList.add('mpsvg__popup--docked');
        popup.style.left = '12px';
        popup.style.top = 'auto';
        popup.style.bottom = '52px';
        popupArrow.style.display = 'none';
        return;
      }
      popup.classList.remove('mpsvg__popup--docked');
      popupArrow.style.display = '';
      var pos = worldXY(place.lng, place.lat, view3.z);
      var anchor = { x: pos.x - (view3.cx - w / 2), y: pos.y - (view3.cy - h / 2) };
      var result = positionMapPopup(
        anchor,
        { width: w, height: h },
        { width: popup.offsetWidth || 300, height: popup.offsetHeight || 0 }
      );
      popup.style.left = result.left + 'px';
      popup.style.top = result.top + 'px';
      popup.style.bottom = 'auto';
      popupArrow.style.left = (result.arrowX - 5) + 'px';
      if (result.placement === 'top') {
        popupArrow.style.top = 'auto';
        popupArrow.style.bottom = '-6px';
        popupArrow.style.borderRight = '1px solid #cbd5e1';
        popupArrow.style.borderBottom = '1px solid #cbd5e1';
        popupArrow.style.borderLeft = '0';
        popupArrow.style.borderTop = '0';
      } else {
        popupArrow.style.top = '-6px';
        popupArrow.style.bottom = 'auto';
        popupArrow.style.borderLeft = '1px solid #cbd5e1';
        popupArrow.style.borderTop = '1px solid #cbd5e1';
        popupArrow.style.borderRight = '0';
        popupArrow.style.borderBottom = '0';
      }
    }

    function boundsAt(z) {
      var minX = Infinity;
      var minY = Infinity;
      var maxX = -Infinity;
      var maxY = -Infinity;
      var source = visiblePlaces;
      if (source.length === 0) return null;
      for (var k = 0; k < source.length; k += 1) {
        var pt = worldXY(source[k].lng, source[k].lat, z);
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
    }

    function fit(animate) {
      w = stage.clientWidth || w;
      h = stage.clientHeight || h;
      stopAnim();
      var box = boundsAt(MAXZ);
      if (!box) {
        render();
        return;
      }
      var z = MAXZ;
      while (z > MINZ && (box.maxX - box.minX > w * 0.88 || box.maxY - box.minY > h * 0.88)) {
        z -= 1;
        box = boundsAt(z);
      }
      if (box.maxX - box.minX < 1e-6 && box.maxY - box.minY < 1e-6) {
        z = 12;
        box = boundsAt(z);
      }
      var target = { z: z, cx: (box.minX + box.maxX) / 2, cy: (box.minY + box.maxY) / 2 };
      if (animate) animateView(target, 220);
      else {
        view3.z = target.z;
        view3.cx = target.cx;
        view3.cy = target.cy;
        render();
      }
    }

    function addSvg(name, attrs) {
      var node = document.createElementNS('http://www.w3.org/2000/svg', name);
      var key;
      for (key in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, key)) node.setAttribute(key, attrs[key]);
      }
      return node;
    }

    function render() {
      var z = view3.z;
      var tz = Math.round(z);
      if (tz < MINZ) tz = MINZ;
      if (tz > MAXZ) tz = MAXZ;
      var tileScale = Math.pow(2, z - tz);
      var n = Math.pow(2, tz);
      var left = view3.cx - w / 2;
      var top = view3.cy - h / 2;
      var tilePx = TILE * tileScale;
      var tileLeft = left / tileScale;
      var tileTop = top / tileScale;
      var tx0 = Math.floor(tileLeft / TILE);
      var tx1 = Math.floor((tileLeft + w / tileScale) / TILE);
      var ty0 = Math.max(0, Math.floor(tileTop / TILE));
      var ty1 = Math.min(n - 1, Math.floor((tileTop + h / tileScale) / TILE));
      var html = '';
      var count = 0;
      var ty;
      var tx;
      for (ty = ty0; ty <= ty1 && count < 80; ty += 1) {
        for (tx = tx0; tx <= tx1 && count < 80; tx += 1) {
          var wrapped = ((tx % n) + n) % n;
          html += '<img alt="" src="' + tileUrl(wrapped, ty, tz) + '" style="left:' +
            (tx * tilePx - left) + 'px;top:' + (ty * tilePx - top) +
            'px;width:' + tilePx + 'px;height:' + tilePx + 'px" referrerpolicy="no-referrer">';
          count += 1;
        }
      }
      tileBox.innerHTML = html;
      var emptyText = mapEmptyText(scopedPlaces, lastFilter);
      emptyHint.hidden = !emptyText;
      emptyLabel.nodeValue = emptyText;
      clearFilterButton.hidden = !filterActive;
      if (scopeLabel) {
        var missing = scopedPlaces.length - visiblePlaces.length;
        scopeLabel.textContent = !filterActive && !missing ? scopeLabelText :
          '地图 · ' + visiblePlaces.length + ' 个地点' + (visiblePlaces.length && missing ? ' · 另有 ' + missing + ' 个地点暂无坐标' : '');
      }

      while (svg.firstChild) svg.removeChild(svg.firstChild);
      svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);

      var segs = visibleSegments;
      for (var pass = 0; pass < 2; pass += 1) {
        for (var s = 0; s < segs.length; s += 1) {
          var seg = segs[s];
          if (!seg.from || !seg.to) continue;
          if (typeof seg.from.lat !== 'number' || typeof seg.from.lng !== 'number') continue;
          if (typeof seg.to.lat !== 'number' || typeof seg.to.lng !== 'number') continue;
          var active = !!(activeSegmentId && seg.id === activeSegmentId);
          if (pass === 0 && active) continue;
          if (pass === 1 && !active) continue;
          var dimmed = !!activeSegmentId && !active;
          var a = worldXY(seg.from.lng, seg.from.lat, z);
          var b = worldXY(seg.to.lng, seg.to.lat, z);
          var color = mapData.mode_colors[seg.mode] || '#64748b';
          var x1 = a.x - left;
          var y1 = a.y - top;
          var x2 = b.x - left;
          var y2 = b.y - top;
          if (active) {
            svg.appendChild(
              addSvg('line', {
                x1: x1,
                y1: y1,
                x2: x2,
                y2: y2,
                stroke: '#fff',
                'stroke-width': '12',
                'stroke-linecap': 'round',
                opacity: '0.95'
              })
            );
          }
          svg.appendChild(
            addSvg('line', {
              x1: x1,
              y1: y1,
              x2: x2,
              y2: y2,
              stroke: color,
              'stroke-width': active ? '7' : '3',
              'stroke-linecap': 'round',
              opacity: active ? '1' : (dimmed ? '0.2' : '0.85'),
              'data-segment-line': seg.id || '',
              'data-segment-active': active ? 'true' : 'false'
            })
          );
          var dx = x2 - x1;
          var dy = y2 - y1;
          if (Math.abs(dx) + Math.abs(dy) > 0.001) {
            var asz = active ? 10 : 7;
            var deg = Math.atan2(dy, dx) * 180 / Math.PI;
            svg.appendChild(
              addSvg('polygon', {
                points: asz + ',0 ' + (-asz * 0.72) + ',' + (-asz * 0.68) + ' ' + (-asz * 0.72) + ',' + (asz * 0.68),
                fill: color,
                stroke: '#fff',
                'stroke-width': active ? '1.5' : '1',
                opacity: active ? '1' : (dimmed ? '0.25' : '0.85'),
                transform: 'translate(' + ((x1 + x2) / 2) + ' ' + ((y1 + y2) / 2) + ') rotate(' + deg.toFixed(1) + ')',
                'pointer-events': 'none'
              })
            );
          }
          // 透明粗线是点击热区：3px 的细线在触屏上几乎点不中。
          svg.appendChild(
            addSvg('line', {
              x1: x1,
              y1: y1,
              x2: x2,
              y2: y2,
              stroke: 'transparent',
              'stroke-width': '14',
              'data-segment-id': seg.id || '',
              style: 'cursor:pointer'
            })
          );
        }
      }

      var placed = [];
      for (var p = 0; p < visiblePlaces.length; p += 1) {
        var point = visiblePlaces[p];
        var pos = worldXY(point.lng, point.lat, z);
        var x = pos.x - left;
        var y = pos.y - top;
        if (x < -40 || x > w + 40 || y < -40 || y > h + 40) continue;
        var dot = addSvg('circle', {
          cx: x, cy: y, r: 5, fill: '#0f766e', stroke: '#fff', 'stroke-width': 2,
          'data-key': point.key, style: 'cursor:pointer'
        });
        var title = addSvg('title', {});
        title.textContent = point.name;
        dot.appendChild(title);
        svg.appendChild(dot);

        var tw = Math.min(180, String(point.name).length * 11 + 8);
        var flip = x > w - tw - 20;
        var lx = flip ? x - 8 : x + 8;
        var box = { x1: flip ? lx - tw : lx, y1: y - 11, x2: flip ? lx : lx + tw, y2: y + 5 };
        var clash = false;
        for (var c = 0; c < placed.length; c += 1) {
          var other = placed[c];
          if (!(box.x2 < other.x1 || box.x1 > other.x2 || box.y2 < other.y1 || box.y1 > other.y2)) {
            clash = true;
            break;
          }
        }
        if (clash) continue;
        placed.push(box);
        var text = addSvg('text', {
          x: lx, y: y + 4, 'text-anchor': flip ? 'end' : 'start', 'class': 'mpsvg__lb'
        });
        text.textContent = point.name;
        svg.appendChild(text);
      }
      if (!popup.hidden && infoKey) positionPopup();
    }

    function zoomAt(delta, px, py) {
      var oldZ = view3.z;
      var nextZ = Math.max(MINZ, Math.min(MAXZ, oldZ + delta));
      if (nextZ === oldZ) return;
      var scale = Math.pow(2, nextZ - oldZ);
      var worldX = (view3.cx - w / 2 + px) * scale;
      var worldY = (view3.cy - h / 2 + py) * scale;
      view3.z = nextZ;
      view3.cx = worldX - px + w / 2;
      view3.cy = worldY - py + h / 2;
      render();
    }

    zin.addEventListener('click', function () { zoomAt(1, w / 2, h / 2); });
    zout.addEventListener('click', function () { zoomAt(-1, w / 2, h / 2); });
    zreset.addEventListener('click', function () {
      if (activeSpot) {
        applySpotFocus('');
        return;
      }
      activeSegmentId = '';
      markSegment('');
      hideInfo();
      fit(true);
    });

    view.addEventListener('wheel', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('.mpsvg__popup')) return;
      ev.preventDefault();
      stopAnim();
      var rect = view.getBoundingClientRect();
      zoomAt(ev.deltaY < 0 ? 1 : -1, ev.clientX - rect.left, ev.clientY - rect.top);
    }, { passive: false });

    var drag = null;
    var dragMoved = false;
    view.addEventListener('pointerdown', function (ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.target && ev.target.closest && (
        ev.target.closest('.mpsvg__popup') ||
        ev.target.closest('[data-key]') ||
        ev.target.closest('[data-segment-id]')
      )) return;
      stopAnim();
      dragMoved = false;
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
    });
    view.addEventListener('pointermove', function (ev) {
      if (!drag || (drag.id !== undefined && ev.pointerId !== drag.id)) return;
      var dx = ev.clientX - drag.x;
      var dy = ev.clientY - drag.y;
      if (!dragMoved) {
        if (Math.abs(dx) + Math.abs(dy) <= 2) return;
        dragMoved = true;
        view.classList.add('dragging');
        try { view.setPointerCapture(ev.pointerId); } catch (e) {}
      }
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      view3.cx -= dx;
      view3.cy -= dy;
      render();
    });
    function endDrag() {
      drag = null;
      view.classList.remove('dragging');
    }
    view.addEventListener('pointerup', endDrag);
    view.addEventListener('pointercancel', endDrag);
    view.addEventListener('pointerleave', function () { if (drag) endDrag(); });
    view.addEventListener('dblclick', function (ev) {
      var rect = view.getBoundingClientRect();
      zoomAt(1, ev.clientX - rect.left, ev.clientY - rect.top);
    });

    /* 点击落点 → 看板；点击路段 → 高亮并聚焦（参考设计里的 click 看板 / focusSegment）。 */
    svg.addEventListener('click', function (ev) {
      if (dragMoved) { dragMoved = false; return; }
      var el = ev.target;
      if (!el || !el.getAttribute) return;
      var segNode = el.getAttribute('data-segment-id') !== null
        ? el
        : (el.closest ? el.closest('[data-segment-id]') : null);
      if (segNode) {
        var segKey = segNode.getAttribute('data-segment-id') || '';
        activeSegmentId = activeSegmentId === segKey ? '' : segKey;
        activeSpot = '';
        hideInfo();
        markSegment(activeSegmentId);
        if (state.spot) {
          state.spot = '';
          markSpot('');
          notifyHost();
        }
        render();
        return;
      }
      var dotNode = el.getAttribute('data-key') !== null
        ? el
        : (el.closest ? el.closest('[data-key]') : null);
      if (dotNode) {
        var dotKey = dotNode.getAttribute('data-key') || '';
        activeSegmentId = '';
        markSegment('');
        if (infoKey === dotKey && !popup.hidden) {
          clearSpot();
          return;
        }
        activeSpot = dotKey;
        if (state.spot !== dotKey) {
          state.spot = dotKey;
          markSpot(dotKey);
          notifyHost();
        }
        showInfo(dotKey);
        render();
        return;
      }
      if (activeSpot || !popup.hidden || activeSegmentId) clearSpot();
    });
    popup.addEventListener('click', function (ev) {
      var el = ev.target;
      var close = el && el.closest ? el.closest('[data-close-info]') : null;
      if (!close) return;
      if (ev.stopPropagation) ev.stopPropagation();
      clearSpot();
    });

    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        w = stage.clientWidth || w;
        h = stage.clientHeight || h;
        render();
      }, 120);
    });

    function applyMapFilter(detail, animate) {
      lastFilter = detail || {};
      if (!Array.isArray(lastFilter.days) && (lastFilter.category || lastFilter.cost_day_no)) {
        // 直接调用也走预算日期 × 类型的同一推导。
        lastFilter = Object.assign({}, lastFilter, budgetMapFilter({
          day_no: lastFilter.cost_day_no || undefined,
          category: lastFilter.category || undefined
        }));
      }
      filterActive = !!(lastFilter.day_no || lastFilter.mode || Array.isArray(lastFilter.days));
      var scope = selectMapScope(data, mapData, lastFilter);
      scopedPlaces = scope.places;
      visiblePlaces = scopedPlaces.filter(hasMapPoint);
      visibleSegments = scope.segments;
      if (activeSpot && !scopedPlaces.some(function (place) { return place.key === activeSpot; })) {
        activeSpot = '';
        hideInfo();
        if (state.spot) {
          state.spot = '';
          markSpot('');
          notifyHost();
        }
      }
      if (activeSegmentId && !visibleSegments.some(function (segment) { return segment.id === activeSegmentId; })) {
        activeSegmentId = '';
        markSegment('');
      }
      fit(animate !== false);
    }

    function clearSpot() {
      activeSegmentId = '';
      markSegment('');
      if (state.spot) {
        state.spot = '';
        markSpot('');
        notifyHost();
      }
      if (activeSpot) {
        applySpotFocus('');
      } else {
        hideInfo();
        if (filterActive) fit(true);
        else render();
      }
    }

    /* 点「看点」→ 聚焦镜头并弹看板；可见集只由日期 / 费用筛选控制。 */
    function applySpotFocus(key) {
      if (key && !scopedPlaces.some(function (place) { return place.key === key; })) return;
      activeSpot = key || '';
      activeSegmentId = '';
      if (!activeSpot) {
        hideInfo();
        applyMapFilter(lastFilter);
        return;
      }
      var focusPlace = null;
      for (var i = 0; i < mapAllPlaces.length; i += 1) {
        if (mapAllPlaces[i].key === activeSpot) { focusPlace = mapAllPlaces[i]; break; }
      }
      if (!focusPlace) { hideInfo(); return; }
      showInfo(activeSpot);
      if (hasMapPoint(focusPlace)) {
        var point = worldXY(focusPlace.lng, focusPlace.lat, 13);
        animateView({ z: 13, cx: point.x, cy: point.y }, 220);
      } else {
        render();
      }
    }

    /* 当日交通卡点击：高亮并聚焦该段两端，其他交通线与筛选结果保持不变。 */
    function applySegmentFocus(detail) {
      var from = detail && detail.from_key;
      var to = detail && detail.to_key;
      var segId = detail && detail.segment_id;
      if (typeof segId === 'string' && segId === '') {
        activeSpot = '';
        applyMapFilter(lastFilter);
        return;
      }
      if (!from || !to) {
        activeSegmentId = '';
        markSegment('');
        applyMapFilter(lastFilter);
        return;
      }
      if (!visibleSegments.some(function (segment) {
        return segId ? segment.id === segId : segment.from_key === from && segment.to_key === to;
      })) return;
      activeSpot = '';
      hideInfo();
      activeSegmentId = segId || '';
      markSegment(activeSegmentId);
      var fromPlace = null;
      var toPlace = null;
      for (var p = 0; p < mapAllPlaces.length; p += 1) {
        if (mapAllPlaces[p].key === from) fromPlace = mapAllPlaces[p];
        if (mapAllPlaces[p].key === to) toPlace = mapAllPlaces[p];
      }
      if (fromPlace && toPlace && typeof fromPlace.lat === 'number' && typeof fromPlace.lng === 'number'
        && typeof toPlace.lat === 'number' && typeof toPlace.lng === 'number') {
        var pa = worldXY(fromPlace.lng, fromPlace.lat, 12);
        var pb = worldXY(toPlace.lng, toPlace.lat, 12);
        animateView({ z: 12, cx: (pa.x + pb.x) / 2, cy: (pa.y + pb.y) / 2 }, 220);
      } else {
        render();
      }
    }

    var mapTarget = (root === document || (typeof document !== 'undefined' && root === document.body))
      ? document
      : root;
    listen(mapTarget, 'trip:filter', function (ev) {
      applyMapFilter((ev && ev.detail) || {});
    });
    listen(mapTarget, 'trip:focus', function (ev) {
      applySpotFocus((ev && ev.detail && ev.detail.place_key) || '');
    });
    listen(mapTarget, 'trip:focus-segment', function (ev) {
      applySegmentFocus((ev && ev.detail) || {});
    });
    listen(mapTarget, 'keydown', function (ev) {
      if (ev.key === 'Escape' && (activeSpot || !popup.hidden || activeSegmentId)) clearSpot();
    });

    applyMapFilter(filterState(), false);
    if (state.spot) applySpotFocus(state.spot);
  }

  var mapData = null;
  try {
    mapData = buildMapPayloadWithColors(data, CTX.segmentModeColors);
  } catch (e) { mapData = null; }
  if (mapData) {
    try { window.__TRIP_MAP_DATA__ = mapData; } catch (e) {}
    emit(root, 'trip:map-data', mapData);
    try { initInteractiveMap(mapData); } catch (e) {}
  }

  var handle = {
    root: root,
    getState: getState,
    setState: setState,
    setActuals: setActuals,
    setData: setData,
    isStale: function () { return nodeOf(root, 'trip-data') !== dataEl; },
    destroy: function () {
      disposeRails.forEach(function (dispose) { dispose(); });
      for (var i = 0; i < listeners.length; i += 1) {
        try { listeners[i].target.removeEventListener(listeners[i].type, listeners[i].handler); } catch (e) {}
      }
      listeners = [];
    }
  };
  instances.push(handle);
  return handle;
}

/* ── 对外的宿主协议 ──────────────────────────────────────────────────── */
function instanceOf(root) {
  if (!root) return instances.length > 0 ? instances[instances.length - 1] : null;
  for (var i = 0; i < instances.length; i += 1) {
    if (instances[i].root === root) return instances[i];
  }
  return null;
}

function dropInstance(target) {
  var existing = instanceOf(target);
  if (existing) existing.destroy();
  for (var i = instances.length - 1; i >= 0; i -= 1) {
    if (instances[i].root === target) instances.splice(i, 1);
  }
}

function boot(root, options) {
  var target = root || (rootsToBoot()[0] || document);
  if (!target) return null;
  dropInstance(target);
  return startInstance(target, options);
}

/* 需要启动的宿主：页面上每个行程实例（#app 的父元素）。
   每个宿主各启动一次，绝不互相覆盖。 */
function rootsToBoot() {
  var list = [];
  if (typeof document.querySelectorAll !== 'function') return list;
  var apps = document.querySelectorAll('#app[data-sk="app"]');
  for (var i = 0; i < apps.length; i += 1) {
    var app = apps[i];
    var host = app && app.parentNode ? app.parentNode : null;
    if (host) list.push(host);
  }
  return list;
}

/* 宿主在挂载时会把自己的启动参数（筛选态 / 宿主注入列数据）挂在根元素的
   __tripBoot 上：脚本是异步执行的（动态插入的 <script> 由浏览器排队执行），
   宿主的同步 boot 调用可能早于脚本安装 —— 那时由这里的自动启动接手，
   拿 __tripBoot 里的同一份参数启动，行为与宿主显式启动完全一致。 */
function autoboot() {
  var roots = rootsToBoot();
  if (roots.length === 0) {
    // 兜底：极简环境（只有 id 索引、没有 querySelectorAll）以 document 为根。
    if (document.getElementById && !instanceOf(document)) startInstance(document, null);
    return;
  }
  for (var i = 0; i < roots.length; i += 1) {
    var host = roots[i];
    var existing = instanceOf(host);
    if (existing) {
      // DOM 已被整段替换（root 还在但数据节点变了）→ 已有实例必须销毁重建。
      if (typeof existing.isStale !== 'function' || !existing.isStale()) continue;
      dropInstance(host);
    }
    startInstance(host, host && host.__tripBoot ? host.__tripBoot : null);
  }
}

if (typeof window !== 'undefined') {
  window.__tripRendererBoot = function (root, options) { return boot(root, options); };
  window.__tripRendererSetActuals = function (actuals, root) {
    var inst = instanceOf(root);
    if (inst) inst.setActuals(actuals);
  };
  window.__tripRendererSetState = function (next, root) {
    var inst = instanceOf(root);
    if (inst) inst.setState(next);
  };
  window.__tripRendererSetData = function (next, root) {
    var inst = instanceOf(root);
    return inst && typeof inst.setData === 'function' ? inst.setData(next) : false;
  };
  window.__tripRendererGetState = function (root) {
    var inst = instanceOf(root);
    return inst ? inst.getState() : null;
  };
  window.__tripRendererDestroy = function (root) {
    if (!root) {
      var fallback = instanceOf(null);
      if (fallback) fallback.destroy();
      return;
    }
    dropInstance(root);
  };
  window.__tripRendererAutoboot = autoboot;
}

if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
  document.addEventListener('DOMContentLoaded', function () { try { autoboot(); } catch (e) {} });
  /* 脚本在 body 末尾、结构与数据区之后：即便 readyState 仍为 loading，
     当前文档里的 #app 已经就位，可以直接启动（同步解析型环境也依赖这一点）。 */
  try { if (rootsToBoot().length > 0) autoboot(); } catch (e) {}
} else {
  try { autoboot(); } catch (e) {}
}
})();`;
}
