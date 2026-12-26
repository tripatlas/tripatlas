// @vitest-environment jsdom
/**
 * 路由表：无计划上下文的 /import 不再注册页面，直接进入 404。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { createOnlineRoutes } from '../src/online/AppRouter.js';

afterEach(() => cleanup());

describe('在线路由 /import', () => {
  it('不携带计划上下文的 /import 落到 404 页面', async () => {
    const router = createMemoryRouter(createOnlineRoutes(), { initialEntries: ['/import'] });
    render(<RouterProvider router={router} />);
    expect(await screen.findByText('页面不存在')).toBeTruthy();
  });
});
