/**
 * `ApiError` 解析服务端**嵌套**错误结构 `{ error: { code, message } }`。
 * ---------------------------------------------------------------
 * 服务端 unified errorHandler 一律返回：
 * `{ error: { code, message, details, request_id } }`。
 * 若前端只认顶层字段，所有业务错误都会退化成「请求失败（HTTP 400）」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, request } from '../src/services/http/client';

describe('ApiError 解析嵌套错误', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('嵌套 `{ error: { code, message } }` → message/code 正确', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 'VALIDATION_FAILED',
                message: '金额必须是整数分',
                details: { field: 'amount' },
                request_id: 'r1',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );

    const error = await request('/api/plans/p/expenses', { method: 'POST', body: {} }).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.status).toBe(400);
    expect(apiError.code).toBe('VALIDATION_FAILED');
    expect(apiError.message).toBe('金额必须是整数分');
  });
});
