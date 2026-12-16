/**
 * 导出契约包 HTML（单文件 HTML 的分区结构 / 导出规格）。
 * ---------------------------------------------------------------
 * 契约包 = **数据契约 + 渲染器 + 样式令牌 + 内容要求清单** 的四合一可执行包（「模板」的角色定义）：
 *
 * | 区 | 名称 | 可变性 | 对应层 |
 * |---|---|---|---|
 * | ① | 契约注释 | 仅发版时改 | L1 + L4 |
 * | ② | 样式令牌（`<style id="trip-tokens">`） | **AI 可改** | L3 |
 * | ③ | 渲染器 CSS（`<style id="trip-css">`） | 仅发版时改 | L2 |
 * | ④ | 骨架外壳（`data-sk` 标记） | 仅发版时改 | L2 |
 * | ⑤ | 数据区（`<!--TRIP-DATA:BEGIN-->`） | **AI 必须填** | L1 的值 |
 * | ⑥ | 渲染器 JS（`<script id="trip-renderer">`） | 仅发版时改 | L2 |
 *
 * 导出的文件同时带 `contract_version` / `renderer_version` / `fingerprint`
 * 三处声明（数据区标记、meta 区、根节点属性），导入时可三重比对。
 *
 * 【往返无损】导出 → 解析 → 再导出，结构化 diff 必须为空（往返无损）。
 */

import type { TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { STYLE_TOKEN_NAMES, resolveTokens } from '../styles/tokens.js';
import { buildMetaRegionBlock } from '../contract/markers.js';
import { computeSkeletonFingerprint } from '../contract/fingerprint.js';
import { createTemplateMeta } from '../contract/template-meta.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { renderTripFragment, type TabKey } from '../renderer/index.js';

/** 导出选项。 */
export interface ExportOptions {
  /** 样式令牌覆盖表（L3 层）。 */
  styleTokens?: StyleTokenMap;
  /** 需要渲染的 Tab。 */
  tabs?: readonly TabKey[];
  /** 是否包含契约注释与令牌表（默认 true）。 */
  includeAnnotations?: boolean;
  /** 生成时间（ISO 8601）。仅用于注释展示，不参与指纹与往返 diff。 */
  generatedAt?: string;
  /** 文档标题（缺省用 `data.title`）。 */
  title?: string;
  /**
   * 精简模式（**给 AI 读的模板**）。
   *
   * - 数据区 JSON 去掉缩进（信息一字不少，体积约降 40%）；
   * - 地图序列化数据清空（AI 用不到坐标数组）；
   * - 省略契约附录（令牌表 / 字段表，人类阅读用）。
   *
   * **不影响指纹**：数据区、地图块、附录都不参与骨架哈希，
   * 因此精简模板导入后仍是 L0 通道，且数据完整。
   */
  compact?: boolean;
}

/** 把数据区 JSON 压成单行、清空地图数据块（不改变任何信息量）。 */
function compactFragment(fragment: string): string {
  const dataCompacted = fragment.replace(
    /(<script type="application\/json" id="trip-data">)([\s\S]*?)(<\/script>)/,
    (_m, open: string, body: string, close: string) => {
      try {
        return `${open}${JSON.stringify(JSON.parse(body))}${close}`;
      } catch {
        return `${open}${body}${close}`;
      }
    },
  );
  return dataCompacted.replace(
    /(<script type="application\/json" id="trip-map-data">)[\s\S]*?(<\/script>)/,
    '$1{}$2',
  );
}

/** 契约注释（机器可读，供导入器与人类校对）。 */
export function buildContractComment(
  fingerprint: string,
  generatedAt?: string,
): string {
  return [
    '<!--',
    'TRIP-CONTRACT',
    `contract_version: ${CONTRACT_VERSION}`,
    `renderer_version: ${RENDERER_VERSION}`,
    `fingerprint: ${fingerprint}`,
    `data_marker: TRIP-DATA:BEGIN … TRIP-DATA:END（成对出现，中间是 JSON）`,
    'style_layer: :root CSS variables only（禁止修改 HTML 骨架与渲染器逻辑）',
    'content_layer: 8 个内容维度（地点 / 补充信息 / 每日安排 / 餐食 / 交通段 / 公交明细 / 口碑 / 预算）',
    'note: 本文件包含行程内容，不含账目（导入不会影响账单）',
    ...(generatedAt ? [`generated_at: ${generatedAt}`] : []),
    '-->',
  ].join('\n');
}

/** 样式令牌表（L3 层说明 + 当前取值）。 */
export function buildTokenTable(styleTokens?: StyleTokenMap): string {
  const resolved = resolveTokens(styleTokens);
  const rows = STYLE_TOKEN_NAMES.map(
    (name) =>
      `<tr><td><code>${name}</code></td><td><code>${resolved[name] ?? ''}</code></td></tr>`,
  ).join('');
  return [
    '<section id="trip-token-table" style="display:none">',
    '<h3>样式令牌（L3 · AI 唯一可改）</h3>',
    '<p>修改下列 CSS 变量即可换肤；禁止修改 HTML 骨架与渲染器逻辑。</p>',
    `<table border="1" cellpadding="4" cellspacing="0"><thead><tr><th>变量</th><th>当前值</th></tr></thead><tbody>${rows}</tbody></table>`,
    '</section>',
  ].join('\n');
}

/** 契约注释区（L1 字段表 + L4 内容要求清单）。 */
export function buildContractAnnotations(data: TripData): string {
  const fields: Array<[string, string]> = [
    ['contract_version', '数据契约版本（本次导出：' + CONTRACT_VERSION + '）'],
    ['renderer_version', '渲染器版本（本次导出：' + RENDERER_VERSION + '）'],
    ['title', '行程标题'],
    ['subtitle', '副标题：出发地·天数·日期范围'],
    ['meta', '出行人数 / 出发地 / 目的地 / 日期范围 / 天数'],
    ['overview', '总览：KPI 数组、路线条、决策说明'],
    ['stays', '住宿分站卡：城市 / 晚数 / 推荐片区 / 参考价 / 理由'],
    ['reminders', '特别提醒：分类 + 标题 + 正文'],
    ['days[]', '行程日：day_no / date / title / place_keys / slots / meal_ids / note'],
    ['places[]', '地点：key / name / lat / lng / type（GCJ-02）/ address / open_note'],
    ['place_infos{}', '地点补充：desc / food / guide_url / ticket_note / dress_note'],
    ['ratings{}', '口碑：score / platform / ticket / duration / verdict / evidence'],
    ['meals{}', '餐食：id / day_no / slot / text'],
    ['segments[]', '交通段：day_no / mode / from_key / to_key / name / how / duration / cost_text / alert'],
    ['transit_details{}', '公交明细：ref（day_no|from_key>to_key）/ line / first_last / ticket_channel'],
    ['budget_items[]', '预算估算：day_no / category / item / low / high / note / count_basis'],
  ];
  const enums: Array<[string, string]> = [
    ['place.type', 'spot 景点 / hotel 住宿 / air 机场 / city 市区 / road 途经点 / food 餐厅'],
    ['segment.mode', 'air 飞机 / road 城际公路 / city 市内接驳 / walk 步行 / within 景区内部'],
    ['meal.slot', 'breakfast / lunch / dinner'],
    ['day.slots', 'morning / afternoon / evening'],
    ['rating.verdict', '必去 / 值得去 / 可跳过'],
    ['budget.category', '城际交通 / 住宿 / 当地交通 / 门票 / 餐饮'],
    ['count_basis', 'per_person / per_group / per_item'],
  ];
  const fieldRows = fields
    .map(([key, desc]) => `<tr><td><code>${key}</code></td><td>${desc}</td></tr>`)
    .join('');
  const enumRows = enums
    .map(([key, desc]) => `<tr><td><code>${key}</code></td><td>${desc}</td></tr>`)
    .join('');

  return [
    '<section id="trip-contract-doc" style="display:none">',
    '<h3>数据契约（L1）</h3>',
    `<table border="1" cellpadding="4" cellspacing="0"><thead><tr><th>字段</th><th>说明</th></tr></thead><tbody>${fieldRows}</tbody></table>`,
    '<h3>枚举值</h3>',
    `<table border="1" cellpadding="4" cellspacing="0"><thead><tr><th>字段</th><th>合法值</th></tr></thead><tbody>${enumRows}</tbody></table>`,
    '<h3>内容要求清单（L4）</h3>',
    '<ol><li>地点：名称 + GCJ-02 坐标 + 类型</li><li>补充信息：描述 / 吃什么 / 攻略链接</li>' +
      '<li>每日安排：上午 / 下午 / 晚上三段</li><li>餐食：早 / 午 / 晚</li>' +
      '<li>交通段：方式 / 起终点 / 怎么坐 / 耗时 / 费用 / 提醒</li>' +
      '<li>公交明细：线路 / 首末班 / 购票渠道</li><li>口碑：评分 / 点评量 / 门票 / 时长 / 取舍 / 依据</li>' +
      '<li>预算：节俭价 / 舒适价 / 说明</li></ol>',
    `<p>本行程共 ${data.days.length} 天 / ${data.places.length} 个地点 / ${data.segments.length} 段交通 / ${data.budget_items.length} 条预算。</p>`,
    '</section>',
  ].join('\n');
}

/**
 * 导出契约包 HTML。
 *
 * @param data 行程数据
 * @param options 导出选项
 */
export function exportContractPackage(data: TripData, options: ExportOptions = {}): string {
  const rendered = renderTripFragment(data, {
    ...(options.styleTokens ? { styleTokens: options.styleTokens } : {}),
    ...(options.tabs ? { tabs: options.tabs } : {}),
  });
  const fragment = options.compact ? compactFragment(rendered) : rendered;
  const fingerprint = computeSkeletonFingerprint(fragment);
  const meta = createTemplateMeta({
    fingerprint,
    ...(options.styleTokens ? { styleTokens: options.styleTokens } : {}),
  });

  const metaBlock = buildMetaRegionBlock(meta, {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    fingerprint,
  });

  const annotations =
    options.includeAnnotations === false || options.compact
      ? ''
      : [buildContractComment(fingerprint, options.generatedAt), buildTokenTable(options.styleTokens), buildContractAnnotations(data)].join(
          '\n',
        );

  const title = options.title ?? data.title ?? '行程';
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title.replace(/</g, '&lt;')}</title>`,
    '</head>',
    '<body>',
    fragment,
    metaBlock,
    annotations,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
