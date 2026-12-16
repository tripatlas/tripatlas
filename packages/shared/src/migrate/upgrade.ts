/**
 * 行程数据契约升级（v1 → v2）。
 * ---------------------------------------------------------------
 * v2 的增量：
 * - `budget_items[].id`：预算项稳定标识（账单 `budget_item_id` 按它关联）；
 * - `contract_version` / `renderer_version` 对齐当前常量。
 *
 * 升级是**纯函数**（不改入参），在导入解析、服务端存版本 / 读版本等入口调用；
 * 缺失 id 的旧数据补齐后即可直接被渲染器与记账关联消费。
 */

import type { BudgetItem } from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';

/**
 * 补齐预算项 id：保留已有合法且不重复的 id，缺失或重复的按 `b{n}` 顺延分配。
 *
 * @param items 预算项列表
 * @returns 带唯一 id 的新列表
 */
export function ensureBudgetItemIds(
  items: readonly BudgetItem[],
): Array<BudgetItem & { id: string }> {
  const used = new Set<string>();
  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (id !== '') used.add(id);
  }
  const seen = new Set<string>();
  let next = 1;
  return items.map((item) => {
    const raw = typeof item.id === 'string' ? item.id.trim() : '';
    let id = raw;
    if (id === '' || seen.has(id)) {
      while (used.has(`b${next}`)) next += 1;
      id = `b${next}`;
      used.add(id);
      next += 1;
    }
    seen.add(id);
    return item.id === id ? (item as BudgetItem & { id: string }) : { ...item, id };
  });
}

/**
 * 把行程数据升级到当前契约版本（纯函数）。
 *
 * @param input 任意版本的 TripData（对象）
 * @returns 升级后的新对象；未含 `budget_items` 时也会补齐版本号
 */
export function upgradeTripData<T extends Record<string, unknown>>(input: T): T {
  const trip: Record<string, unknown> = { ...input };
  trip['contract_version'] = CONTRACT_VERSION;
  trip['renderer_version'] = RENDERER_VERSION;
  if (Array.isArray(trip['budget_items'])) {
    trip['budget_items'] = ensureBudgetItemIds(trip['budget_items'] as BudgetItem[]).map((item) => {
      const rawCategory: string = item.category;
      const category = rawCategory === '机票' ? '城际交通' : item.category;
      return category === item.category
        ? item
        : { ...item, category: category as BudgetItem['category'] };
    });
  }
  return trip as T;
}
