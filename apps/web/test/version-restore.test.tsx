/**
 * 版本语义（Web 侧，服务端直读）。
 * ---------------------------------------------------------------
 * - 切到历史版本 → 页头常驻横幅；「设为当前」→ 版本列表多一条「回退自 vN」并自动切到新版本；
 * - 没有 itinerary:write 的用户看不到「设为当前」。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { App } from '../src/App';
import { router } from '../src/router';
import { buildReferenceTrip } from '../src/data/referenceTrip';
import { createPlan, saveItineraryVersion } from '../src/services/http/onlineApi';
import { persistSession } from '../src/data/session';
import { VersionSwitcher } from '../src/components/VersionSwitcher';
import { fakeServer, type FakeVersion } from './support/fakeServer';
import type { ItineraryVersionDetail, PlanForm } from '../src/data/types';

const FORM: PlanForm = {
  title: '版本语义',
  origin: '杭州',
  destinations: ['婺源'],
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
};

/** 造一个摘要版本（供纯组件用例使用）。 */
function fakeVersion(versionNo: number, source: ItineraryVersionDetail['source'] = 'import'): ItineraryVersionDetail {
  return {
    id: `iv_${versionNo}`,
    plan_id: 'plan_test',
    version_no: versionNo,
    data: buildReferenceTrip(),
    phases: [],
    created_at: '2031-05-01T00:00:00.000Z',
    source,
    is_active: versionNo === 2,
    ...(source === 'restore' ? { note: `回退自 v${versionNo - 1}` } : {}),
  };
}

describe('版本横幅与「设为当前」（服务端直读）', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('切到历史版本 → 横幅；设为当前 → 多一条「回退自 v1」并自动切过去', { timeout: 30000 }, async () => {
    const { token, user } = fakeServer.loginAs('owner@example.com');
    persistSession({ token, user });

    const plan = await createPlan(FORM);
    const trip = buildReferenceTrip();
    await saveItineraryVersion({ planId: plan.id, trip, source: 'import' });
    await saveItineraryVersion({ planId: plan.id, trip: { ...trip, title: '第二版' }, source: 'import' });

    const versions = fakeServer.state.versions.filter((v) => v.plan_id === plan.id);
    const v1 = versions.find((v) => v.version_no === 1) as FakeVersion;
    const v2 = versions.find((v) => v.version_no === 2) as FakeVersion;

    window.history.pushState({}, '', `/plans/${plan.id}/itinerary`);
    render(<App />);

    // 路由是模块级单例，pushState 不会重建；用 router.navigate 真正切到行程页。
    await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
    await router.navigate(`/plans/${plan.id}/itinerary`);

    await waitFor(() => expect(screen.getByTestId('version-switcher')).toBeTruthy(), { timeout: 10000 });
    const switcher = screen.getByTestId('version-switcher') as HTMLSelectElement;
    expect(switcher.value).toBe(v2.id);
    expect(screen.queryByTestId('version-history-banner')).toBeNull();

    fireEvent.change(switcher, { target: { value: v1.id } });
    const banner = await screen.findByTestId('version-history-banner');
    expect(banner.textContent).toContain('你正在查看 v1');
    expect(banner.textContent).toContain('当前为 v2');

    fireEvent.click(screen.getByTestId('banner-restore'));
    await waitFor(
      () => {
        const options = [...(screen.getByTestId('version-switcher') as HTMLSelectElement).options];
        expect(options.some((option) => option.textContent?.includes('回退自 v1'))).toBe(true);
      },
      { timeout: 10000 },
    );
    await waitFor(() => expect(screen.queryByTestId('version-history-banner')).toBeNull());

    const after = fakeServer.state.versions.filter((v) => v.plan_id === plan.id);
    expect(after).toHaveLength(3);
    const restored = after.find((v) => v.source === 'restore');
    expect(restored?.note).toBe('回退自 v1');
    expect(restored?.version_no).toBe(3);
  });
});

describe('入口按权限显隐', () => {
  it('没有 onRestore（无 itinerary:write）时不渲染「设为当前」', () => {
    render(
      <VersionSwitcher
        versions={[fakeVersion(2), fakeVersion(1)]}
        currentVersionId="iv_1"
        activeVersionId="iv_2"
        onChange={() => undefined}
      />,
    );
    expect(screen.queryByTestId('version-restore')).toBeNull();
  });

  it('查看历史版本且有 onRestore 时渲染「设为当前」', () => {
    render(
      <VersionSwitcher
        versions={[fakeVersion(2), fakeVersion(1)]}
        currentVersionId="iv_1"
        activeVersionId="iv_2"
        onChange={() => undefined}
        onRestore={() => undefined}
      />,
    );
    expect(screen.getByTestId('version-restore')).toBeTruthy();
  });

  it('正在看当前版本时不渲染「设为当前」', () => {
    render(
      <VersionSwitcher
        versions={[fakeVersion(2), fakeVersion(1)]}
        currentVersionId="iv_2"
        activeVersionId="iv_2"
        onChange={() => undefined}
        onRestore={() => undefined}
      />,
    );
    expect(screen.queryByTestId('version-restore')).toBeNull();
  });
});
