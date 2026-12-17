/**
 * 类型统一出口。
 *
 * 注意：行程域（`./trip`）与记账域（`./ledger`）是**两个不同的数据域**，
 * 导入 AI 产出物时只覆盖行程域，账单域永不被导入影响。
 */
export type * from './trip.js';
export type * from './ledger.js';
export { BUDGET_CATEGORY_ORDER } from './trip.js';
