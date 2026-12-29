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
