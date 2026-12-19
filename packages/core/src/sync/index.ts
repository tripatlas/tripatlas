/**
 * 同步相关的共享领域规则与纯视图模型（不依赖 React / MUI，也不依赖 `@tripatlas/sync`）。
 *
 * 旧 `/api/sync` 游标与同步错误文案、冲突视图模型、计划类型路由矩阵、用户文案都从
 * `@tripatlas/core/sync` 导出，供服务端、Web 与本地壳共同消费。
 */
export * from './cursor.js';
export * from './errorCopy.js';
export * from './conflictViewModel.js';
export * from './planSyncMatrix.js';
export * from './userCopy.js';
export * from './endpoints.js';
export * from './failurePolicy.js';
export * from './backoff.js';
export * from './localSyncView.js';
