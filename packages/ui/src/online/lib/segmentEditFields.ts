/**
 * 交通段详情栏的**字段描述器**（路线级编辑的数据侧）。
 * ---------------------------------------------------------------
 * 与 `placeEditFields.ts` 相同：`SegmentDetailPanel.tsx` 只按描述器渲染，
 * 不直接读写行程正文字段；字段提取与「文本 → 补丁」解析都留在 `.ts` 模块里。
 */

import type { Segment, TransitDetail, TripData } from '@tripatlas/core/types';
import type { SegmentMovePatch } from '@tripatlas/core';

/** 交通段可编辑字段 key。 */
export type SegmentEditFieldKey = 'how' | 'alert' | 'line' | 'first_last' | 'ticket_channel';

/** 一个交通段文本表单项的描述（`.tsx` 只按它渲染）。 */
export interface SegmentEditField {
  key: SegmentEditFieldKey;
  label: string;
  testId: string;
  value: string;
  placeholder?: string;
}

/** 按当前交通段在视图里找到公交 / 班线明细（按天与起终点匹配 ref）。 */
export function segmentTransitDetail(
  data: TripData | null | undefined,
  segment: Segment | null | undefined,
): TransitDetail | undefined {
  if (!data || !segment) return undefined;
  return data.transit_details[`${segment.day_no}|${segment.from_key}>${segment.to_key}`];
}

/** 交通段详情的文本表单项。 */
export function segmentEditFields(segment: Segment, transit?: TransitDetail): SegmentEditField[] {
  return [
    {
      key: 'how',
      label: '怎么走',
      testId: 'segment-edit-how',
      value: segment.how ?? '',
      placeholder: '如：地铁 2 号线到钟楼，再步行 5 分钟',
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

/**
 * 把交通段详情的一次文本提交翻译成 `SegmentMovePatch`。
 *
 * @returns 无变化 / 非法（「怎么走」不允许清空）时返回 `null`
 */
export function toSegmentMovePatch(
  data: TripData | null | undefined,
  segmentId: string,
  key: string,
  text: string,
): SegmentMovePatch | null {
  const segment = data?.segments.find((item) => item.id === segmentId);
  if (!segment) return null;
  const transit = segmentTransitDetail(data, segment);
  const field = segmentEditFields(segment, transit).find((item) => item.key === key);
  if (!field) return null;
  const trimmed = text.trim();
  if (trimmed === field.value.trim()) return null;
  if (key === 'how' && trimmed === '') return null;
  const value = trimmed === '' ? undefined : trimmed;
  switch (key) {
    case 'how':
      return { how: value as string };
    case 'alert':
      return { alert: value };
    case 'line':
      return { line: value };
    case 'first_last':
      return { first_last: value };
    case 'ticket_channel':
      return { ticket_channel: value };
    default:
      return null;
  }
}
