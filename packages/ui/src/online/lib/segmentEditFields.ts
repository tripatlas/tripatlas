/**
 * 交通段详情栏的**字段描述器**（路线级编辑的数据侧）。
 * ---------------------------------------------------------------
 * 与 `placeEditFields.ts` 相同：`SegmentDetailPanel.tsx` 只按描述器渲染，
 * 不直接读写行程正文字段；字段提取与「文本 → 补丁」解析都留在 `.ts` 模块里。
 *
 * 字段顺序与行程正文里交通卡片的展示顺序一致：
 * 怎么走 → 耗时 → 费用 → 特别提醒 → 线路 / 班线 → 首末班 → 购票 / 预约。
 * 交通方式由面板顶部的下拉单独选择（不走文本字段）。
 */

import type { Segment, TransitDetail, TripData } from '@tripatlas/core/types';
import type { SegmentMovePatch, TripCost, TripMove } from '@tripatlas/core/trip';

/** 交通段可编辑字段 key。 */
export type SegmentEditFieldKey =
  | 'how'
  | 'duration'
  | 'cost'
  | 'alert'
  | 'line'
  | 'first_last'
  | 'ticket_channel';

/** 一个交通段文本表单项的描述（`.tsx` 只按它渲染）。 */
export interface SegmentEditField {
  key: SegmentEditFieldKey;
  label: string;
  testId: string;
  value: string;
  placeholder?: string;
  /** 输入键盘类型：耗时用 numeric，费用用 decimal。 */
  inputMode?: 'numeric' | 'decimal';
  /** 始终单行渲染（短数值字段）。 */
  singleLine?: boolean;
}

/** 解析字段提交的结果：无变化/成功补丁/非法（附可展示的错误文案）。 */
export type SegmentFieldParse =
  | { ok: true; patch: SegmentMovePatch | null }
  | { ok: false; message: string };

/** 按当前交通段在视图里找到公交 / 班线明细（按天与起终点匹配 ref）。 */
export function segmentTransitDetail(
  data: TripData | null | undefined,
  segment: Segment | null | undefined,
): TransitDetail | undefined {
  if (!data || !segment) return undefined;
  return data.transit_details[`${segment.day_no}|${segment.from_key}>${segment.to_key}`];
}

/** 把原始 `TripMove.cost` 格式化成输入框里的可编辑文本（如 `65-72`、`300/组`）。 */
export function formatSegmentCost(cost: TripCost | undefined): string {
  if (!cost) return '';
  const range = cost.low === cost.high ? `${cost.low}` : `${cost.low}-${cost.high}`;
  return cost.basis === 'per_group' ? `${range}/组` : range;
}

/** 交通段详情的文本表单项（顺序与正文展示一致）。 */
export function segmentEditFields(
  segment: Segment,
  transit?: TransitDetail,
  move?: TripMove,
): SegmentEditField[] {
  return [
    {
      key: 'how',
      label: '怎么走',
      testId: 'segment-edit-how',
      value: segment.how ?? '',
      placeholder: '如：地铁 2 号线到钟楼，再步行 5 分钟',
    },
    {
      key: 'duration',
      label: '耗时（分钟）',
      testId: 'segment-edit-duration',
      value: typeof move?.duration_min === 'number' ? `${move.duration_min}` : '',
      placeholder: '如：90',
      inputMode: 'numeric',
      singleLine: true,
    },
    {
      key: 'cost',
      label: '费用（元）',
      testId: 'segment-edit-cost',
      value: formatSegmentCost(move?.cost),
      placeholder: '如：80、80-120，团体可写 300/组（默认按人）',
      inputMode: 'decimal',
      singleLine: true,
    },
    {
      key: 'alert',
      label: '特别提醒',
      testId: 'segment-edit-alert',
      value: segment.alert ?? '',
      placeholder: '如：末班车 22:30，预留 15 分钟换乘',
    },
    {
      key: 'line',
      label: '线路 / 班线',
      testId: 'segment-edit-line',
      value: transit?.line ?? '',
      placeholder: '如：地铁 2 号线 / 机场大巴',
    },
    {
      key: 'first_last',
      label: '首末班',
      testId: 'segment-edit-first-last',
      value: transit?.first_last ?? '',
      placeholder: '如：首班 06:10 · 末班 22:30',
    },
    {
      key: 'ticket_channel',
      label: '购票 / 预约',
      testId: 'segment-edit-ticket-channel',
      value: transit?.ticket_channel ?? '',
      placeholder: '如：现场购票 / 提前 1 天预约',
    },
  ];
}

/** 解析耗时（分钟）：空 = 清除；否则必须是正整数分钟。 */
export function parseSegmentDuration(
  text: string,
  previous?: number,
): { ok: true; patch: SegmentMovePatch | null } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: true, patch: previous === undefined ? null : { duration_min: undefined } };
  const match = /^(\d+)$/.exec(trimmed);
  if (!match) return { ok: false, message: '耗时请填正整数分钟，如 90' };
  const minutes = Number(match[1]);
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 9999) {
    return { ok: false, message: '耗时请填 1–9999 之间的整数分钟' };
  }
  return { ok: true, patch: previous === minutes ? null : { duration_min: minutes } };
}

/**
 * 解析费用：`80`、`80-120`（也接受 `~` / `至`），可带 `/人` 或 `/组` 后缀；
 * 不带后缀时沿用原有计价口径（没有则按核心默认「按人」）。空 = 清除。
 */
export function parseSegmentCost(
  text: string,
  previous?: TripCost,
): { ok: true; patch: SegmentMovePatch | null } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: true, patch: previous === undefined ? null : { cost: undefined } };
  const match = /^(\d+)(?:\s*[-–—~至]\s*(\d+))?\s*(?:\/\s*(人|组))?$/.exec(trimmed);
  if (!match) return { ok: false, message: '费用格式如 80、80-120，可加 /人 或 /组' };
  const low = Number(match[1]);
  const high = match[2] === undefined ? low : Number(match[2]);
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    return { ok: false, message: '费用请填数字，如 80、80-120' };
  }
  if (high < low) return { ok: false, message: '费用区间上限不能小于下限' };
  const suffix = match[3];
  const basis = suffix === '组' ? 'per_group' : suffix === '人' ? 'per_person' : previous?.basis;
  const note = previous?.note;
  const cost: TripCost = {
    low,
    high,
    ...(basis ? { basis } : {}),
    ...(note ? { note } : {}),
  };
  const unchanged =
    previous !== undefined &&
    previous.low === cost.low &&
    previous.high === cost.high &&
    previous.basis === cost.basis &&
    previous.note === cost.note;
  return { ok: true, patch: unchanged ? null : { cost } };
}

/**
 * 解析交通段详情的一次文本提交。
 *
 * @returns 成功时给出补丁（无变化为 `null`）；非法时给出可展示的错误文案。
 */
export function parseSegmentFieldEdit(
  data: TripData | null | undefined,
  segmentId: string,
  key: string,
  text: string,
  move?: TripMove,
): SegmentFieldParse {
  const segment = data?.segments.find((item) => item.id === segmentId);
  if (!segment) return { ok: true, patch: null };
  const transit = segmentTransitDetail(data, segment);
  const field = segmentEditFields(segment, transit, move).find((item) => item.key === key);
  if (!field) return { ok: true, patch: null };
  const trimmed = text.trim();

  if (key === 'duration') return parseSegmentDuration(trimmed, move?.duration_min);
  if (key === 'cost') return parseSegmentCost(trimmed, move?.cost);

  if (trimmed === field.value.trim()) return { ok: true, patch: null };
  if (key === 'how' && trimmed === '') return { ok: false, message: '怎么走不能为空' };
  const value = trimmed === '' ? undefined : trimmed;
  switch (key) {
    case 'how':
      return { ok: true, patch: { how: value as string } };
    case 'alert':
      return { ok: true, patch: { alert: value } };
    case 'line':
      return { ok: true, patch: { line: value } };
    case 'first_last':
      return { ok: true, patch: { first_last: value } };
    case 'ticket_channel':
      return { ok: true, patch: { ticket_channel: value } };
    default:
      return { ok: true, patch: null };
  }
}

/**
 * 把交通段详情的一次文本提交翻译成 `SegmentMovePatch`。
 *
 * @returns 无变化 / 非法（如「怎么走」被清空、耗时或费用格式不对）时返回 `null`
 */
export function toSegmentMovePatch(
  data: TripData | null | undefined,
  segmentId: string,
  key: string,
  text: string,
  move?: TripMove,
): SegmentMovePatch | null {
  const result = parseSegmentFieldEdit(data, segmentId, key, text, move);
  return result.ok ? result.patch : null;
}
