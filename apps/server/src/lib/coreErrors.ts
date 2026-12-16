/**
 * 共享核心错误到服务端统一错误模型的映射。
 *
 * 核心用例不感知 HTTP 状态码；服务端在此把核心 `AppError.code` 映射为
 * `{ error: { code, message } }`，保持路由与服务只处理服务端错误模型。
 */
import { AppError as CoreAppError } from '@tripatlas/core';
import { AppError } from './errors.js';

/** 执行共享核心校验 / 用例并把核心错误翻译成服务端错误。 */
export function runCore<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof CoreAppError)) throw error;
    switch (error.code) {
      case 'VALIDATION':
        throw AppError.validation(error.details, error.message);
      case 'NOT_FOUND':
        throw AppError.notFound(error.message);
      case 'FORBIDDEN':
        throw AppError.forbidden(error.details, error.message);
      case 'CONFLICT':
        throw AppError.conflict(error.details, error.message);
      case 'UNAVAILABLE':
        throw new AppError(503, 'INTERNAL_ERROR', {}, error.message);
      default:
        throw new AppError(500, 'INTERNAL_ERROR', {}, error.message);
    }
  }
}
