/**
 * `@tripatlas/shared` —— 统一入口。
 * ---------------------------------------------------------------
 * 本包是 tripatlas 的**唯一真源**，对外提供：
 *
 * | 子路径 | 内容 |
 * |---|---|
 * | `./types` | 行程域 / 记账域类型（两个**分离**的数据域） |
 * | `./constants` | 全部枚举常量与合法性判定 |
 * | `./contract` | 契约版本、数据区标记、骨架指纹、TemplateMeta |
 * | `./styles` | 样式令牌（受保护配色契约 + L3 覆盖） |
 * | `./money` | 金额引擎（整数、.5 取偶、不可二次相乘） |
 * | `./split` | 分摊与结算（余数确定性、最少转账、双人均） |
 * | `./phase` | 住宿基地与阶段推导、账单阶段归属 |
 * | `./budget` | 预算估算汇总（与实际支出完全隔离） |
 * | `./renderer` | 同源渲染器（App / 导出 HTML 共用同一份实现） |
 * | `./parser` | 导入解析器（7 维校验、L0–L3） |
 * | `./export` | 契约包 HTML 导出 |
 * | `./migrate` | 旧格式 → 新契约迁移 |
 *
 * 【零运行时平台依赖】：顶层不触碰 `window` / `document`，不加载任何 CDN。
 */

export * from './types/index.js';
export * from './constants/index.js';
export * from './contract/index.js';
export * from './styles/index.js';
export * from './money/index.js';
export * from './split/index.js';
export * from './phase/index.js';
export * from './budget/index.js';
export * from './renderer/index.js';
export * from './parser/index.js';
export * from './export/index.js';
export * from './migrate/index.js';
export * from './geo/index.js';
export * from './ai/index.js';
export * from './permissions/index.js';
export * from './expenses/index.js';
export * from './itinerary/index.js';
export * from './sync/cursor.js';
