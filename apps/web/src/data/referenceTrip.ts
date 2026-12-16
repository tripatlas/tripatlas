/**
 * 参考行程（**回归基线专用，不进入运行时**）。
 * ---------------------------------------------------------------
 * 【为什么单独一个文件】参考样例的迁移产物是「同源渲染 / 数量基线 / 跨端对拍」
 * 的**对照物**，只在测试与基线生成脚本里使用；它**不是**产品数据，
 * 因此运行时代码（页面、仓储、登录）一律不得引用本模块。
 *
 * 【原则】
 * - 行程数据来自**共享包的迁移器**（`@tripatlas/shared/migrate`），
 * 输入是仓库内的参考样例（旧格式 8 对象）—— 与回归基线同一份数据；
 * - 前端**不自己算钱**，账单份额由共享包的分摊引擎计算（见各测试用例）。
 *
 * 【迁移参数必须显式钉死】迁移器的年份缺省值是**当前年份**，
 * 不钉死的话迁移结果会随系统时间漂移（跨端对拍会立刻失败）。
 */

import { migrateLegacy, type LegacyBundle } from '@tripatlas/shared/migrate';
import type { TripData } from '@tripatlas/shared/types';
import rawLegacy from './fixtures/reference-sample.json';

/** 参考样例（旧格式）。 */
const legacy = rawLegacy as unknown as LegacyBundle;

/** 参考样例的迁移参数（Web 端与客户端、基线快照必须完全一致）。 */
export const REFERENCE_MIGRATE_OPTIONS = {
  travelers: 3,
  title: '合成样例',
  year: 2031,
} as const;

/**
 * 构造参考行程（参考样例 → 新契约）。
 *
 * 【为什么导出】渲染基线快照（`src/test/__snapshots__/trip-render-reference.html`）
 * 与基线生成脚本**共用这一段迁移逻辑**，因此基线与实际渲染的数据在构造路径上
 * 就是同一份，不可能漂移。
 */
export function buildReferenceTrip(): TripData {
  return migrateLegacy(legacy, REFERENCE_MIGRATE_OPTIONS);
}
