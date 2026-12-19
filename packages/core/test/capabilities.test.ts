import { describe, expect, it } from 'vitest';

import {
  createCapabilityProfile,
  hasFeature,
  withServerCapabilities,
  type AppFeature,
} from '../src/capabilities.js';

describe('能力档案与服务端清单合并', () => {
  it('本地未绑定档案保持静态在线能力裁剪', () => {
    const profile = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
    expect(hasFeature(profile, 'externalAi')).toBe(true);
    expect(hasFeature(profile, 'maps')).toBe(true);
    expect(hasFeature(profile, 'localExport')).toBe(true);
    expect(hasFeature(profile, 'remoteConnection')).toBe(true);
    expect(hasFeature(profile, 'ownPlanSync')).toBe(true);
    expect(hasFeature(profile, 'accounts')).toBe(false);
    expect(hasFeature(profile, 'collaboration')).toBe(false);
    expect(hasFeature(profile, 'publicShare')).toBe(false);
    expect(hasFeature(profile, 'platformAdmin')).toBe(false);
    expect(hasFeature(profile, 'platformAi')).toBe(false);
    expect(hasFeature(profile, 'mcp')).toBe(false);
  });

  it('合并服务端清单：保留宿主本地能力，只增加服务端开放项', () => {
    const base = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
    const features: AppFeature[] = ['accounts', 'collaboration', 'sync'];
    const merged = withServerCapabilities(base, { features });

    expect(hasFeature(merged, 'externalAi')).toBe(true);
    expect(hasFeature(merged, 'maps')).toBe(true);
    expect(hasFeature(merged, 'localExport')).toBe(true);
    expect(hasFeature(merged, 'remoteConnection')).toBe(true);
    expect(hasFeature(merged, 'ownPlanSync')).toBe(true);
    expect(hasFeature(merged, 'accounts')).toBe(true);
    expect(hasFeature(merged, 'collaboration')).toBe(true);
    expect(hasFeature(merged, 'sync')).toBe(true);
    expect(hasFeature(merged, 'publicShare')).toBe(false);
    expect(hasFeature(merged, 'platformAdmin')).toBe(false);
    expect(hasFeature(merged, 'platformAi')).toBe(false);
    expect(hasFeature(merged, 'mcp')).toBe(false);

    expect([...base.features].sort()).toEqual(
      ['externalAi', 'localExport', 'maps', 'ownPlanSync', 'remoteConnection'],
    );
  });

  it('服务端清单为空时回退为宿主档案', () => {
    const base = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
    const merged = withServerCapabilities(base, { features: [] });

    expect([...merged.features].sort()).toEqual([...base.features].sort());
  });
});
