/**
 * 空行程骨架。
 *
 * 模板导出与首版草稿的对照基线都从这里构造，避免两端各自手写一份空结构。
 */
import type { TripData } from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from './version.js';

/**
 * 构造一份不含任何行程内容的 `TripData`。
 *
 * @param title 标题。
 */
export function createEmptyTrip(title = '行程模板'): TripData {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    subtitle: '出发地 · 天数 · 日期范围',
    meta: {
      travelers: 1,
      origin: '',
      destinations: [],
      date_from: '',
      date_to: '',
      days: 0,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}
