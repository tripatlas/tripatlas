// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useAsyncData } from '../src/online/hooks/useAsyncData.js';

afterEach(cleanup);

it('StrictMode 重新挂载后仍能读取和刷新', async () => {
  let value = '初始';
  const { result } = renderHook(() => useAsyncData(async () => value, []), { wrapper: StrictMode });
  await waitFor(() => expect(result.current.data).toBe('初始'));
  value = '刷新';
  await act(async () => { expect(await result.current.reload()).toEqual({ status: 'success' }); });
  expect(result.current.data).toBe('刷新');
});

it('刷新失败返回错误并保留旧值，迟到的成功不能清除该错误', async () => {
  const failure = new Error('读取失败');
  let resolve!: (value: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  let next = Promise.resolve('原值');
  const { result } = renderHook(() => useAsyncData(() => next, []));
  await waitFor(() => expect(result.current.data).toBe('原值'));
  await act(async () => {
    next = pending;
    const slow = result.current.reload();
    next = Promise.reject(failure);
    expect(await result.current.reload()).toEqual({ status: 'error', error: failure });
    resolve('迟到');
    expect(await slow).toEqual({ status: 'stale' });
  });
  expect(result.current.data).toBe('原值');
  expect(result.current.error).toBe(failure);
  expect(result.current.loading).toBe(false);
});

it('停用读取后丢弃先前请求的迟到结果', async () => {
  let resolve!: (value: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  const { result, rerender } = renderHook((enabled) => useAsyncData(() => pending, [], enabled), {
    initialProps: true,
  });
  rerender(false);
  await act(async () => { resolve('过期'); });
  expect(result.current.loading).toBe(false);
  expect(result.current.data).toBeNull();
});
