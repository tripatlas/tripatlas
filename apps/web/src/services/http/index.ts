/**
 * API 客户端统一出口。
 * ---------------------------------------------------------------
 * 按领域拆分（与服务端接口清单一一对应）：
 * - `client` —— 传输层 + 认证 + 后端可用性探测
 * - `plans` —— 计划（增删改查 + 转移所有权）
 * - `itinerary` —— 行程版本
 * - `expenses` —— 账单与票据
 * - `members` —— 成员
 * - `share` —— 分享
 * - `admin` —— 平台管理
 *
 * 本文件只做**再导出**，不产生第二份实现。
 */

export * from './client';
export * from './plans';
export * from './itinerary';
export * from './expenses';
export * from './members';
export * from './share';
export * from './admin';
export * from './ai';
