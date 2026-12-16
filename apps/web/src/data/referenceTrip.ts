/**
 * 参考行程（**回归基线专用，不进入运行时**）。
 * ---------------------------------------------------------------
 * 【为什么单独一个文件】参考样例是「同源渲染 / 数量基线 / 跨端对拍」的
 * **对照物**，只在测试与基线生成脚本里使用；它**不是**产品数据，
 * 因此运行时代码（页面、仓储、登录）一律不得引用本模块。
 *
 * 【原则】
 * - 行程数据直接读取仓库内的当前契约参考样例（`reference-sample.json`）——
 *   与回归基线同一份数据；
 * - 前端**不自己算钱**，账单份额由共享包的分摊引擎计算（见各测试用例）。
 */

import type { TripData } from '@tripatlas/shared/types';
import rawReference from './fixtures/reference-sample.json';

/**
 * 构造参考行程（当前契约参考样例的深拷贝）。
 *
 * 每次调用返回新对象，避免测试之间互相修改共享的模块级数据。
 */
export function buildReferenceTrip(): TripData {
  return structuredClone(rawReference) as unknown as TripData;
}
