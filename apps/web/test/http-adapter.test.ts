/**
 * 在线 HTTP 适配器：统一错误映射、鉴权头、分享口令与请求取消。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OnlineApiError } from '@tripatlas/ui/online';
import { webOnlineServices } from '../src/services/onlineServices';
import {
  cancelPendingRequests,
  configureApiBaseUrl,
  downloadBlob,
  request,
  setAuthToken,
  setSharePassword,
  uploadMultipart,
  uploadOctets,
} from '../src/services/http/client';
import { persistSession } from '../src/services/http/session';

function abortablePendingFetch(): void {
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
}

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

  it('旧服邀请路由未注册时给出升级错误，不保留含令牌的路由详情', async () => {
    const path = '/api/invitations/tok_missing/preview';
    const fetchMock = vi.fn(async () => Response.json({
      error: { code: 'NOT_FOUND', message: `接口不存在：GET ${path}`, details: { path, method: 'GET' } },
    }, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const error: unknown = await webOnlineServices.members.previewInvitation('tok_missing').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OnlineApiError);
    expect(error).toMatchObject({
      status: 404,
      code: 'INVITATION_PREVIEW_UNSUPPORTED',
      message: '当前服务端不支持邀请预览，请联系管理员升级服务端',
      details: undefined,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('不把不完整或不合法的邀请预览响应当成有效预览', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ plan_title: '川西小环线', role: 'owner' })));

    await expect(webOnlineServices.members.previewInvitation('tok_invalid')).rejects.toMatchObject({ status: 502 });
  });

  it('个人和平台模型列表保留服务端声明的默认档位，兼容没有该字段的模型', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'POST' && new URL(url).pathname === '/api/me/ai-models') {
        return Response.json({ models: [{ id: 'a', default_reasoning_effort: 'low' }, { id: 'b' }] });
      }
      if (init.method === 'POST' && new URL(url).pathname === '/api/admin/ai-models') {
        return Response.json({ models: [{ id: 'c', default_reasoning_effort: 'none' }] });
      }
      return Response.json({}, { status: 404 });
    }));

    const input = { protocol: 'openai_chat', base_url: 'https://ai.example.com/v1' } as const;
    await expect(webOnlineServices.ai.listMyAiModels(input)).resolves.toEqual([
      { id: 'a', default_reasoning_effort: 'low' }, { id: 'b' },
    ]);
    await expect(webOnlineServices.admin.listAiModels(input)).resolves.toEqual([
      { id: 'c', default_reasoning_effort: 'none' },
    ]);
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

  it('上传与下载请求登记到统一取消集合，取消时都返回 REQUEST_ABORTED', async () => {
    abortablePendingFetch();
    const upload = uploadMultipart('/api/upload', new FormData());
    const octets = uploadOctets('/api/blob', new Uint8Array([1, 2, 3]));
    const download = downloadBlob('/api/download');
    cancelPendingRequests();

    for (const pending of [upload, octets, download]) {
      await expect(pending).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });
    }
  });

  it('外部信号取消上传与下载请求时同样返回统一取消错误', async () => {
    abortablePendingFetch();
    const uploadController = new AbortController();
    const downloadController = new AbortController();
    const upload = uploadMultipart('/api/upload', new FormData(), uploadController.signal);
    const download = downloadBlob('/api/download', downloadController.signal);
    uploadController.abort();
    downloadController.abort();

    await expect(upload).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });
    await expect(download).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });
  });

  it('登出与切换会话都会中止旧身份在途的上传/下载请求', async () => {
    abortablePendingFetch();
    const upload = uploadMultipart('/api/upload', new FormData());
    persistSession(null);
    await expect(upload).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });

    const download = downloadBlob('/api/download');
    persistSession({
      token: 'next-token',
      user: {
        id: 'u2',
        email: 'next@example.com',
        display_name: '下一账号',
        platform_role: 'user',
        status: 'active',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    });
    await expect(download).rejects.toMatchObject({ status: 0, code: 'REQUEST_ABORTED' });
  });
});
