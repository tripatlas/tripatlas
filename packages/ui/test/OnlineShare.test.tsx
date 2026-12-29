// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TripData } from '@tripatlas/core/types';
import referenceFixture from '../../core/src/__fixtures__/reference-sample.json';
import {
  OnlineApiError,
  OnlineServicesProvider,
  SharePage,
  type OnlinePublicPlanDTO,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

function makeTrip(): TripData {
  return structuredClone(referenceFixture) as unknown as TripData;
}

function makeDto(trip: TripData, showMap = true): OnlinePublicPlanDTO {
  return {
    plan_public: {
      title: trip.title,
      subtitle: '昆明出发 · 3 天',
      meta: {
        headcount: trip.meta.travelers,
        origin: trip.meta.origin,
        destinations: trip.meta.destinations,
        start_date: trip.meta.date_from,
        end_date: trip.meta.date_to,
        days: trip.meta.days,
        nights: trip.meta.nights,
      },
    },
    itinerary: {
      contract_version: trip.contract_version,
      renderer_version: trip.renderer_version,
      title: trip.title,
      meta: trip.meta,
      overview: trip.overview,
      stays: trip.stays,
      reminders: trip.reminders,
      days: trip.days,
      places: trip.places,
      place_infos: trip.place_infos,
      ratings: trip.ratings,
      meals: trip.meals,
      segments: trip.segments,
      transit_details: trip.transit_details,
      phases: [],
    },
    budget_items: trip.budget_items,
    public_meta: {
      share_id: 'share-1',
      generated_at: '2031-01-01T00:00:00.000Z',
      includes_budget: true,
      show_members: false,
      include_notes: true,
      show_map: showMap,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
}

function makeServices(share: Partial<OnlineServices['share']>): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    share: {
      ...base.share,
      setSharePassword: vi.fn(),
      ...share,
    },
  };
}

function renderShare(services: OnlineServices): void {
  render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/s/token-1']}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

describe('共享在线页面 · 公开分享', () => {
  it('通过注入服务拉取公开分享并渲染同源行程（可关闭地图区域）', async () => {
    const trip = makeTrip();
    const getPublicPlan = vi.fn(async () => makeDto(trip, false));
    renderShare(makeServices({ getPublicPlan }));

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    expect(screen.getAllByText(trip.title).length).toBeGreaterThan(0);
    expect(getPublicPlan).toHaveBeenCalledWith('token-1');
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBeTruthy();
    expect(screen.queryByTestId('map-sketch')).toBeNull();
  });

  it('需要密码时锁定并提交访问密码后重新加载', async () => {
    const trip = makeTrip();
    const getPublicPlan = vi
      .fn<OnlineServices['share']['getPublicPlan']>()
      .mockRejectedValueOnce(new OnlineApiError(401, '需要访问密码'))
      .mockResolvedValueOnce(makeDto(trip));
    const setSharePassword = vi.fn();
    renderShare(makeServices({ getPublicPlan, setSharePassword }));

    expect(await screen.findByText('该链接需要访问密码。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('访问密码'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: '查看' }));

    await waitFor(() => expect(setSharePassword).toHaveBeenCalledWith('secret'));
    expect(await screen.findAllByText(trip.title)).not.toHaveLength(0);
    expect(screen.getByTestId('trip-render-host')).toBeTruthy();
  });

  it('链接不存在或已撤销时展示错误提示', async () => {
    renderShare(makeServices({ getPublicPlan: vi.fn(async () => null) }));
    expect(await screen.findByText('链接不存在、已撤销或已过期。')).toBeTruthy();
  });

  it('其他错误展示错误消息，手动重试可在网络恢复后打开行程', async () => {
    const getPublicPlan = vi.fn()
      .mockRejectedValueOnce(new OnlineApiError(500, '服务暂时不可用'))
      .mockRejectedValueOnce(new TypeError('网络中断'))
      .mockResolvedValueOnce(makeTitledDto('网络恢复后的行程'));
    renderShare(makeServices({ getPublicPlan }));
    expect(await screen.findByText('服务暂时不可用')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('网络中断')).toBeTruthy();
    expect(getPublicPlan).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('heading', { name: '网络恢复后的行程', level: 1 })).toBeTruthy();
    expect(getPublicPlan).toHaveBeenCalledTimes(3);
  });
});


function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTitledDto(title: string): OnlinePublicPlanDTO {
  const trip = makeTrip();
  (trip as { title: string }).title = title;
  return makeDto(trip);
}

function renderShareWithTokenLinks(services: OnlineServices) {
  return render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/s/token-1']}>
        <Link to="/s/token-1">切换到 token-1</Link>
        <Link to="/s/token-2">切换到 token-2</Link>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

describe('共享在线页面 · 公开分享状态', () => {
  it('路由 token 切换时清理旧数据并加载新 token', async () => {
    const second = deferred<OnlinePublicPlanDTO>();
    const getPublicPlan = vi
      .fn()
      .mockResolvedValueOnce(makeTitledDto('旧链接行程'))
      .mockReturnValueOnce(second.promise);
    const services = makeServices({ getPublicPlan });
    renderShareWithTokenLinks(services);

    expect((await screen.findAllByText('旧链接行程')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText('切换到 token-2'));
    await waitFor(() => expect(getPublicPlan).toHaveBeenLastCalledWith('token-2'));
    expect(screen.queryByText('旧链接行程')).toBeNull();
    expect(screen.getByText('加载中…')).toBeTruthy();

    await act(async () => {
      second.resolve(makeTitledDto('新链接行程'));
    });
    expect((await screen.findAllByText('新链接行程')).length).toBeGreaterThan(0);
  });

  it('旧 token 的慢响应晚到时不会覆盖新链接内容', async () => {
    const first = deferred<OnlinePublicPlanDTO>();
    const second = deferred<OnlinePublicPlanDTO>();
    const getPublicPlan = vi.fn((token: string) =>
      token === 'token-1' ? first.promise : second.promise,
    );
    const services = makeServices({ getPublicPlan });
    renderShareWithTokenLinks(services);

    await waitFor(() => expect(getPublicPlan).toHaveBeenCalledWith('token-1'));
    fireEvent.click(screen.getByText('切换到 token-2'));
    await waitFor(() => expect(getPublicPlan).toHaveBeenCalledWith('token-2'));

    await act(async () => {
      second.resolve(makeTitledDto('新链接行程'));
    });
    expect((await screen.findAllByText('新链接行程')).length).toBeGreaterThan(0);

    await act(async () => {
      first.resolve(makeTitledDto('旧链接晚到'));
    });
    expect(screen.queryByText('旧链接晚到')).toBeNull();
    expect(screen.getAllByText('新链接行程').length).toBeGreaterThan(0);
  });

  it('旧 token 的迟到错误不会把新链接切为口令页', async () => {
    const first = deferred<OnlinePublicPlanDTO>();
    const second = deferred<OnlinePublicPlanDTO>();
    const getPublicPlan = vi.fn((token: string) =>
      token === 'token-1' ? first.promise : second.promise,
    );
    const services = makeServices({ getPublicPlan });
    renderShareWithTokenLinks(services);

    await waitFor(() => expect(getPublicPlan).toHaveBeenCalledWith('token-1'));
    fireEvent.click(screen.getByText('切换到 token-2'));
    await waitFor(() => expect(getPublicPlan).toHaveBeenCalledWith('token-2'));
    await act(async () => {
      second.resolve(makeTitledDto('新链接行程'));
    });
    expect((await screen.findAllByText('新链接行程')).length).toBeGreaterThan(0);

    await act(async () => {
      first.reject(new OnlineApiError(423, '该链接需要访问密码', 'PASSWORD_REQUIRED', {}));
    });
    expect(screen.queryByText('该链接需要访问密码。')).toBeNull();
    expect(screen.getAllByText('新链接行程').length).toBeGreaterThan(0);
  });

  it('密码错误就近显示并通过表单提交恢复访问', async () => {
    const getPublicPlan = vi
      .fn()
      .mockRejectedValueOnce(new OnlineApiError(423, '该链接需要访问密码', 'PASSWORD_REQUIRED', {}))
      .mockRejectedValueOnce(
        new OnlineApiError(423, '访问密码不正确', 'PASSWORD_REQUIRED', { wrong_password: true }),
      )
      .mockResolvedValueOnce(makeTitledDto('恢复后的行程'));
    const setSharePassword = vi.fn();
    const services = makeServices({ getPublicPlan, setSharePassword });
    renderShare(services);

    expect(await screen.findByText('该链接需要访问密码。')).toBeTruthy();
    const input = screen.getByLabelText('访问密码');
    const form = screen.getByTestId('share-password-form');
    expect(screen.getByRole('button', { name: '查看' }).getAttribute('type')).toBe('submit');

    fireEvent.change(input, { target: { value: 'wrong' } });
    fireEvent.submit(form);
    expect(await screen.findByText('访问密码不正确')).toBeTruthy();
    expect(screen.queryByText('该链接需要访问密码。')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(input, { target: { value: 'secret' } });
    fireEvent.submit(screen.getByTestId('share-password-form'));
    await waitFor(() => expect(setSharePassword).toHaveBeenLastCalledWith('secret'));
    expect((await screen.findAllByText('恢复后的行程')).length).toBeGreaterThan(0);
    expect(getPublicPlan).toHaveBeenCalledTimes(3);
  });

  it('冷却到期仅开放手动验证，服务端可延长等待，检查时不重发密码', async () => {
    const required = new OnlineApiError(423, '需要密码', 'PASSWORD_REQUIRED');
    const locked = (minutes: number) => new OnlineApiError(423, '暂时锁定', 'PASSWORD_LOCKED', {
      retry_after_minutes: minutes,
    });
    const getPublicPlan = vi.fn()
      .mockRejectedValueOnce(required)
      .mockRejectedValueOnce(locked(1))
      .mockRejectedValueOnce(locked(2))
      .mockRejectedValueOnce(required);
    const setSharePassword = vi.fn();
    renderShare(makeServices({ getPublicPlan, setSharePassword }));
    fireEvent.change(await screen.findByLabelText('访问密码'), { target: { value: 'wrong' } });
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.submit(screen.getByTestId('share-password-form')); });
      for (const minutes of [1, 2]) {
        expect(screen.queryByLabelText('访问密码')).toBeNull();
        act(() => { vi.advanceTimersByTime(minutes * 60_000 - 1); });
        expect(screen.queryByRole('button', { name: '重新验证' })).toBeNull();
        act(() => { vi.advanceTimersByTime(1); });
        expect(getPublicPlan).toHaveBeenCalledTimes(minutes + 1);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新验证' })); });
        expect(setSharePassword).toHaveBeenLastCalledWith(undefined);
      }
      expect((screen.getByLabelText('访问密码') as HTMLInputElement).value).toBe('');
      expect(getPublicPlan).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('未返回冷却时长时可主动检查，服务端解除限制后才显示密码表单', async () => {
    const getPublicPlan = vi.fn()
      .mockRejectedValueOnce(new OnlineApiError(423, '请稍后再试', 'PASSWORD_LOCKED'))
      .mockRejectedValueOnce(new OnlineApiError(423, '需要密码', 'PASSWORD_REQUIRED'));
    renderShare(makeServices({ getPublicPlan }));
    fireEvent.click(await screen.findByRole('button', { name: '重新验证' }));
    expect(await screen.findByLabelText('访问密码')).toBeTruthy();
    expect(getPublicPlan).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      new OnlineApiError(423, '密码错误次数过多，链接已锁定 30 分钟', 'PASSWORD_LOCKED', {
        retry_after_minutes: 30,
      }),
      '密码错误次数过多，请 30 分钟后再试。',
    ],
    [
      new OnlineApiError(423, '密码错误次数过多，请稍后再试', 'PASSWORD_LOCKED'),
      '密码错误次数过多，请稍后再试',
    ],
  ])('锁定状态 %#：显示暂不可重试提示并隐藏密码表单', async (error, expected) => {
    const getPublicPlan = vi.fn().mockRejectedValue(error);
    const services = makeServices({ getPublicPlan });
    renderShare(services);

    expect(await screen.findByText(expected)).toBeTruthy();
    expect(screen.queryByTestId('share-password')).toBeNull();
    expect(screen.queryByTestId('share-password-form')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看' })).toBeNull();
  });
});
