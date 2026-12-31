/**
 * 渲染骨架（HTML 结构 + CSS）。
 * ---------------------------------------------------------------
 * 骨架是**受保护的 L2 层**：AI 只能改数据与样式令牌（CSS 变量），不能改骨架。
 * 骨架上的 `data-sk="<id>"` 标记是**骨架指纹**的计算依据（见 `../contract/fingerprint.ts`）：
 * 任何一个标记被删除/改名，导入时都会立刻被发现并降级到 通道。
 *
 * 【两种布局（`layout`）】
 * - `standalone`（默认）：独立打开的完整渲染页面 —— 左栏 + 右侧地图的桌面双栏；
 * - `embedded`：被 App / Web 页面嵌进一个定高容器 —— `#app` 改为填满父容器，
 * 隐藏渲染器自带的标题与「收起」按钮（宿主已经有页面标题与导航），
 * 地图退成圆角卡片，避免出现「两层导航 + 两条滚动条」。
 *
 * 【筛选栏只有「日期」】需求明确去掉「方式」筛选与图例块 —— 方式图例解释的是
 * 彩色走线，而走线配色在示意地图内部已有自己的小图例（`SketchMap`）。
 */

import type { TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { tokensToDeclarations } from '../styles/tokens.js';
import type { RenderContext } from './context.js';
import { renderMapSvg } from './mapSketch.js';
import {
  renderCostDetail,
  renderCostOverviewMeta,
  renderCostScope,
  renderCostSummary,
  renderCostTypeSummary,
  renderDayCards,
  renderDecisions,
  renderKpis,
  renderReminderList,
  renderRouteBar,
  renderStayList,
} from './content.js';
import { escapeHtml } from './format.js';
import { chipRailCss } from './chipRail.js';

/** 渲染出的三个 Tab。 */
export type TabKey = 'trip' | 'cost' | 'stay';

/** 全部 Tab（默认顺序）。 */
export const ALL_TABS: readonly TabKey[] = ['trip', 'cost', 'stay'] as const;

/** 渲染布局：独立文档 / 页面内嵌。 */
export type RenderLayout = 'standalone' | 'embedded';

/**
 * 渲染器固定 CSS（L2 层，**不含** `:root` 令牌块）。
 *
 * 约定：
 * - 配色一律走 CSS 变量（L3 令牌层），AI 改变量即可换肤；
 * - Tab 切换用 **radio + CSS** 实现（无 JS 也能切），保证 React 挂载场景可用；
 * - 折叠态用 `body.collapsed`（同时提供 `:has(#collapse-toggle:checked)` 无 JS 兜底）；
 * - 费用 / 总览与提醒 Tab 保持与行程 Tab 相同的双栏结构（宽屏地图常驻）；
 * - ≤768px 单列：地图变成顶部卡片、筛选吸顶、筛选 chip 单行横滑、页面单层滚动；
 * - 费用面板用列表 / 条形汇总结构，不依赖表格，窄屏不横向溢出。
 *
 * 该 CSS 属于**受保护的 L2 层**：AI 不得修改（指纹会立刻发现）。
 */
export function renderSkeletonCss(tabs: readonly TabKey[] = ALL_TABS): string {
  const orderedTabs = ALL_TABS.filter((tab) => tabs.includes(tab));
  const tabCount = orderedTabs.length;
  const gliderWidth =
    tabCount > 0 ? `calc((100% - ${6 + (tabCount - 1) * 2}px) / ${tabCount})` : '0px';
  const tabRules = orderedTabs
    .map((tab, index) => {
      const key = tab === 'trip' ? 'trip' : tab === 'cost' ? 'cost' : 'stay';
      return (
        `#tab-${key}:checked~.panel[data-panel="${key}"]{display:block;animation:tripatlas-tabpanel-in .24s cubic-bezier(.2,.8,.2,1) both}\n` +
        `#tab-${key}:checked~.sidehead .tab[for="tab-${key}"]{color:var(--accent)}\n` +
        `#tab-${key}:focus-visible~.sidehead .tab[for="tab-${key}"]{outline:2px solid var(--accent);outline-offset:-2px}\n` +
        `#tab-${key}:checked~.sidehead .tabs::before{transform:translateX(calc(${index} * (100% + 2px)))}`
      );
    })
    .join('\n');
  const gliderRule =
    tabCount > 0
      ? `.tabs{position:relative}\n.tabs::before{content:"";position:absolute;top:3px;bottom:3px;left:3px;width:${gliderWidth};border-radius:9px;background:var(--card);box-shadow:var(--shadow-sm);pointer-events:none;z-index:0;transition:transform .26s cubic-bezier(.2,.8,.2,1)}`
      : '';
  const tabPanelKeyframes =
    '@keyframes tripatlas-tabpanel-in{from{opacity:.45;transform:translateX(10px)}to{opacity:1;transform:none}}';

  return `
/* ══════════ 基础 ══════════ */
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
#app{display:flex;height:100vh;width:100%;background:var(--bg)}

/* ══════════ 左栏 ══════════ */
#side{width:var(--side-width);flex:none;height:100vh;overflow-y:auto;overscroll-behavior:contain;background:var(--bg);border-right:1px solid var(--line);scrollbar-width:thin;scrollbar-color:#cbd5e1 transparent}
#side::-webkit-scrollbar{width:10px}
#side::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:6px;border:3px solid var(--bg)}
#side::-webkit-scrollbar-track{background:transparent}

/* 吸顶头部：标题 + 分段 Tab + 日期筛选 */
.sidehead{position:sticky;top:var(--trip-sticky-top,0px);z-index:20;background:var(--card);padding:14px 18px 10px;border-bottom:1px solid var(--line);box-shadow:var(--shadow-sm)}
#sidetoggle{position:absolute;top:14px;right:14px;z-index:2;display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);background:var(--card);color:var(--sub);font-size:12px;font-weight:600;border-radius:999px;padding:4px 10px;cursor:pointer;line-height:1.4;font-family:inherit;transition:background .16s,border-color .16s,color .16s}
#sidetoggle:hover{background:var(--soft);border-color:var(--accent-line);color:var(--accent)}
body.collapsed #side{width:var(--side-width-collapsed)}
body.collapsed .sidehead{padding:10px 4px;display:flex;flex-direction:column;align-items:center;box-shadow:none}
body.collapsed .sidehead>*:not(#sidetoggle){display:none}
body.collapsed #side>.panel[data-panel]{display:none}
body.collapsed #sidetoggle{position:static;writing-mode:vertical-rl;padding:10px 4px;letter-spacing:3px;border-radius:10px}
body:has(#collapse-toggle:checked) #side{width:var(--side-width-collapsed)}
body:has(#collapse-toggle:checked) #side>.panel[data-panel]{display:none}

h1{font-size:19px;margin:0 0 4px;font-weight:700;letter-spacing:-.01em;line-height:1.35;padding-right:80px}
.tripsub{color:var(--sub);font-size:12px;margin:0 0 12px;line-height:1.65;padding-right:80px}

/* Tab：分段控件（segmented control）—— 一眼看出是「子视图切换」而不是第二层导航 */
.tabsrow{display:flex;align-items:center;gap:8px;margin:0 0 10px;min-width:0;min-height:44px}
.tabs{flex:1;min-width:0;display:flex;gap:2px;padding:3px;background:var(--bg);border:1px solid var(--line);border-radius:12px}
${gliderRule}
.tab{flex:1;min-width:0;border:0;border-radius:9px;padding:6px 6px;background:transparent;color:var(--sub);font-size:13px;font-weight:600;white-space:nowrap;text-align:center;cursor:pointer;line-height:1.35;font-family:inherit;position:relative;z-index:1;transition:color .16s ease}
.tabs .tab{display:flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:32px;color:var(--body-ink)}
.tab::after{content:'';position:absolute;inset:-6px 0}
.tabs .tab:hover{color:var(--ink)}
.tab:active,.chips button:active{box-shadow:inset 0 0 0 2px currentColor}
.tab.on{color:var(--accent)}
.tabstate{position:absolute;width:0;height:0;opacity:0;pointer-events:none}

/* 筛选 chip */
.frow{display:flex;align-items:flex-start;gap:8px;margin-bottom:6px}
.frow.hidden{display:none}
.trip-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:nowrap;width:100%;min-height:30px;min-width:0;margin:2px 0 4px}
.trip-actions:empty{display:none}
#tab-cost:checked~.sidehead #dayfrow,#tab-stay:checked~.sidehead #dayfrow{display:none}
#tab-cost:checked~.sidehead #trip-actions,#tab-stay:checked~.sidehead #trip-actions{display:none}
#tab-cost:checked~.sidehead #costdayfrow,#tab-cost:checked~.sidehead #costtypefrow{display:flex}
.flab{flex:none;width:28px;font-size:13px;color:var(--body-ink);font-weight:700;line-height:44px;letter-spacing:.04em}
${chipRailCss}
.chips{display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:6px 0;overflow-x:auto;scrollbar-width:none;background:linear-gradient(to right,var(--card) 50%,transparent) left center/22px 100% no-repeat local,linear-gradient(to left,var(--card) 50%,transparent) right center/22px 100% no-repeat local,linear-gradient(to right,var(--line),transparent) left center/10px 100% no-repeat scroll,linear-gradient(to left,var(--line),transparent) right center/10px 100% no-repeat scroll}
/* 【字重固定 600，选中态只换底色】选中时再改 font-weight 会让 chip 变宽/变窄，
   一排能塞下的个数随之变化（「选全部时第一排到 D6，选 D1 就变成 D7」）——
   整行重排、位置跳动，用户会点错。所以所有 chip 同一字重，靠底色区分选中。 */
.chips button{position:relative;box-sizing:border-box;min-width:44px;min-height:32px;flex:none;padding:4px 10px;font-size:13px;line-height:1.5;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--body-ink);cursor:pointer;font-family:inherit;font-weight:600;transition:background .16s,border-color .16s,color .16s}
.chips button::after{content:'';position:absolute;inset:-7px -1px}
.chips button:hover{border-color:var(--accent-line);background:var(--soft);color:var(--accent)}
.chips button.on{background:var(--accent);border-color:var(--accent);color:#fff}
.chips button[aria-current="date"]:not(.on){color:var(--accent);border-color:var(--accent-line)}
.chips button:focus-visible{outline:2px solid currentColor;outline-offset:-4px}

/* ══════════ 面板 ══════════ */
.panel{display:none;padding:4px 18px 56px}
${tabRules}
.secttl{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:700;margin:20px 0 10px;letter-spacing:-.01em}
.secttl::before{content:"";flex:none;width:3px;height:14px;border-radius:2px;background:var(--accent)}
.tiny{font-size:11.5px;color:var(--sub);line-height:1.7;margin:8px 2px 0}

/* ══════════ 行程：路线概览 + 日卡片（时段 → 节点） ══════════ */
.routecard{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);padding:14px 16px;margin:14px 0 4px;box-shadow:var(--shadow-sm)}
.routecard:empty{display:none}
.routebar{font-size:13px;color:var(--warn-ink);line-height:1.85;font-weight:600}
.routebar i{font-style:normal;color:var(--accent);margin:0 6px;font-weight:700}
.rn{color:var(--accent);font-weight:700}
.rn-home{color:var(--sub)}
.decisions{list-style:decimal;margin:12px 0 0;padding-left:18px;font-size:12.5px;color:var(--body-ink);line-height:1.8}
.decisions li{padding:8px 10px;background:var(--soft);border-radius:10px}
.decisions li+li{margin-top:6px}
.decisions li::marker{color:var(--accent);font-weight:700}
.daycard{background:var(--card);border:1px solid var(--line);border-radius:var(--radius-lg);margin-top:12px;padding:16px 18px;box-shadow:var(--shadow-sm)}
.dayhd{display:flex;align-items:flex-start;gap:10px;margin-bottom:10px}
.dayhd-main{min-width:0;display:flex;flex-direction:column;gap:2px}
.daydate{font-size:13px;font-weight:650;color:var(--body-ink);line-height:1.5;letter-spacing:.01em}
.dbadge{flex:none;background:var(--accent);color:#fff;border-radius:8px;padding:4px 10px;font-size:12px;font-weight:700;letter-spacing:.02em;line-height:1.4}
.dayhd h2{font-size:15px;margin:0;font-weight:700;line-height:1.5;letter-spacing:-.01em;min-width:0;overflow-wrap:anywhere}
.slots{list-style:none;margin:0;padding:0 0 0 18px;position:relative}
.slots:not(:empty)::before{content:"";position:absolute;left:5px;top:14px;bottom:12px;border-left:1px solid var(--accent-line)}
.livegrp{position:relative;padding:3px 0}
.livegrphead{display:flex;align-items:center;gap:8px}
.livegrphead .lab::before,.livenode.sub[data-kind="spot"]::before{content:"";position:absolute;left:-17px;top:10px;width:9px;height:9px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 3px var(--card)}
.livegrphead .lab{flex:none;width:36px;color:var(--accent);font-weight:700;font-size:12px;letter-spacing:.02em;line-height:1.9;white-space:nowrap}
.livegrphead .grpsum{flex:1;min-width:0;font-size:11.5px;color:var(--sub);text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.livenodes{list-style:none;margin:0;padding:0}
.livenode{position:relative;font-size:13px;line-height:1.75;padding:5px 0}
.noderow{display:flex;align-items:flex-start;gap:8px;min-width:0}
.livenode.sub[data-kind="spot"]::before{top:19px;box-sizing:border-box;background:var(--card);border:2px solid var(--accent)}
.livenode.sub .nodebody{background:var(--soft);border-radius:10px;padding:8px 10px;overflow-wrap:anywhere}
.livenode.sub[data-kind="spot"] .nodebody,
.livenode.sub[data-kind="segment"] .mini{cursor:pointer;transition:box-shadow .16s ease,background .16s ease}
.livenode.sub[data-kind="spot"] .nodebody:hover,
.livenode.sub[data-kind="spot"] .nodebody:focus-visible,
.livenode.sub[data-kind="segment"] .mini:hover,
.livenode.sub[data-kind="segment"] .mini:focus-visible{box-shadow:0 0 0 2px var(--accent-line);outline:none}
.livenode.sub[data-kind="spot"] .nodebody.on,
.livenode.sub[data-kind="segment"] .mini.on{background:var(--soft);box-shadow:0 0 0 2px var(--accent);outline:none}
.nodebody{flex:1;min-width:0;display:flex;flex-direction:column;align-items:stretch;gap:5px}
.nodelab{flex:none;width:36px;font-size:11.5px;font-weight:700;color:var(--muted);line-height:1.95;white-space:nowrap}
.livebody{flex:1;min-width:0}
.livenode p{margin:0;color:var(--body-ink);overflow-wrap:anywhere}
.livenode.meal .livebody p{color:var(--sub)}
.livenode.meal .nodelab{color:var(--city)}
.livedetail-line{margin-top:6px}
.livedetail-group + .livedetail-group{margin-top:8px}
.livedetail-title{font-size:11px;font-weight:700;color:var(--muted);line-height:1.5;letter-spacing:.02em}
.livedetail{list-style:none;margin:2px 0 0;padding:0 0 0 44px;font-size:11.5px;color:var(--sub);line-height:1.7}
.livedetail li{overflow-wrap:anywhere}
.ptype{display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;background:var(--soft);color:var(--body-ink);font-size:13px;font-weight:600;line-height:1.55;vertical-align:1px;white-space:nowrap}
/* 地点详情与交通「怎么坐」共用折叠样式。 */
.nodebody details[data-place-details]{margin-top:0}
.nodebody details[data-place-details]>.livedetail-group{margin-top:8px}
.nodebody details[data-place-details]>.livedetail-group:first-of-type{margin-top:4px}
.nodebody .livedetail{margin-top:4px;padding-left:0;display:grid;gap:4px}
.nodebody .ld-row{display:block;padding:5px 8px;border-radius:6px;background:var(--card);border:1px solid var(--line);color:var(--body-ink);font-size:11.5px;line-height:1.7;overflow-wrap:anywhere}
.ld-label{display:inline;min-width:0;margin-right:5px;padding:0;border-radius:0;background:none;color:var(--accent);font-size:11.5px;font-weight:700;line-height:inherit;text-align:left;white-space:normal}
.ld-value{display:inline;min-width:0;color:inherit;font-size:inherit;overflow-wrap:anywhere}
.nodebody .ld-row[data-field="risk"]{background:var(--warn);border-color:transparent;color:var(--warn-ink)}
.nodebody .ld-row[data-field="risk"] .ld-label{color:inherit}
.nodebody .livedetail-group--link{margin-top:8px;padding-left:0}
.livedetail-group--link{padding-left:0}
.livedetail-link{color:var(--accent);font-weight:600;text-decoration:none}
.livedetail-link:hover,.livedetail-link:focus-visible{text-decoration:underline}
.daynote-row{display:flex;align-items:flex-start;gap:8px;margin:12px 0 2px}
.daynote-label{flex:none;padding-top:9px;font-size:11px;font-weight:700;color:var(--accent);line-height:1.4;white-space:nowrap}
.daynote-details .daynote-label{display:none}
.daynote-details .daynote-row{margin-top:4px}
.daynote{flex:1;min-width:0;padding:8px 12px;background:var(--soft);border-radius:10px;font-size:12px;color:var(--body-ink);line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere}
.dayfoot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;padding-top:8px;border-top:1px dashed var(--line)}
.daysum{flex:1;min-width:0;font-size:12px;color:var(--sub);line-height:1.8}

/* 景点：标题行（可点名称 + 评分 + 取舍标签） */
.spot{display:inline;font-size:15px;font-weight:700;line-height:1.55;border:0;background:transparent;border-radius:6px;padding:0;color:var(--ink);white-space:normal;overflow-wrap:anywhere}
.spot-link{cursor:pointer}
.spot-link:hover{color:var(--accent);text-decoration:underline}
.spot-link:focus-visible,details.more2>summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.spot.on{color:var(--warn-ink);background:var(--warn);box-shadow:0 0 0 3px var(--warn)}
.spot .st{font-style:normal;color:var(--city);font-size:11.5px;margin-left:6px;font-weight:700;white-space:nowrap}
.spot .vd{display:inline-block;font-style:normal;color:var(--accent);background:var(--soft);font-size:10.5px;font-weight:700;margin-left:5px;padding:0 6px;border-radius:999px;line-height:1.7;white-space:nowrap;vertical-align:1px}
.spot .vd.vd-must{color:#fff;background:var(--accent)}
.spot .vd.vd-skip{color:var(--muted);background:var(--bg)}
.spot.skip{color:var(--muted)}
.spot.skip .st{color:var(--muted)}
.spot.skip .vd{color:var(--muted);background:var(--bg)}

/* 交通段：方式与耗时在前，起止地点及提醒沿主线排列。 */
.mini{--c:var(--city);display:block;flex:1;min-width:0;border-radius:8px;padding:6px 8px;overflow-wrap:anywhere}
.mini .top{display:flex;align-items:flex-start;flex-wrap:wrap;gap:4px 8px;font-size:13px;line-height:1.55;color:var(--ink);font-weight:650;min-width:0}
.mini .mini-mode{color:var(--c);font-weight:700;max-width:100%}
.mini-duration{font-weight:600;color:var(--body-ink)}
.mini .mini-route{font-size:12px;color:var(--sub);margin-top:2px}
.mini .mini-route .arr{font-style:normal;color:var(--sub);margin:0 4px;font-weight:600}
.nodebody>.mchip{align-self:flex-start}
.mini>.time2,.mini>.cny2{margin-top:5px}
.mchip{display:inline-flex;align-items:baseline;gap:4px;max-width:100%;font-size:11.5px;line-height:1.55;color:var(--body-ink);background:var(--card);border:1px solid var(--line);border-radius:6px;padding:1px 6px;overflow-wrap:anywhere}
.mchip b{flex:none;font-size:10.5px;font-weight:700;color:var(--muted)}
.mini .how2,.mini .line2,.mini .time2,.mini .buy2,.mini .cny2{overflow-wrap:anywhere;font-size:11.5px;line-height:1.7;padding:5px 8px;border-radius:6px;background:var(--card);border:1px solid var(--line);color:var(--body-ink)}
.mini .how2 b,.mini .line2 b{color:var(--accent);margin-right:5px}
.mini .time2 b{color:var(--city);margin-right:5px}
.mini .buy2{color:var(--accent)}
.mini .buy2 b{color:var(--accent);margin-right:5px}
.mini .cny2{background:var(--warn);border-color:transparent;color:var(--warn-ink)}
.mini .cny2 b{color:inherit;margin-right:5px}
.t-air{--c:var(--air)}.t-road{--c:var(--road)}.t-city{--c:var(--city)}.t-walk{--c:var(--walk)}.t-within{--c:var(--within)}
details.more2{margin-top:6px;interpolate-size:allow-keywords}
details.more2>summary{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;color:var(--accent);cursor:pointer;list-style:none;outline:none;border-radius:6px;padding:2px 0;transition:transform .15s ease,color .15s ease;transform-origin:left center}
details.more2>summary:active{transform:scale(.97)}
details.more2>summary::-webkit-details-marker{display:none}
details.more2>summary::before{content:"";width:0;height:0;border-left:4px solid currentColor;border-top:3.5px solid transparent;border-bottom:3.5px solid transparent;transition:transform .15s ease}
details.more2[open]>summary::before{transform:rotate(90deg)}
details.more2::details-content{block-size:0;overflow:hidden;transition:block-size .18s ease,content-visibility .18s allow-discrete}
details.more2[open]::details-content{block-size:auto}
.more-body{display:grid;gap:4px;margin-top:4px}

/* ══════════ 费用：概览 + 预算明细列表 + 分类汇总 + 账单区块 ══════════ */
.scope{background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:8px 10px;font-size:11.5px;color:var(--sub);line-height:1.7;margin:8px 0 0}
.scope b{color:var(--ink)}
.sidehead .frow{margin-top:6px}
.sidehead .frow:last-child{margin-bottom:0}
.ovcard{background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow-sm);padding:14px;margin:12px 0 4px}
.ovcard>.secttl{margin:0 0 10px}
.ovmeta{display:flex;align-items:center;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;font-size:12px;color:var(--sub);line-height:1.6;margin-bottom:10px}
.ovmeta b{color:var(--accent);font-weight:700}
.costsum{display:grid;gap:8px;margin:0}
.costkpi{display:grid;gap:2px;background:var(--soft);border-radius:10px;padding:10px 12px;min-width:0}
.costkpi-label{font-size:11px;font-weight:700;color:var(--sub);letter-spacing:.02em}
.costkpi-main{font-size:20px;font-weight:700;color:var(--accent);line-height:1.3;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.costkpi--actual .costkpi-main{color:var(--ink)}
.costkpi-sub{font-size:11.5px;color:var(--sub);line-height:1.6;overflow-wrap:anywhere}
.scopedet{margin-top:10px}
.scopedet>summary{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:600;color:var(--sub);cursor:pointer;list-style:none;outline:none}
.scopedet>summary::-webkit-details-marker{display:none}
.scopedet>summary::before{content:"▸";color:var(--accent);font-size:11px}
.scopedet[open]>summary::before{content:"▾"}
#costpanel>.secttl{margin:22px 0 10px}
.costlistbox,.costcats{display:grid;gap:10px;margin-bottom:0}
.costdetail-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:22px 0 10px}
.costdetail-hd .secttl{margin:0}
.costdetail-chip{flex:none;display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);background:var(--card);color:var(--body-ink);border-radius:999px;padding:3px 10px;font-size:11.5px;font-weight:600;line-height:1.5;cursor:pointer;font-family:inherit;transition:background .16s,border-color .16s,color .16s}
.costdetail-chip:hover{border-color:var(--accent-line);background:var(--soft);color:var(--accent)}
.costdetail-chip.on{background:var(--accent);border-color:var(--accent);color:#fff}
.costday{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-sm);padding:10px 12px}
.costdayhd{display:flex;align-items:baseline;justify-content:space-between;gap:4px 10px;flex-wrap:wrap;margin-bottom:2px}
.costday-title{font-size:12px;font-weight:700;color:var(--accent)}
.costday-sum{font-size:11px;color:var(--sub);font-variant-numeric:tabular-nums}
.costlist,.actlist{list-style:none;margin:0;padding:0}
.costitem,.actitem{padding:8px 0;border-top:1px dashed var(--line)}
.costlist>.costitem:first-child,.actlist>.actitem:first-child{border-top:0;padding-top:4px}
.costitem-main{display:flex;align-items:baseline;gap:6px;min-width:0}
.costcat{flex:none;font-size:10.5px;font-weight:700;color:var(--accent);background:var(--soft);border-radius:999px;padding:1px 7px;line-height:1.6;white-space:nowrap}
.costitem-name{flex:1;min-width:0;font-size:12.5px;font-weight:600;color:var(--ink);line-height:1.55;overflow-wrap:anywhere}
.costitem-amt{flex:none;font-size:12.5px;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.costitem-sub{display:flex;flex-wrap:wrap;gap:4px 8px;margin-top:3px;font-size:11px;color:var(--sub);line-height:1.6}
.costitem-actual{color:var(--accent);font-weight:600;font-variant-numeric:tabular-nums}
.costitem-diff{color:var(--accent);font-weight:600;font-variant-numeric:tabular-nums}
.costitem-diff.is-over{color:#c2410c}
.costitem-note{margin:4px 0 0;font-size:11.5px;color:var(--sub);line-height:1.65;overflow-wrap:anywhere}
.costitem-note{margin:4px 0 0;font-size:11.5px;color:var(--sub);line-height:1.65;overflow-wrap:anywhere}
.costitem-acts{list-style:none;margin:5px 0 0;padding:0;display:grid;gap:4px}
.costitem-act{display:flex;align-items:baseline;gap:6px;background:var(--soft);border-radius:6px;padding:3px 8px;font-size:11.5px;line-height:1.6}
.costitem-act-note{flex:1;min-width:0;color:var(--body-ink);overflow-wrap:anywhere}
.costitem-act-amt{flex:none;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.costday-unlinked{margin-top:6px;padding-top:6px;border-top:1px dashed var(--line)}
.costday-unlinked-title{display:block;font-size:11px;font-weight:700;color:var(--sub);margin-bottom:4px}
.unlinkedlist{list-style:none;margin:0;padding:0;display:grid;gap:4px}
.unlinkeditem{display:flex;align-items:baseline;gap:6px;background:var(--soft);border-radius:6px;padding:4px 8px;font-size:11.5px;line-height:1.6}
.unlinkeditem-date{flex:none;color:var(--sub);font-size:10.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.unlinkeditem-note{flex:1;min-width:0;color:var(--body-ink);overflow-wrap:anywhere}
.unlinkeditem-amt{flex:none;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.cost-empty{margin:0;padding:14px 12px;border:1px dashed var(--line);border-radius:12px;background:var(--card);font-size:12px;color:var(--sub);text-align:center}
.costcats{display:block;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-sm);padding:4px 12px}
.costcats>.cost-empty{border:0;background:transparent;padding:12px 0}
.costcatrow{display:grid;grid-template-columns:52px minmax(0,1fr) auto auto;align-items:center;gap:8px;padding:8px 0;border-top:1px dashed var(--line)}
.costcatrow:first-child{border-top:0}
.costcatname{font-size:12px;font-weight:700;color:var(--ink);white-space:nowrap}
.costcatbar{height:6px;border-radius:999px;background:var(--soft);overflow:hidden}
.costcatbar i{display:block;height:100%;border-radius:999px;background:var(--accent);opacity:.72}
.costcatval{display:flex;flex-direction:column;align-items:flex-end;line-height:1.35;font-variant-numeric:tabular-nums}
.costcatval b{font-size:12px;font-weight:700;color:var(--ink)}
.costcatval small{font-size:10.5px;color:var(--sub);white-space:nowrap}
.costcat-act{font-size:11px;font-weight:600;color:var(--accent);white-space:nowrap;font-variant-numeric:tabular-nums;min-width:68px;text-align:right}
/* 总览与提醒 */
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0}
.kpis:empty{display:none}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;box-shadow:var(--shadow-sm);min-width:0}
.kpi b{display:block;color:var(--accent);font-size:14px;font-weight:700;line-height:1.45;white-space:normal;overflow-wrap:anywhere}
.kpi span{display:block;font-size:11.5px;color:var(--body-ink);line-height:1.55;margin-top:3px;overflow-wrap:anywhere}
.kpis+.routecard{margin-top:12px}
#staypanel .routecard{padding:16px;margin:12px 0 4px}
#staypanel #staylist .staycard{padding:14px 16px;border-radius:14px}
.staycard{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px;box-shadow:var(--shadow-sm)}
.stayhd{font-size:13px;font-weight:700;color:var(--accent);margin-bottom:8px}
.stayrow{display:flex;gap:10px;font-size:12.5px;line-height:1.75;margin-top:4px}
.stayrow>b{flex:none;width:66px;color:var(--muted);font-weight:700;font-size:12px}
.stayrow>div{flex:1;min-width:0;color:var(--body-ink);overflow-wrap:anywhere}
#reminderlist{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px;box-shadow:var(--shadow-sm);margin-bottom:10px}
#reminderlist .tips{list-style:none;margin:0;padding:0;display:grid;gap:8px}
#reminderlist .tips li{padding:10px 12px;background:var(--soft);border-radius:10px}
#reminderlist .tips li+li{margin-top:0}
.tips{margin:0;padding-left:20px;font-size:12.5px;color:var(--body-ink);line-height:1.8}
.tips li+li{margin-top:4px}
.tips b{color:var(--accent)}

/* ══════════ 地图容器（仅占位 + 序列化数据，SDK 由宿主注入） ══════════ */
#map{flex:1;height:100vh;min-width:0;background:var(--bg);position:relative;overflow:hidden}
.maphint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font-size:12.5px;color:var(--muted);text-align:center;line-height:1.9;padding:0 24px}
/* 导出行程地图（内联 SVG + 公开栅格瓦片，零外网依赖也能看点位与连线） */
.mpsvg{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg)}
.mpsvg__stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative}
.mpsvg__canvas{max-width:100%;max-height:100%;width:auto;height:auto}
.mpsvg__view{position:absolute;inset:0;overflow:hidden;background:#eef2f5;cursor:grab;touch-action:none;user-select:none}
.mpsvg__view.dragging{cursor:grabbing}
.mpsvg__tiles{position:absolute;inset:0}
.mpsvg__tiles img{position:absolute;width:256px;height:256px;pointer-events:none;-webkit-user-drag:none;user-select:none}
.mpsvg__overlay{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.mpsvg__zoom{position:absolute;right:14px;bottom:14px;z-index:3;display:flex;flex-direction:column;gap:6px}
.mpsvg__zoom button{width:34px;height:34px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--accent);font-size:17px;font-weight:700;line-height:1;cursor:pointer;box-shadow:var(--shadow-sm);font-family:inherit}
.mpsvg__zoom button:hover{background:var(--soft);border-color:var(--accent-line)}
.mpsvg__head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 14px 4px;font-size:11.5px;color:var(--sub)}
.mpsvg__lgs{margin-left:auto;display:flex;align-items:center;gap:10px}
.mpsvg__lg{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.mpsvg__lg i{width:14px;height:4px;border-radius:2px;display:inline-block}
.mpsvg__canvas{flex:1;width:100%;min-height:0}
.mpsvg__lb{font-size:11px;fill:var(--sub);paint-order:stroke;stroke:var(--bg);stroke-width:3px;stroke-linejoin:round;pointer-events:none}
@keyframes mpsvg-pop{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.mpsvg__popup--docked{left:12px!important;top:auto!important;bottom:52px!important}

/* ══════════ 嵌入模式：填满宿主容器，导航归属宿主 ══════════ */
#app[data-layout="embedded"]{height:100%;min-height:0}
#app[data-layout="embedded"] #side{width:min(520px,52%);height:100%;border-right:1px solid var(--line);background:var(--bg)}
#app[data-layout="embedded"] .sidehead{padding:10px 14px 8px}
#app[data-layout="embedded"] h1,#app[data-layout="embedded"] .tripsub,#app[data-layout="embedded"] #sidetoggle{display:none}
#app[data-layout="embedded"] .panel{padding:4px 14px 40px}
#app[data-layout="embedded"] #map{height:auto;margin:14px 14px 14px 0;border:1px solid var(--line);border-radius:var(--radius-lg);background:var(--card);box-shadow:var(--shadow-sm)}

#app[data-layout="embedded"] .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}

/* ══════════ 窄屏（≤768px）：单列 + 地图顶部卡片 + 吸顶头部 + 单层滚动 ══════════ */
@media (max-width:768px){
  #app,#app[data-layout="embedded"]{flex-direction:column;height:auto;min-height:0}
  #side,#app[data-layout="embedded"] #side{width:100%;height:auto;overflow:visible;border-right:0;border-bottom:0}
  #map{order:-1;flex:none;width:auto;height:220px;margin:12px 12px 0;border:1px solid var(--line);border-radius:var(--radius-lg);background:var(--card);box-shadow:var(--shadow-sm)}
  #app[data-layout="embedded"] #map{height:200px;margin:0 0 12px}
  .sidehead,#app[data-layout="embedded"] .sidehead{padding:12px 14px 10px}
  .frow{align-items:center}
  .chips{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}
  .chips::-webkit-scrollbar{display:none}
  #sidetoggle{display:none}
  body.collapsed #side,body:has(#collapse-toggle:checked) #side{width:100%}
  body.collapsed .sidehead>*:not(#sidetoggle){display:flex}
  .panel,#app[data-layout="embedded"] .panel{padding:4px 14px 32px}
  h1{font-size:17px;padding-right:0}
  .tripsub{padding-right:0;margin-bottom:10px}
  .kpis{grid-template-columns:repeat(2,1fr)}
  .daycard{padding:14px}
  .livenode{font-size:12.5px}
  .livedetail{padding-left:10px}
}

@media (max-width:420px){
  .tabs{border-radius:10px}
  .tab{padding:5px 4px}
  .chips button{padding:3px 9px}
  .dayhd h2{font-size:14px}
  .livegrphead .lab,.nodelab{font-size:11.5px}
  .dayfoot{gap:6px}
  .costkpi-main{font-size:18px}
  .kpi b{font-size:13px}
  .costday{padding:9px 10px}
  .costcatrow{grid-template-columns:46px minmax(0,1fr) auto auto;gap:6px}
  .costcat-act{min-width:58px}
  .daycard{padding:12px}
}

${tabPanelKeyframes}
@media (prefers-reduced-motion:reduce){
  *{transition:none!important;animation:none!important}
}
`.trim();
}

/**
 * 渲染样式令牌表（L3 层，**AI 唯一可改**）。
 *
 * 单独成块（`<style id="trip-tokens">`）有两个好处：
 * 1. 物理隔离"可改区"与"受保护区"，AI 改令牌不会碰到渲染器 CSS；
 * 2. 骨架指纹只覆盖 L2 CSS，**令牌改动不会改变指纹**（改配色是允许的行为）。
 */
export function renderTokensCss(overrides?: StyleTokenMap): string {
  return `:root{${tokensToDeclarations(overrides)}}`;
}

/** 骨架渲染选项。 */
export interface SkeletonOptions {
  /** 需要渲染的 Tab（默认全部）。 */
  tabs: readonly TabKey[];
  /** 渲染布局（默认独立文档）。 */
  layout?: RenderLayout;
}

/**
 * 渲染骨架 HTML（`<div id="app">…</div>`）。
 *
 * @param ctx 渲染上下文
 * @param data 行程数据（用于填充标题与静态内容）
 * @param options Tab / 布局选项
 */
export function renderSkeleton(
  ctx: RenderContext,
  data: TripData,
  options: SkeletonOptions,
): string {
  const tabs = options.tabs;
  const layout: RenderLayout = options.layout ?? 'standalone';
  const hasTrip = tabs.includes('trip');
  const hasCost = tabs.includes('cost');
  const hasStay = tabs.includes('stay');

  const dayChips = [
    `<button type="button" class="chip on" data-day="0" aria-pressed="true">全部</button>`,
    ...data.days.map(
      (day) => `<button type="button" class="chip" data-day="${day.day_no}" aria-pressed="false">D${day.day_no}</button>`,
    ),
  ].join('');

  const costDayChips = [
    `<button type="button" class="chip on" data-cday="0" aria-pressed="true">全部</button>`,
    ...data.days.map(
      (day) => `<button type="button" class="chip" data-cday="${day.day_no}" aria-pressed="false">D${day.day_no}</button>`,
    ),
  ].join('');

  const costTypeChips = [
    `<button type="button" class="chip on" data-ctype="" aria-pressed="true">全部</button>`,
    ...ctx.costCategories.map(
      (category) =>
        `<button type="button" class="chip" data-ctype="${escapeHtml(category)}" aria-pressed="false">${escapeHtml(
          category,
        )}</button>`,
    ),
  ].join('');

  const tabLabels: string[] = [];
  if (hasTrip) tabLabels.push(`<label class="tab on" for="tab-trip" data-sk="tab-trip">${escapeHtml(ctx.tabLabels.trip)}</label>`);
  if (hasCost) tabLabels.push(`<label class="tab" for="tab-cost" data-sk="tab-cost">${escapeHtml(ctx.tabLabels.cost)}</label>`);
  if (hasStay) tabLabels.push(`<label class="tab" for="tab-stay" data-sk="tab-stay">${escapeHtml(ctx.tabLabels.stay)}</label>`);

  const stateInputs: string[] = [];
  if (hasTrip) stateInputs.push(`<input class="tabstate" type="radio" name="trip-tab" id="tab-trip" checked>`);
  if (hasCost) stateInputs.push(`<input class="tabstate" type="radio" name="trip-tab" id="tab-cost">`);
  if (hasStay) stateInputs.push(`<input class="tabstate" type="radio" name="trip-tab" id="tab-stay">`);
  stateInputs.push(`<input class="tabstate" type="checkbox" id="collapse-toggle">`);

  /**
   * 筛选统一放在**吸顶头部**（Tab 下方）：行程只有日期，费用有日期与类型。
   * 切换 Tab 时由运行时切换对应的筛选行，滚动时始终够得着。
   */
  // `#trip-actions` 是宿主（Web 登录态）挂「编辑行程」与保存状态的空槽位：
  // 放在吸顶头部的日期筛选行下方，滚到当天晚上的节点时就地编辑时仍够得着；
  // 只属于行程子 Tab（切到别的 Tab 由 CSS 隐藏），分享页里为空且不占位。
  const tripActions = hasTrip
    ? `<span id="trip-actions" class="trip-actions" data-host-slot="trip-actions"></span>`
    : '';
  const tripFilters =
    `<div class="frow" id="dayfrow"><span class="flab">日期</span><div class="ta-chip-rail"><div class="chips" id="daybar">${dayChips}</div></div></div>`;
  const costFilterHidden = hasTrip ? ' hidden' : '';
  const costFilters =
    `<div class="frow${costFilterHidden}" id="costdayfrow"><span class="flab">日期</span><div class="ta-chip-rail"><div class="chips" id="costdaybar">${costDayChips}</div></div></div>` +
    `<div class="frow${costFilterHidden}" id="costtypefrow"><span class="flab">类型</span><div class="ta-chip-rail"><div class="chips" id="costtypebar">${costTypeChips}</div></div></div>`;

  const panels: string[] = [];

  if (hasTrip) {
    panels.push(
      `<section class="panel" data-panel="trip" data-sk="panel-trip">` +
        `<div id="daylist" data-sk="daylist">${renderDayCards(ctx, data)}</div>` +
        `</section>`,
    );
  }

  if (hasCost) {
    panels.push(
      `<section class="panel" id="costpanel" data-panel="cost" data-sk="panel-cost">` +
        `<section class="ovcard" data-testid="cost-overview">` +
        `<div class="secttl">费用概览</div>` +
        `<div class="ovmeta" id="costoverviewmeta">${renderCostOverviewMeta(ctx, data)}</div>` +
        `<div class="costsum" id="costsum" data-jump-target="budget-total" data-sk="costsum">${renderCostSummary(ctx, data)}</div>` +
        `<details class="scopedet"><summary>计费口径与说明</summary>` +
        `<div class="scope" id="costscope">${renderCostScope(ctx, data)}</div></details>` +
        `</section>` +
        `<div class="costlistbox" id="costdetail" data-sk="costdetail">${renderCostDetail(ctx, data)}</div>` +
        `<div class="secttl">分类汇总</div>` +
        `<div class="costcats" id="costtypesum" data-sk="costtypesum">${renderCostTypeSummary(ctx, data)}</div>` +
        `</section>`,
    );
  }

  if (hasStay) {
    panels.push(
      `<section class="panel" id="staypanel" data-panel="stay" data-sk="panel-stay">` +
        `<div class="secttl">行程总览</div>` +
        `<div class="kpis" id="kpis" data-overview-part="kpis" data-sk="kpis">${renderKpis(ctx, data)}</div>` +
        `<div class="routecard">` +
        `<div class="routebar" id="routebar" data-overview-part="route" data-sk="routebar">${renderRouteBar(ctx, data)}</div>` +
        `${renderDecisions(ctx, data)}` +
        `</div>` +
        `<div class="secttl">住宿安排</div>` +
        `<div id="staylist" data-sk="staylist">${renderStayList(ctx, data)}</div>` +
        `<div class="secttl">特别提醒</div>` +
        `<div id="reminderlist" data-sk="reminderlist">${renderReminderList(ctx, data)}</div>` +
        `</section>`,
    );
  }

  const subParts: string[] = [];
  if (data.meta.origin) subParts.push(`${data.meta.origin} 出发`);
  if (data.meta.destinations.length > 0) subParts.push(`去往 ${data.meta.destinations.join('、')}`);
  if (data.meta.days > 0 || data.meta.nights > 0) subParts.push(`${data.meta.days} 天 ${data.meta.nights} 晚`);
  const tripSub = subParts.join(' · ');

  return (
    `<div id="app" data-sk="app" data-layout="${layout}">` +
    `<aside id="side" data-sk="side">` +
    stateInputs.join('') +
    `<div class="sidehead" data-sk="sidehead">` +
    `<button id="sidetoggle" type="button" data-sk="sidetoggle" title="收起侧边栏" aria-label="收起或展开侧边栏">▾ 收起</button>` +
    `<h1>${escapeHtml(data.title)}</h1>` +
    `<p class="tripsub">${escapeHtml(tripSub)}</p>` +
    `<div class="tabsrow" data-sk="tabs"><div class="tabs" role="tablist" aria-label="行程视图">${tabLabels.join('')}</div></div>` +
    (hasTrip ? tripFilters + tripActions : '') +
    (hasCost ? costFilters : '') +
    `</div>` +
    panels.join('') +
    `</aside>` +
    `<div id="map" data-sk="map">${renderMapSvg(data)}</div>` +
    `</div>`
  );
}
