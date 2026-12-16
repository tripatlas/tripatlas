import { describe, expect, it } from 'vitest';

import { createWebServices } from '../src/services.js';

describe('web services', () => {
  it('wires the probe service to an in-memory store', async () => {
    const services = createWebServices();

    const record = await services.probe.append(' web ');
    expect(record.text).toBe('web');
    expect(await services.probe.count()).toBe(1);
    expect(services.capabilities.mode).toBe('cloud');
  });
});
