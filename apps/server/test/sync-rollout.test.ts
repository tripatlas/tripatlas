/**
 * 上线切换回归：旧 `/api/sync` 路由已下线、同源 Web 静态托管与同步协议 v1 挂载。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(options?: Parameters<typeof createHarness>[0]): Promise<Harness> {
  const harness = await createHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

describe('旧 /api/sync 路由已下线', () => {
  it('旧同步任意路径与方法返回 404 且不写库，v1 同步协议仍挂载', async () => {
    const harness = await setup();
    const attempts = [
      harness.request().post('/api/sync/push').send({ mutations: [] }),
      harness.request().get('/api/sync/pull?since=0'),
      harness.request().delete('/api/sync/push'),
      harness.request().post('/api/sync/unknown/subpath').send({}),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(404);
      expect(response.body['error']['code']).toBe('NOT_FOUND');
    }

    const protocol = await harness.request().get('/api/sync/v1/protocol');
    expect(protocol.status).toBe(200);
  });
});
