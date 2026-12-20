/**
 * 共享回归测试夹具
 * 提供参考样例读取与克隆工具；数值断言写在各自的测试文件中。
 */
import { readFileSync } from 'node:fs';

import type { TripData } from '../../src/types/index.js';

/** 参考样例 fixture（数值基线 的唯一权威真值来源）。 */
const FIXTURE_PATH = new URL('../../src/__fixtures__/reference-sample.json', import.meta.url);

/** 参考行程（3 人出行）。 */
export function referenceTrip(): TripData {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as TripData;
}

/** 结构化深拷贝。 */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 去掉 2 条孤儿口碑（`star` / `liuguo`）后的参考行程。
 * 用于隔离"孤儿口碑 → L2"与其余校验项的相互影响（C.3）。
 */
export function referenceTripWithoutOrphanRatings(): TripData {
  const trip = clone(referenceTrip());
  delete trip.ratings['wuming'];
  delete trip.ratings['laohuai'];
  return trip;
}

/**
 * 最小可用行程（数值基线 基线 2：1 天 / 1 地点 / 1 预算项）。
 *
 * 8 个内容维度全部非空 —— 这是 AI 产出质量不可控时的容错与校验策略「内容维度完整性」维度不报缺失的前提，
 * 也是数值基线中的「最小行程导入判定与均价取偶」条目「导入判定 L0」的样本。
 *
 * 预算项刻意取 low=100 / high=101 —— 数值基线中的「最小行程导入判定与均价取偶」条目 明确要求验证
 * 「.5 取偶」：avgOf(100, 101) = 100.5 → 100（取偶）。
 */
export function minimalTrip(): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '最小可用行程',
    meta: {
      travelers: 3,
      origin: '测试出发地',
      destinations: ['测试目的地'],
      date_from: '2031-05-01',
      date_to: '2031-05-01',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2031-05-01',
        title: '第 1 天 · 测试目的地',
        place_keys: ['p1'],
        slots: { morning: '上午安排', afternoon: '下午安排', evening: '晚上安排' },
        meal_ids: ['m-d1-breakfast'],
      },
    ],
    places: [
      { key: 'p1', name: '测试地点', lat: 22.001, lng: 100.002, type: 'spot' },
    ],
    place_infos: {
      p1: { desc: '测试描述', food: '测试美食', guide_url: 'https://example.invalid/guide' },
    },
    ratings: {
      p1: { place_key: 'p1', score: '4.5–5.0', platform: '示例平台', verdict: '必去' },
    },
    meals: {
      'm-d1-breakfast': { id: 'm-d1-breakfast', day_no: 1, slot: 'breakfast', text: '早餐内容' },
    },
    segments: [
      {
        id: 's1',
        day_no: 1,
        mode: 'walk',
        from_key: 'p1',
        to_key: 'p1',
        how: '走路',
        duration: '10 分钟',
      },
    ],
    transit_details: {
      '1|p1>p1': { ref: '1|p1>p1', line: '步行', first_last: '全天', ticket_channel: '无需购票' },
    },
    budget_items: [
      { id: 'b1', day_no: 1, category: '门票', item: '测试门票', low: 100, high: 101, count_basis: 'per_person', node_key: 'd1-spot-p1' },
    ],
  };
}
