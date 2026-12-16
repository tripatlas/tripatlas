/**
 * 启动时注入 API 基地址：请求、上传与下载统一基于注入值（保留路径前缀）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_BASE_URL,
  configureApiBaseUrl,
  downloadBlob,
  request,
  uploadMultipart,
} from '../src/services/http/client';

describe('API 基地址启动注入', () => {
  afterEach(() => {
    configureApiBaseUrl('');
    vi.unstubAllGlobals();
  });

  it('绝对基地址带路径前缀时，请求/上传/下载都拼在该前缀下', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    expect(configureApiBaseUrl('https://api.example.test/gateway/')).toBe(
      'https://api.example.test/gateway',
    );
    expect(API_BASE_URL).toBe('https://api.example.test/gateway');

    await request('/api/me');
    await downloadBlob('/api/receipts/r1');
    const form = new FormData();
    form.append('expense_id', 'e1');
    await uploadMultipart('/api/plans/p1/receipts', form);

    expect(urls).toEqual([
      'https://api.example.test/gateway/api/me',
      'https://api.example.test/gateway/api/receipts/r1',
      'https://api.example.test/gateway/api/plans/p1/receipts',
    ]);
  });

  it('相对路径基地址拼到当前源并保留前缀', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );

    configureApiBaseUrl('/backend');
    await request('/api/plans');

    expect(urls[0]).toBe(`${window.location.origin}/backend/api/plans`);
  });
});
