// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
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
import { getHostPort, setHostPort } from '../src/online/host.js';
import { createStubServices } from './support/serviceStubs.js';

const originalHost = getHostPort();
afterEach(() => {
  cleanup();
  setHostPort(originalHost);
});

/** 合法行程：昆明 → 大理 3 天 2 晚（与计划日期一致）。 */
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

function makeServices(): OnlineServices {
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
      getItineraryBundle: vi.fn(async () => ({ versions: [], active: null, activeDetail: null })),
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
      createDraft: vi.fn(async () => draft('draft-1')),
      getDraft: vi.fn(async (id: string) => draft(id) as never),
      adoptDraft: vi.fn(async () => ({}) as never),
    },
  };
}

function draft(id: string) {
  return {
    id,
    plan_id: 'plan-1',
    base_version_id: null,
    base_version_no: 0,
    status: 'pending' as const,
    source_channel: 'manual' as const,
    created_at: '2031-01-01T00:00:00.000Z',
    expires_at: '2031-01-02T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    conflict: null,
  };
}

function renderImport(services: OnlineServices, withPlanSwitch = false): void {
  render(
    <OnlineAuthProvider auth={auth}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans/plan-1/import']}>
            {withPlanSwitch ? <Link to="/plans/plan-2/import">切到计划二</Link> : null}
            <Routes>
              <Route path="/plans/:planId/import" element={<ImportPage />} />
              <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
              <Route path="/plans/plan-1/drafts/draft-1" element={<div>现有草稿落点</div>} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

async function confirmImport(): Promise<void> {
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '确认导入' });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

describe('共享在线页面 · 行程 JSON 导入', () => {
  it('长 JSON 校验失败不打断输入，主动查看才定位错误，修正后恢复导入和保存', async () => {
    const services = makeServices();
    // 成员权限与行程版本独立加载，明确覆盖权限晚于预览到达的顺序。
    const permissions = deferred<void>();
    const listMembers = services.members.listMembers;
    services.members.listMembers = async (planId) => {
      await permissions.promise;
      return listMembers(planId);
    };
    renderImport(services);
    await screen.findByText(/当前计划尚无行程/);
    const textarea = screen.getByRole('textbox', { name: '行程 JSON' });
    const valid = JSON.stringify({ trip: TRIP }, null, 2);
    act(() => textarea.focus());
    fireEvent.change(textarea, { target: { value: valid.replace(/\n}$/, ',\n}') } });
    const alert = within(screen.getByTestId('import-result')).getByRole('alert');
    const scroll = vi.fn();
    alert.scrollIntoView = scroll;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(textarea.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
    fireEvent.click(screen.getByRole('button', { name: '查看错误' }));
    expect(document.activeElement).toBe(alert);
    expect(scroll).toHaveBeenCalledOnce();
    expect(services.drafts.createDraft).not.toHaveBeenCalled();
    expect(services.drafts.adoptDraft).not.toHaveBeenCalled();

    act(() => textarea.focus());
    fireEvent.change(textarea, { target: { value: valid } });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByRole('button', { name: '查看错误' })).toBeNull();
    expect(screen.getByTestId('import-preview-title').textContent).toBe('大理三日');
    const save = screen.getByRole<HTMLButtonElement>('button', { name: '先存草稿' });
    expect(save.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认导入' }).disabled).toBe(true);
    permissions.resolve();
    await waitFor(() => expect(save.disabled).toBe(false));
    await confirmImport();
    expect(await screen.findByText('行程页落点')).toBeTruthy();
  });

  it('只通过注入服务读取计划、以行程作者态创建并采纳草稿后跳转行程页', async () => {
    const services = makeServices();
    renderImport(services);

    const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
    const result = await screen.findByTestId('import-result');
    expect(result.textContent).toContain('大理三日');
    expect(result.textContent).toContain('行程校验通过：3 天 · 3 个地点');
    await waitFor(() => expect(screen.getByText(/当前计划尚无行程/)).toBeTruthy());

    await confirmImport();

    await waitFor(() => expect(services.plans.getPlan).toHaveBeenCalledWith('plan-1'));
    await waitFor(() => expect(services.drafts.adoptDraft).toHaveBeenCalledWith('draft-1'));
    expect(services.drafts.createDraft).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({
        trip: expect.objectContaining({ v: 1, title: '大理三日' }),
        source_channel: 'manual',
        base_version_id: null,
      }),
    );
    expect(await screen.findByText('行程页落点')).toBeTruthy();
  });

  it('无生效版本时采纳失败显示待采用提示，继续采用只重试 adoptDraft', async () => {
    const services = makeServices();
    const adoptDraft = vi
      .fn<OnlineServices['drafts']['adoptDraft']>()
      .mockRejectedValueOnce(new Error('采纳暂不可用'))
      .mockResolvedValueOnce({} as never);
    services.drafts.adoptDraft = adoptDraft;

    renderImport(services);
    const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
    await confirmImport();

    const pendingAdoption = await screen.findByTestId('import-pending-adoption');
    expect(pendingAdoption.textContent).toContain('草稿已保存，但尚未生效');
    expect(services.drafts.createDraft).toHaveBeenCalledTimes(1);
    expect(adoptDraft).toHaveBeenCalledTimes(1);
    expect(adoptDraft).toHaveBeenCalledWith('draft-1');

    fireEvent.click(within(pendingAdoption).getByRole('button', { name: '继续采用' }));
    expect(await screen.findByText('行程页落点')).toBeTruthy();
    expect(services.drafts.createDraft).toHaveBeenCalledTimes(1);
    expect(adoptDraft).toHaveBeenCalledTimes(2);
    expect(adoptDraft).toHaveBeenLastCalledWith('draft-1');
  });

  it('创建回包丢失后原样重试复用创建编号', async () => {
    const services = makeServices();
    const createDraft = vi.fn<OnlineServices['drafts']['createDraft']>()
      .mockRejectedValueOnce(new Error('未收到创建回包'))
      .mockResolvedValueOnce(draft('draft-1'));
    services.drafts.createDraft = createDraft;
    renderImport(services);
    const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
    await confirmImport();
    await screen.findByText('未收到创建回包');
    expect(services.drafts.adoptDraft).not.toHaveBeenCalled();
    await confirmImport();
    await screen.findByText('行程页落点');
    const id = createDraft.mock.calls[0]![1].client_mutation_id;
    expect(id).toBeTruthy();
    expect(createDraft.mock.calls[1]![1].client_mutation_id).toBe(id);
    expect(services.drafts.adoptDraft).toHaveBeenCalledTimes(1);
  });

  it('采用失败后查看草稿直接打开现有草稿，不再创建或采用', async () => {
    const services = makeServices();
    services.drafts.adoptDraft = vi.fn<OnlineServices['drafts']['adoptDraft']>()
      .mockRejectedValueOnce(new Error('采纳暂不可用'));

    renderImport(services);
    const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
    await confirmImport();
    await screen.findByTestId('import-pending-adoption');

    const viewDraft = screen.getByRole('button', { name: '查看草稿' });
    expect(viewDraft).toBe(screen.getByTestId('import-save-draft'));
    fireEvent.click(viewDraft);

    expect(await screen.findByText('现有草稿落点')).toBeTruthy();
    expect(services.drafts.createDraft).toHaveBeenCalledTimes(1);
    expect(services.drafts.adoptDraft).toHaveBeenCalledTimes(1);
    expect(services.drafts.adoptDraft).toHaveBeenCalledWith('draft-1');
  });

  it('完整行程正文变化会生成新的 client_mutation_id 与 createDraft 请求', async () => {
    const services = makeServices();
    const createDraft = vi
      .fn<OnlineServices['drafts']['createDraft']>()
      .mockResolvedValueOnce(draft('draft-1'))
      .mockResolvedValueOnce(draft('draft-2'));
    const adoptDraft = vi
      .fn<OnlineServices['drafts']['adoptDraft']>()
      .mockRejectedValueOnce(new Error('采纳暂不可用'))
      .mockResolvedValueOnce({} as never);
    services.drafts.createDraft = createDraft;
    services.drafts.adoptDraft = adoptDraft;

    renderImport(services);
    const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
    const original = JSON.stringify({ trip: TRIP });
    fireEvent.change(textarea, { target: { value: original } });
    await confirmImport();
    await screen.findByTestId('import-pending-adoption');

    // 只替换第三天最后一步的活动，标题、JSON 前缀和总长度不变。
    const changed = original.replace('"do":"返回昆明"', '"do":"抵达昆明"');
    fireEvent.change(textarea, { target: { value: changed } });
    expect(screen.queryByTestId('import-pending-adoption')).toBeNull();
    await confirmImport();

    expect(await screen.findByText('行程页落点')).toBeTruthy();
    expect(createDraft).toHaveBeenCalledTimes(2);
    expect(adoptDraft).toHaveBeenNthCalledWith(2, 'draft-2');
    const firstPayload = createDraft.mock.calls[0]![1];
    const secondPayload = createDraft.mock.calls[1]![1];
    expect(firstPayload.client_mutation_id).toEqual(expect.stringMatching(/\S/));
    expect(secondPayload.client_mutation_id).toEqual(expect.stringMatching(/\S/));
    expect(secondPayload.client_mutation_id).not.toBe(firstPayload.client_mutation_id);
    expect(secondPayload.trip.days[2]!.steps[1]!.do).toBe('抵达昆明');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockFilePicker() {
  const pickFiles = vi.fn<NonNullable<ReturnType<typeof getHostPort>['pickFiles']>>();
  setHostPort({ ...originalHost, pickFiles });
  return pickFiles;
}

function pickedFile(name: string, text: () => Promise<string>): File {
  return Object.assign(new File([], name, { type: 'application/json' }), { text });
}

function tripJson(title: string): string {
  return JSON.stringify({ trip: { ...TRIP, title } });
}

function pickJsonFile(): void {
  fireEvent.click(screen.getByRole('button', { name: '选择 JSON 文件' }));
}

describe('共享在线页面 · 仅应用当前文件读取结果', () => {
  it('先选择的文件后读完时保留后选文件的正文、文件名和预览', async () => {
    const slow = deferred<string>();
    const readSlow = vi.fn(() => slow.promise);
    mockFilePicker()
      .mockResolvedValueOnce([pickedFile('slow.json', readSlow)])
      .mockResolvedValueOnce([pickedFile('fast.json', async () => tripJson('后选行程'))]);
    renderImport(makeServices());

    pickJsonFile();
    await waitFor(() => expect(readSlow).toHaveBeenCalledOnce());
    pickJsonFile();
    await screen.findByText('已选择：fast.json');

    await act(async () => slow.resolve(tripJson('先选行程')));

    expect(screen.getByTestId<HTMLTextAreaElement>('import-input').value).toBe(tripJson('后选行程'));
    expect(screen.getByTestId('import-file-name').textContent).toBe('已选择：fast.json');
    expect(screen.getByTestId('import-preview-title').textContent).toBe('后选行程');
  });

  it('手动粘贴后忽略迟到的宿主选文件结果', async () => {
    const selection = deferred<File[]>();
    mockFilePicker().mockReturnValueOnce(selection.promise);
    renderImport(makeServices());

    pickJsonFile();
    const textarea = screen.getByTestId<HTMLTextAreaElement>('import-input');
    fireEvent.change(textarea, { target: { value: tripJson('手动粘贴行程') } });

    await act(async () => selection.resolve([pickedFile('late.json', async () => tripJson('迟到行程'))]));

    expect(textarea.value).toBe(tripJson('手动粘贴行程'));
    expect(screen.queryByTestId('import-file-name')).toBeNull();
    expect(screen.getByTestId('import-preview-title').textContent).toBe('手动粘贴行程');
  });

  it('清空内容后不会被未完成的文件读取重新填入', async () => {
    const slow = deferred<string>();
    const readSlow = vi.fn(() => slow.promise);
    mockFilePicker()
      .mockResolvedValueOnce([pickedFile('previous.json', async () => tripJson('已有行程'))])
      .mockResolvedValueOnce([pickedFile('slow.json', readSlow)]);
    renderImport(makeServices());

    pickJsonFile();
    await screen.findByText('已选择：previous.json');
    pickJsonFile();
    await waitFor(() => expect(readSlow).toHaveBeenCalledOnce());
    expect(screen.getByTestId<HTMLButtonElement>('import-adopt').disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>('import-save-draft').disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '清空内容' }));

    await act(async () => slow.resolve(tripJson('迟到行程')));

    expect(screen.getByTestId<HTMLTextAreaElement>('import-input').value).toBe('');
    expect(screen.queryByTestId('import-file-name')).toBeNull();
    expect(screen.queryByTestId('import-result')).toBeNull();
  });

  it('路由切换到其他计划后不应用原计划中开始的文件读取', async () => {
    const slow = deferred<string>();
    const readSlow = vi.fn(() => slow.promise);
    mockFilePicker().mockResolvedValueOnce([pickedFile('plan-1.json', readSlow)]);
    const services = makeServices();
    renderImport(services, true);

    pickJsonFile();
    await waitFor(() => expect(readSlow).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('link', { name: '切到计划二' }));
    await waitFor(() => expect(services.itinerary.getItineraryBundle).toHaveBeenCalledWith('plan-2'));

    await act(async () => slow.resolve(tripJson('计划一行程')));

    expect(screen.getByTestId<HTMLTextAreaElement>('import-input').value).toBe('');
    expect(screen.queryByTestId('import-file-name')).toBeNull();
    expect(screen.queryByTestId('import-result')).toBeNull();
  });

  it('旧文件读取的迟到错误不会覆盖当前文件的读取错误', async () => {
    const slow = deferred<string>();
    const readSlow = vi.fn(() => slow.promise);
    mockFilePicker()
      .mockResolvedValueOnce([pickedFile('slow.json', readSlow)])
      .mockResolvedValueOnce([pickedFile('current.json', async () => { throw new Error('当前文件读取失败'); })]);
    renderImport(makeServices());

    pickJsonFile();
    await waitFor(() => expect(readSlow).toHaveBeenCalledOnce());
    pickJsonFile();
    await screen.findByText('当前文件读取失败');

    await act(async () => slow.reject(new Error('旧文件读取失败')));

    expect(screen.getByText('当前文件读取失败')).toBeTruthy();
    expect(screen.queryByText('旧文件读取失败')).toBeNull();
  });
});
