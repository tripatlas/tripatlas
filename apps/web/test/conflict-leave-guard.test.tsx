/**
 * 冲突离开弹窗「保留我的修改」：
 * - 只有以最新生效版本为基线重新保存成功且无冲突/无脏数据时才放行导航；
 * - 保存失败、二次冲突或保存期间又有改动时关闭弹窗、保留错误并阻止离开。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useRoutes } from 'react-router-dom';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  TEXT_INPUT_TESTID,
  createLocalAuthPort,
  createOnlineRoutes,
  getHostPort,
  setHostPort,
  type Member,
  type OnlineServices,
  type ItineraryVersionDetail,
} from '@tripatlas/ui/online';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';
import {
  buildEditTripV1,
  makePlan,
  makeVersion,
  mockSaveResult,
  textHostOfEid,
} from './support/editHarness';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const PLAN_ROUTES = createOnlineRoutes();
const AUTH = createLocalAuthPort();
const defaultHost = getHostPort();

const OWNER_MEMBER: Member = {
  id: 'mem_owner',
  plan_id: 'plan_edit',
  user_id: 'local-owner',
  display_name: '我',
  role: 'owner',
  contact: 'none',
  joined_at: '2031-05-01T00:00:00.000Z',
  status: 'active',
  seq: 1,
};

function conflictError(): Error {
  return Object.assign(new Error('行程已被其他修改更新，请刷新后重试'), { code: 'CONFLICT' });
}

function bundleOf(version: ItineraryVersionDetail): {
  versions: ItineraryVersionDetail[];
  active: ItineraryVersionDetail;
  activeDetail: ItineraryVersionDetail;
} {
  return { versions: [version], active: version, activeDetail: version };
}

function makeServices(
  getItineraryBundle: ReturnType<typeof vi.fn>,
  saveItineraryVersion: ReturnType<typeof vi.fn>,
): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const plan = {
    ...makePlan(),
    id: 'plan_edit',
    owner_user_id: 'local-owner',
    title: '冲突离开测试计划',
  };
  return {
    ...base,
    plans: {
      ...base.plans,
      listPlans: vi.fn(async () => []),
      getPlanRecord: vi.fn(async () => plan),
      listSyncConflicts: vi.fn(async () => []),
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => [OWNER_MEMBER]),
    },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle: getItineraryBundle as OnlineServices['itinerary']['getItineraryBundle'],
      saveItineraryVersion: saveItineraryVersion as OnlineServices['itinerary']['saveItineraryVersion'],
    },
    expenses: {
      ...base.expenses,
      listExpenses: vi.fn(async () => []),
      listExpensesAll: vi.fn(async () => []),
    },
    drafts: {
      ...base.drafts,
      listDrafts: vi.fn(async () => []),
    },
  };
}

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return (
    <output data-testid="location-probe" data-pathname={location.pathname}>
      {location.pathname}
    </output>
  );
}

function RoutesWithProbe(): JSX.Element {
  return (
    <>
      {useRoutes(PLAN_ROUTES)}
      <LocationProbe />
    </>
  );
}

function renderWorkspace(services: OnlineServices): void {
  render(
    <OnlineAuthProvider auth={AUTH}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans/plan_edit/itinerary']}>
            <RoutesWithProbe />
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

function editMorning(text: string): void {
  const host = textHostOfEid(document.body, 'day:1:slot:morning');
  fireEvent.click(host);
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function currentPath(): string | undefined {
  return (screen.getByTestId('location-probe') as HTMLElement).dataset.pathname;
}

interface ConflictSetup {
  save: ReturnType<typeof vi.fn>;
  bundle: ReturnType<typeof vi.fn>;
  latest: ItineraryVersionDetail;
}

/** 进入编辑 → 修改 → 保存触发首次冲突 → 点击返回打开冲突离开弹窗。 */
async function openConflictLeaveDialog(): Promise<ConflictSetup> {
  const initial = makeVersion(buildEditTripV1(), 1);
  const latest = makeVersion(buildEditTripV1(), 5);
  const bundle = vi
    .fn()
    .mockResolvedValueOnce(bundleOf(initial))
    .mockResolvedValue(bundleOf(latest));
  const save = vi.fn().mockRejectedValueOnce(conflictError());
  renderWorkspace(makeServices(bundle, save));

  fireEvent.click(await screen.findByTestId('itinerary-edit-toggle'));
  await waitFor(() =>
    expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
  );
  editMorning('冲突前本地修改');
  const saveButton = screen.getByTestId('itinerary-edit-save') as HTMLButtonElement;
  await waitFor(() => expect(saveButton.disabled).toBe(false));
  fireEvent.click(saveButton);
  await screen.findByTestId('itinerary-edit-keep-local');
  expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('其他设备更新');

  fireEvent.click(screen.getByTestId('workspace-back'));
  await screen.findByTestId('itinerary-conflict-leave-dialog');
  return { save, bundle, latest };
}

afterEach(() => {
  cleanup();
  setHostPort(defaultHost);
  vi.clearAllMocks();
});

describe('冲突离开弹窗 · 保留我的修改', () => {
  it('以最新生效版本为基线保存成功且无脏数据后才放行导航', async () => {
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...defaultHost, backHandler: controller });
    const { save, latest } = await openConflictLeaveDialog();
    let finishSave!: () => void;
    save.mockImplementationOnce((input: Parameters<typeof mockSaveResult>[0]) => new Promise<ItineraryVersionDetail>((resolve) => {
      finishSave = () => resolve(mockSaveResult(input, 2));
    }));

    const keep = screen.getByTestId<HTMLButtonElement>('conflict-leave-keep-local');
    const cancel = screen.getByTestId<HTMLButtonElement>('conflict-leave-continue');
    const remote = screen.getByTestId<HTMLButtonElement>('conflict-leave-use-remote');
    const dialog = screen.getByTestId('itinerary-conflict-leave-dialog');
    act(() => {
      fireEvent.click(keep);
      fireEvent.click(keep);
      fireEvent.click(cancel);
      fireEvent.click(remote);
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect([keep.disabled, cancel.disabled, remote.disabled]).toEqual([true, true, true]);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await act(() => controller.dispatchBack());
    expect(go).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-conflict-leave-dialog')).toBe(dialog);
    expect(currentPath()).toBe('/plans/plan_edit/itinerary');
    expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('冲突前本地修改');

    await act(async () => finishSave());
    await waitFor(() => expect(currentPath()).toBe('/plans'));

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toMatchObject({
      planId: 'plan_edit',
      mode: 'snapshot',
      baseVersionId: latest.id,
      expectedActiveVersionId: latest.id,
    });
    await waitFor(() =>
      expect(screen.queryByTestId('itinerary-conflict-leave-dialog')).toBeNull(),
    );
  });

  it('保存失败：关闭弹窗、保留错误与本地修改并阻止离开', async () => {
    const { save } = await openConflictLeaveDialog();
    save.mockRejectedValueOnce(new Error('网络断了'));

    fireEvent.click(screen.getByTestId('conflict-leave-keep-local'));
    await waitFor(() =>
      expect(screen.queryByTestId('itinerary-conflict-leave-dialog')).toBeNull(),
    );
    await flushAsync();

    expect(save).toHaveBeenCalledTimes(2);
    expect(currentPath()).toBe('/plans/plan_edit/itinerary');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('保存失败');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('网络断了');
    expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('冲突前本地修改');
    expect(screen.getByText('保留修改失败，已留在当前页，请重试。')).toBeTruthy();
  });

  it('二次冲突：关闭弹窗、保留冲突错误与本地修改并阻止离开', async () => {
    const { save } = await openConflictLeaveDialog();
    save.mockRejectedValueOnce(conflictError());

    fireEvent.click(screen.getByTestId('conflict-leave-keep-local'));
    await waitFor(() =>
      expect(screen.queryByTestId('itinerary-conflict-leave-dialog')).toBeNull(),
    );
    await flushAsync();

    expect(save).toHaveBeenCalledTimes(2);
    expect(currentPath()).toBe('/plans/plan_edit/itinerary');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('其他设备更新');
    expect(screen.getByTestId('itinerary-edit-keep-local')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-use-remote')).toBeTruthy();
    expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('冲突前本地修改');
    expect(screen.getByText('保留修改失败，已留在当前页，请重试。')).toBeTruthy();
  });

  it('保存返回后本地仍有脏数据（工作副本与已保存内容不一致）：关闭弹窗、提示错误并阻止离开', async () => {
    const { save, bundle } = await openConflictLeaveDialog();
    // 服务端保存成功，但返回后的规范内容与本地工作副本仍不一致 → 仍有未保存改动，不得放行离开。
    const saved = mockSaveResult(
      { planId: 'plan_edit', trip: buildEditTripV1(), source: 'manual', mode: 'snapshot' },
      2,
    );
    bundle.mockResolvedValue(bundleOf(saved));
    save.mockResolvedValueOnce(saved);

    fireEvent.click(screen.getByTestId('conflict-leave-keep-local'));
    await waitFor(() =>
      expect(screen.queryByTestId('itinerary-conflict-leave-dialog')).toBeNull(),
    );
    await flushAsync();

    expect(save).toHaveBeenCalledTimes(2);
    expect(currentPath()).toBe('/plans/plan_edit/itinerary');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('保存失败');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('保存期间内容又有改动');
    expect(screen.getByTestId('itinerary-edit-retry')).toBeTruthy();
    expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('冲突前本地修改');
    expect(screen.getByText('保留修改失败，已留在当前页，请重试。')).toBeTruthy();
  });
});
