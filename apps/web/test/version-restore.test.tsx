/**
 * 版本语义（Web 侧，服务端直读）。
 * ---------------------------------------------------------------
 * - 切到历史版本 → 页头常驻横幅；「设为当前」→ 版本列表多一条「回退自 vN」并自动切到新版本；
 * - 没有 itinerary:write 的用户看不到「设为当前」。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

import { App } from '../src/App';
import { router } from '../src/App';
import { buildReferenceTrip } from './support/data/referenceTrip';
import { createPlan, saveItineraryVersion } from '../src/services/http/onlineApi';
import { persistSession } from './support/data/session';
import { VersionSwitcher, useTripShell } from '@tripatlas/ui/online';
import { webOnlineServices } from '../src/services/onlineServices';
import { fakeServer, type FakeVersion } from './support/fakeServer';
import type { Trip } from '@tripatlas/core';
import type { ItineraryVersionDetail, PlanForm } from '@tripatlas/ui/online';

/** 合法行程作者态：杭州当日往返婺源。 */
const TRIP_V1: Trip = {
  v: 1,
  title: '婺源一日',
  places: {
    home: { name: '杭州', type: 'city', city: '杭州' },
    wuyuan: { name: '婺源', type: 'spot', city: '婺源' },
  },
  days: [
    {
      title: '杭州往返婺源',
      steps: [
        {
          id: 'd1-1',
          place: 'wuyuan',
          slot: 'morning',
          do: '游览婺源',
          move: { mode: 'rail', how: '高铁 杭州→婺源' },
        },
        {
          id: 'd1-2',
          place: 'home',
          slot: 'evening',
          do: '返回杭州',
          move: { mode: 'rail', how: '高铁 婺源→杭州' },
        },
      ],
    },
  ],
};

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
    trip: TRIP_V1,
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
    await saveItineraryVersion({ planId: plan.id, trip: TRIP_V1, source: 'import' });
    await saveItineraryVersion({ planId: plan.id, trip: { ...TRIP_V1, title: '第二版' }, source: 'import' });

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

  it('当前生效内容是未封存快照：下拉显示占位项，不把旧版本误标为当前，也不显示「设为当前」', () => {
    render(
      <VersionSwitcher
        versions={[fakeVersion(2), fakeVersion(1)]}
        currentVersionId="iv_snap"
        activeVersionId="iv_snap"
        onChange={() => undefined}
        onRestore={() => undefined}
      />,
    );
    const select = screen.getByTestId('version-switcher') as HTMLSelectElement;
    expect(select.value).toBe('');
    const options = [...select.options];
    expect(options.some((option) => option.textContent === '当前内容（未封存）')).toBe(true);
    expect(options.some((option) => option.textContent?.includes('· 当前'))).toBe(false);
    expect(screen.queryByTestId('version-restore')).toBeNull();
  });

  it('当前生效内容是快照但正在查看历史版本：仍显示「设为当前」', () => {
    render(
      <VersionSwitcher
        versions={[fakeVersion(2), fakeVersion(1)]}
        currentVersionId="iv_1"
        activeVersionId="iv_snap"
        onChange={() => undefined}
        onRestore={() => undefined}
      />,
    );
    expect(screen.getByTestId('version-restore')).toBeTruthy();
  });
});

describe('行程外壳在快照生效时的视角', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('reload 跟随生效快照；查看历史版本时 reload 保留历史视角', async () => {
    const { token, user } = fakeServer.loginAs('owner@example.com');
    persistSession({ token, user });
    const plan = await createPlan(FORM);
    const v1 = await saveItineraryVersion({ planId: plan.id, trip: TRIP_V1, source: 'import' });

    const { result } = renderHook(() => useTripShell(plan.id, null, webOnlineServices));
    await waitFor(() => expect(result.current.state.versionId).toBe(v1.id));
    expect(result.current.state.versions).toHaveLength(1);

    // 自动暂存：生效指针指向未封存快照（不在版本列表里）。
    const snapshot = await saveItineraryVersion({
      planId: plan.id,
      trip: { ...TRIP_V1, title: '快照内容' },
      source: 'manual',
      mode: 'snapshot',
      baseVersionId: v1.id,
      expectedActiveVersionId: v1.id,
    });
    expect(snapshot.kind).toBe('snapshot');

    // 原本跟随生效行 → reload 跟到新快照，不退回旧版本。
    await act(async () => {
      await result.current.reload();
    });
    await waitFor(() => expect(result.current.state.versionId).toBe(snapshot.id));
    expect(result.current.state.versions).toHaveLength(1);
    expect(result.current.state.activeVersion?.kind).toBe('snapshot');
    expect(result.current.state.version?.kind).toBe('snapshot');
    expect(result.current.state.isViewingHistory).toBe(false);

    // 点开历史版本查看；生效行仍是快照，reload 不应把历史视角拉走。
    act(() => {
      result.current.selectVersion(v1.id);
    });
    await waitFor(() => expect(result.current.state.version?.id).toBe(v1.id));
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.state.versionId).toBe(v1.id);
    expect(result.current.state.isViewingHistory).toBe(true);
    expect(result.current.state.activeVersion?.kind).toBe('snapshot');
  });
});
