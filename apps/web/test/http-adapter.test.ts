/**
 * 在线 HTTP 适配器：统一错误映射、鉴权头、分享口令与请求取消。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OnlineApiError } from '@tripatlas/ui/online';
import { webOnlineServices } from '../src/services/onlineServices';
import {
  apiUrl,
  cancelPendingRequests,
  configureApiBaseUrl,
  request,
  setAuthToken,
  setSharePassword,
} from '../src/services/http/client';

afterEach(() => {
  cancelPendingRequests();
  setAuthToken(null);
  setSharePassword(undefined);
  vi.unstubAllGlobals();
  configureApiBaseUrl('http://localhost:8080');
});

describe('在线 HTTP 适配器', () => {
  it('服务端嵌套错误映射为 OnlineApiError（保留状态码、业务码与消息）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: { code: 'FORBIDDEN', message: '没有计划权限' } }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );

    const error = await webOnlineServices.plans.getPlan('plan-1').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OnlineApiError);
    const apiError = error as OnlineApiError;
    expect(apiError.status).toBe(403);
    expect(apiError.code).toBe('FORBIDDEN');
    expect(apiError.message).toBe('没有计划权限');
  });

  it('鉴权头统一携带，分享口令只随公开分享接口发送', async () => {
    configureApiBaseUrl('https://api.example.test/prefix');
    setAuthToken('token-1');
    setSharePassword('secret');
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await request('/api/public/plans/token-1');
    await request('/api/plans');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [publicUrl, publicInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(publicUrl).toBe('https://api.example.test/prefix/api/public/plans/token-1');
    expect((publicInit.headers as Record<string, string>).Authorization).toBe('Bearer token-1');
    expect((publicInit.headers as Record<string, string>)['x-share-password']).toBe('secret');
    const [plansUrl, plansInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(plansUrl).toBe('https://api.example.test/prefix/api/plans');
    expect((plansInit.headers as Record<string, string>)['x-share-password']).toBeUndefined();
    expect(apiUrl('/plan/p1/ai.txt').toString()).toBe('https://api.example.test/prefix/plan/p1/ai.txt');
  });

  it('外部取消信号中止请求并抛出统一取消错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );
    const controller = new AbortController();
    const pending = request('/api/plans', { signal: controller.signal });
    controller.abort();

    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OnlineApiError);
    expect((error as OnlineApiError).code).toBe('REQUEST_ABORTED');
    expect((error as OnlineApiError).status).toBe(0);
  });

  it('取消所有进行中的请求（会话过期 / 登出时由传输层统一中止）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );
    const pending = webOnlineServices.plans.listPlans();
    cancelPendingRequests();

    await expect(pending).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });
  });
});
