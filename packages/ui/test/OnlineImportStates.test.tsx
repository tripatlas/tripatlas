// @vitest-environment jsdom
/**
 * 导入页生效版本三态：
 * - 加载中不得按「无行程」直接确认导入；
 * - 失败展示可重试错误而不是空行程态；
 * - 重试成功后才按已有/无生效版本渲染提交入口。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trip } from '@tripatlas/core';
import {
  ImportPage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  type AuthPort,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

const TRIP: Trip = {
  v: 1,
  title: '大理三日',
  places: {
    home: { name: '昆明', type: 'city', city: '昆明' },
    dali: { name: '大理古城', type: 'spot', city: '大理' },
    stay: { name: '大理古城片区', type: 'area', city: '大理' },
  },
  days: [
    {
      title: '抵达大理',
      steps: [
        {
          id: 'd1-1',
          place: 'dali',
          slot: 'morning',
          do: '游览大理古城',
          move: { mode: 'rail', how: '高铁 昆明→大理', cost: { low: 80, high: 120, basis: 'per_person' } },
        },
        { id: 'd1-2', place: 'stay', slot: 'evening', do: '入住休息' },
      ],
      night: { area: 'stay', cost: { low: 200, high: 400, basis: 'per_group' } },
    },
    {
      title: '古城慢游',
      steps: [
        { id: 'd2-1', place: 'dali', slot: 'morning', do: '古城漫步' },
        { id: 'd2-2', place: 'stay', slot: 'evening', do: '返回住处' },
      ],
      night: { area: 'stay', cost: { low: 200, high: 400, basis: 'per_group' } },
    },
    {
      title: '返回昆明',
      steps: [
        { id: 'd3-1', place: 'dali', slot: 'morning', do: '自由活动' },
        {
          id: 'd3-2',
          place: 'home',
          slot: 'evening',
          do: '返回昆明',
          move: { mode: 'rail', how: '高铁 大理→昆明', cost: { low: 80, high: 120, basis: 'per_person' } },
        },
      ],
    },
  ],
};

const auth: AuthPort = {
  restoreSession: async () => ({
    token: 't',
    user: {
      id: 'u1', email: 'u@example.test', display_name: '用户', platform_role: 'user',
      status: 'active', created_at: '2031-01-01T00:00:00.000Z',
    },
  }),
  signIn: async () => { throw new Error('unused'); },
  signUp: async () => { throw new Error('unused'); },
  signOut: async () => undefined,
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function draftFixture(id = 'draft-1', baseVersionId = 'v-active', baseVersionNo = 1) {
  return {
    id, plan_id: 'plan-1', base_version_id: baseVersionId, base_version_no: baseVersionNo, status: 'pending' as const,
    source_channel: 'manual' as const, created_at: '2031-01-01T00:00:00.000Z',
    expires_at: '2031-01-02T00:00:00.000Z', expired: false, adopted_version_id: null, issues_count: 0, conflict: null,
  };
}

function makeServices(getItineraryBundle: ReturnType<typeof vi.fn>): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    plans: {
      ...base.plans,
      getPlan: vi.fn(async () => ({
        id: 'plan-1', title: '样例计划', origin: '昆明', destinations: ['大理'], travelers: 2,
        date_from: '2031-05-01', date_to: '2031-05-03', preferences: [], accommodation_standard: '',
        member_roles: [], notes: '',
      })),
    },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle: getItineraryBundle as OnlineServices['itinerary']['getItineraryBundle'],
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => [{
        id: 'm1', plan_id: 'plan-1', user_id: 'u1', display_name: '用户', role: 'owner' as const,
        contact: 'none' as const, joined_at: '2031-01-01T00:00:00.000Z', status: 'active' as const,
      }]),
    },
    drafts: {
      ...base.drafts,
      createDraft: vi.fn(async () => draftFixture()),
      adoptDraft: vi.fn(async () => ({}) as never),
    },
  };
}

function DraftDestination(): JSX.Element {
  const { draftId } = useParams();
  return <div>草稿工作台落点 <output aria-label="草稿编号">{draftId}</output></div>;
}

function renderImport(services: OnlineServices, withPlanSwitch = false): void {
  render(
    <OnlineAuthProvider auth={auth}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans/plan-1/import']}>
            {withPlanSwitch ? <>
              <Link to="/plans/plan-2/import">切到计划二</Link>
              <Link to="/plans/plan-1/import">返回计划一</Link>
            </> : null}
            <Routes>
              <Route path="/plans/:planId/import" element={<ImportPage />} />
              <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
              <Route path="/plans/:planId/drafts/:draftId" element={<DraftDestination />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

async function pasteTrip(): Promise<void> {
  const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
  fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
  await screen.findByTestId('import-result');
}

describe('采用回包丢失', () => {
  async function start(active: string | null, adopted: string | null, readFails = false) {
    const bundle = vi.fn().mockResolvedValueOnce({ active: null })
      .mockResolvedValue({ active: active ? { id: active } : null });
    if (readFails) bundle.mockRejectedValueOnce(new Error('网络中断'));
    const services = makeServices(bundle);
    vi.mocked(services.drafts.adoptDraft).mockRejectedValue(new Error('未收到回包'));
    services.drafts.getDraft = vi.fn(async () => ({
      id: 'draft-1', plan_id: 'plan-1', status: adopted ? 'adopted' : 'pending', adopted_version_id: adopted,
    }) as never);
    renderImport(services);
    await pasteTrip();
    await waitFor(() => expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('import-adopt'));
    return services;
  }

  it('当前生效版本来自本次草稿时完成导入，不重放写入', async () => {
    const services = await start('v1', 'v1');
    expect(await screen.findByText('行程页落点')).toBeTruthy();
    expect(services.drafts.getDraft).toHaveBeenCalledWith('draft-1');
    expect(services.drafts.adoptDraft).toHaveBeenCalledTimes(1);
  });

  it('核对失败时只允许读重试，不将未知结果称为尚未生效', async () => {
    const services = await start('v1', 'v1', true);
    const retry = await screen.findByRole('button', { name: '重新核对' });
    expect(screen.queryByTestId('import-adopt')).toBeNull();
    expect(screen.queryByText(/尚未生效/)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText('行程页落点')).toBeTruthy();
    expect(services.drafts.createDraft).toHaveBeenCalledTimes(1);
    expect(services.drafts.adoptDraft).toHaveBeenCalledTimes(1);
  });

  it('其他版本已生效时只查看原草稿，不误报成功或覆盖行程', async () => {
    const services = await start('v2', 'v1');
    await screen.findByText(/请查看草稿核对/);
    expect(screen.queryByTestId('import-adopt-retry')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看草稿' }));
    expect(await screen.findByText('草稿工作台落点')).toBeTruthy();
    expect(services.drafts.createDraft).toHaveBeenCalledTimes(1);
    expect(services.drafts.adoptDraft).toHaveBeenCalledTimes(1);
  });
});

describe('导入页生效版本加载状态', () => {
  it('加载中禁用确认导入并提示正在检查；返回无生效版本后才允许确认导入', async () => {
    const pending = deferred<never>();
    const bundle = vi.fn(() => pending.promise);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    await waitFor(() => expect(bundle).toHaveBeenCalledWith('plan-1'));
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('import-active-hint').textContent).toContain('正在检查当前计划是否已有行程');
    expect(screen.queryByText(/当前计划尚无行程/)).toBeNull();

    await act(async () => {
      pending.resolve({ versions: [], active: null, activeDetail: null } as never);
      await pending.promise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划尚无行程：可直接确认导入。'),
    );
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(false);
  });

  it('加载中禁用操作；慢返回已有生效版本后隐藏确认导入，仅允许生成草稿', async () => {
    const pending = deferred<never>();
    const bundle = vi.fn(() => pending.promise);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      pending.resolve({
        versions: [],
        active: { id: 'v-active' },
        activeDetail: null,
      } as never);
      await pending.promise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划已有行程：导入会先生成草稿'),
    );
    expect(screen.queryByTestId('import-adopt')).toBeNull();
    const draftButton = screen.getByTestId('import-save-draft') as HTMLButtonElement;
    expect(draftButton.disabled).toBe(false);
    expect(draftButton.textContent).toBe('生成草稿并去确认');
  });

  it('加载失败展示错误与重试，不回退为无行程且不提交；重试成功后恢复草稿导入', async () => {
    const bundle = vi
      .fn()
      .mockRejectedValueOnce(new Error('服务暂不可用'))
      .mockResolvedValueOnce({
        versions: [],
        active: { id: 'v-active' },
        activeDetail: null,
      } as never);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    const activeError = await screen.findByTestId('import-active-error');
    expect(activeError.textContent).toContain('服务暂不可用');
    expect(screen.getByTestId('import-active-hint').textContent).toContain('暂时无法确认当前计划是否已有行程');
    expect(screen.queryByText(/当前计划尚无行程/)).toBeNull();
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('import-adopt'));
    fireEvent.click(screen.getByTestId('import-save-draft'));
    expect(services.drafts.createDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('import-active-retry'));
    await waitFor(() => expect(bundle).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('import-active-error')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划已有行程'),
    );
    expect(screen.queryByTestId('import-adopt')).toBeNull();
    const draftButton = screen.getByTestId('import-save-draft') as HTMLButtonElement;
    expect(draftButton.disabled).toBe(false);

    fireEvent.click(draftButton);
    await waitFor(() => expect(services.drafts.createDraft).toHaveBeenCalledTimes(1));
    expect(services.drafts.createDraft).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ base_version_id: 'v-active' }),
    );
    expect(await screen.findByText('草稿工作台落点')).toBeTruthy();
  });
});

describe('已有生效版本的导入重试', () => {
  type ReadBundle = OnlineServices['itinerary']['getItineraryBundle'];
  type CreateDraft = OnlineServices['drafts']['createDraft'];

  function activeBundle(id: string, versionNo: number): Awaited<ReturnType<ReadBundle>> {
    const active = {
      id, version_no: versionNo, source: 'manual' as const, created_at: '2031-01-01T00:00:00.000Z', is_active: true,
    };
    return { versions: [active], active, activeDetail: null };
  }

  async function saveDraft(): Promise<void> {
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: '生成草稿并去确认' });
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(screen.queryByRole('button', { name: '确认导入' })).toBeNull();
    fireEvent.click(button);
  }

  it('创建已提交但首次回包丢失：相同基线与正文复用编号，打开原草稿且不直接采纳', async () => {
    const services = makeServices(vi.fn<ReadBundle>().mockResolvedValue(activeBundle('v-active', 1)));
    const created = deferred<Awaited<ReturnType<CreateDraft>>>();
    const createDraft = vi.fn<CreateDraft>().mockReturnValueOnce(created.promise).mockResolvedValueOnce(draftFixture());
    services.drafts.createDraft = createDraft;
    renderImport(services);
    await pasteTrip();
    await saveDraft();

    const saving = screen.getByRole<HTMLButtonElement>('button', { name: '正在保存…' });
    expect(saving.disabled).toBe(true);
    fireEvent.click(saving);
    expect(createDraft).toHaveBeenCalledTimes(1);
    await act(async () => created.reject(new Error('未收到已有版本的草稿回包')));
    await screen.findByText('未收到已有版本的草稿回包');
    expect(screen.queryByText('草稿工作台落点')).toBeNull();
    await saveDraft();
    expect((await screen.findByLabelText('草稿编号')).textContent).toBe('draft-1');

    expect(createDraft).toHaveBeenCalledTimes(2);
    expect(createDraft).toHaveBeenNthCalledWith(1, 'plan-1', expect.objectContaining({
      base_version_id: 'v-active', source_channel: 'manual', client_mutation_id: expect.stringMatching(/\S/),
    }));
    expect(createDraft.mock.calls[1]).toEqual(createDraft.mock.calls[0]);
    expect(services.drafts.adoptDraft).not.toHaveBeenCalled();
    expect(services.drafts.applyDraft).not.toHaveBeenCalled();
  });

  it('重读同一计划的新生效版本后，原样 JSON 使用新基线和新创建编号', async () => {
    let planOneBundle = activeBundle('v-active', 1);
    const bundle = vi.fn<ReadBundle>(async (planId) => planId === 'plan-1' ? planOneBundle : activeBundle('v-other', 1));
    const services = makeServices(bundle);
    const createDraft = vi.fn<CreateDraft>()
      .mockRejectedValueOnce(new Error('未收到旧基线回包'))
      .mockResolvedValueOnce(draftFixture('draft-new-base', 'v-next', 2));
    services.drafts.createDraft = createDraft;
    renderImport(services, true);
    await pasteTrip();
    await saveDraft();
    await screen.findByText('未收到旧基线回包');

    planOneBundle = activeBundle('v-next', 2);
    fireEvent.click(screen.getByRole('link', { name: '切到计划二' }));
    await waitFor(() => expect(bundle).toHaveBeenLastCalledWith('plan-2'));
    fireEvent.click(screen.getByRole('link', { name: '返回计划一' }));
    await waitFor(() => expect(bundle).toHaveBeenLastCalledWith('plan-1'));
    await pasteTrip();
    await saveDraft();
    expect((await screen.findByLabelText('草稿编号')).textContent).toBe('draft-new-base');

    expect(createDraft).toHaveBeenCalledTimes(2);
    const [first, second] = createDraft.mock.calls;
    expect(first?.[0]).toBe('plan-1');
    expect(second?.[0]).toBe('plan-1');
    expect(first?.[1]).toMatchObject({ base_version_id: 'v-active', client_mutation_id: expect.stringMatching(/\S/) });
    expect(second?.[1]).toMatchObject({ base_version_id: 'v-next', client_mutation_id: expect.stringMatching(/\S/) });
    expect(second?.[1].client_mutation_id).not.toBe(first?.[1].client_mutation_id);
    expect(second?.[1].trip).toEqual(first?.[1].trip);
    expect(services.drafts.adoptDraft).not.toHaveBeenCalled();
    expect(services.drafts.applyDraft).not.toHaveBeenCalled();
  });
});
