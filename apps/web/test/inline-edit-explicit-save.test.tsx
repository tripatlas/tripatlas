import { withTestServices } from './support/webHarness';
/**
 * 显式保存模型下的「取消编辑」与「离开未保存确认」。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 改动只写本地工作副本，不自动保存；
 * - 取消编辑：无改动直接退出；有未保存修改时先确认（继续编辑 / 放弃修改），放弃后回到上次保存内容；
 * - 离开守卫：有未保存修改时弹出确认（继续编辑 / 不保存离开 / 保存并离开）；
 *   - 继续编辑 → 留在当前页，修改保留；
 *   - 不保存离开 → 丢弃修改并放行，不发保存请求；
 *   - 保存并离开 → 保存成功后放行；保存失败则留在当前页并显示错误。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';

vi.mock('../src/services/http/onlineApi', () => {
  let seq = 0;
  return {
    listExpenses: vi.fn(async () => []),
    listExpensesAll: vi.fn(async () => []),
    listDrafts: vi.fn(async () => []),
    computeShares: vi.fn(() => []),
    createExpense: vi.fn(async () => undefined),
    sharesToRecord: vi.fn(() => ({})),
    listVersions: vi.fn(async () => []),
    getItineraryBundle: vi.fn(async () => {
      const { makeVersion, buildEditTrip } = await import('./support/editHarness');
      const latest = makeVersion(buildEditTrip(), 5);
      return { versions: [], active: { id: latest.id }, activeDetail: latest };
    }),
    listMembers: vi.fn(async () => []),
    saveItineraryVersion: vi.fn(
      async (input: {
        planId: string;
        trip?: unknown;
        source: string;
        note?: string;
        mode?: 'version' | 'snapshot';
        baseVersionId?: string | null;
      }) => {
        seq += 1;
        const { mockSaveResult } = await import('./support/editHarness');
        return mockSaveResult(input as Parameters<typeof mockSaveResult>[0], seq);
      },
    ),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('本用例不涉及历史回退');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
const { EDIT_SNAPSHOT_ERROR, TEXT_INPUT_TESTID, getHostPort, setHostPort } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const defaultHost = getHostPort();

type LeaveGuard = {
  hasUnsaved: () => boolean;
  hasConflict: () => boolean;
  flush: () => Promise<boolean>;
};

function renderTab(): {
  container: HTMLElement;
  guardRef: { current: LeaveGuard | null };
} {
  const guardRef: { current: LeaveGuard | null } = { current: null };
  const shell = makeShell(makeVersion(buildEditTrip()));
  const utils = render(
    <ItineraryTab
      planId="plan_edit"
      plan={makePlan()}
      permissions={makePermissions(true)}
      shell={shell}
      registerLeaveGuard={(guard) => {
        guardRef.current = guard as LeaveGuard | null;
      }}
    />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return { ...utils, guardRef };
}

function editMorning(container: HTMLElement, text: string): void {
  fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  saveMock.mockClear();
  setHostPort(defaultHost);
});

describe('显式保存：取消编辑与离开确认', () => {
  it('取消编辑：有未保存修改先确认；选「继续编辑」保留，选「放弃修改」回退并退出编辑态', async () => {
    const { container } = renderTab();
    editMorning(container, '未保存的修改');
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();

    // 点「取消」→ 弹出放弃确认；此时内容未变、仍可返回继续编辑。
    fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
    expect(screen.getByTestId('itinerary-discard-dialog')).toBeTruthy();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('未保存的修改');

    fireEvent.click(screen.getByTestId('itinerary-discard-keep'));
    await flushAsync();
    await waitFor(() => expect(screen.queryByTestId('itinerary-discard-dialog')).toBeNull());
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('未保存的修改');
    expect(screen.getByTestId('itinerary-edit-save')).toBeTruthy();

    fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('itinerary-discard-dialog')).toBeNull());
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('未保存的修改');

    // 再次取消并确认放弃 → 丢弃修改回到已保存内容，退出编辑态且不保存。
    fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
    fireEvent.click(screen.getByTestId('itinerary-discard-confirm'));
    await flushAsync();
    await waitFor(() => expect(screen.queryByTestId('itinerary-discard-dialog')).toBeNull());
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.getByTestId('itinerary-edit-toggle')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-save')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('离开守卫：继续编辑不放行；不保存离开丢弃修改；保存并离开保存成功后放行', async () => {
    const { container, guardRef } = renderTab();
    editMorning(container, '离开前的修改');
    await flushAsync();
    expect(guardRef.current!.hasUnsaved()).toBe(true);

    // 继续编辑 → 不放行，修改保留。
    let decision!: Promise<boolean>;
    act(() => {
      decision = guardRef.current!.flush();
    });
    expect(screen.getByTestId('itinerary-leave-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('itinerary-leave-cancel'));
    await expect(decision).resolves.toBe(false);
    await waitFor(() => expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull());
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('离开前的修改');
    expect(saveMock).not.toHaveBeenCalled();

    // 不保存离开 → 放行并丢弃本地修改，不发保存请求。
    act(() => {
      decision = guardRef.current!.flush();
    });
    fireEvent.click(screen.getByTestId('itinerary-leave-discard'));
    await expect(decision).resolves.toBe(true);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(guardRef.current!.hasUnsaved()).toBe(false);
    expect(saveMock).not.toHaveBeenCalled();

    // 再次修改并选择「保存并离开」→ 保存成功后放行。
    editMorning(container, '保存后再离开');
    await flushAsync();
    act(() => {
      decision = guardRef.current!.flush();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('itinerary-leave-save'));
    });
    await flushAsync();
    await expect(decision).resolves.toBe(true);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('保存后再离开');
    expect(guardRef.current!.hasUnsaved()).toBe(false);
  });

  it('保存并离开时保存失败 → 关闭确认、不放行，留在当前页显示错误并保留修改', async () => {
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...defaultHost, backHandler: controller });
    const { container, guardRef } = renderTab();
    let failSave!: (cause: Error) => void;
    saveMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { failSave = reject; }));
    editMorning(container, '保存失败也不能丢');
    await flushAsync();

    let decision!: Promise<boolean>;
    act(() => {
      decision = guardRef.current!.flush();
    });
    const save = screen.getByTestId('itinerary-leave-save') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(save.disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await act(() => controller.dispatchBack());
    expect(go).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-leave-dialog')).toBeTruthy();
    await expect(guardRef.current!.flush()).resolves.toBe(false);
    await act(async () => failSave(new Error('网络断了')));

    await expect(decision).resolves.toBe(false);
    await waitFor(() => expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull());
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    const retry = screen.getByTestId('itinerary-edit-retry');
    await waitFor(() => expect(document.activeElement === retry).toBe(true));
    expect(retry.closest('[aria-hidden="true"]')).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('保存失败也不能丢');
    expect(guardRef.current!.hasUnsaved()).toBe(true);
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(guardRef.current!.hasUnsaved()).toBe(false));
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(go).not.toHaveBeenCalled();
  });

  it('保存并离开失败后，用户已移到其他控件的焦点不被重试抢走', async () => {
    const { container, guardRef } = renderTab();
    editMorning(container, '继续修改');
    await flushAsync();
    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    act(() => { void guardRef.current!.flush(); });
    await act(async () => { fireEvent.click(screen.getByTestId('itinerary-leave-save')); });
    expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-retry')).toBeTruthy();
    const cancel = screen.getByTestId('itinerary-edit-cancel');
    cancel.focus();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement === cancel).toBe(true);
  });

  it('保存并离开遇到冲突时保留冲突选择，不显示重试或自动放行', async () => {
    const { container, guardRef } = renderTab();
    editMorning(container, '冲突中的修改');
    await flushAsync();
    saveMock.mockRejectedValueOnce(Object.assign(new Error('行程已更新'), { code: 'CONFLICT' }));
    let decision!: Promise<boolean>;
    act(() => { decision = guardRef.current!.flush(); });
    await act(async () => { fireEvent.click(screen.getByTestId('itinerary-leave-save')); });
    await expect(decision).resolves.toBe(false);
    expect(guardRef.current!.hasConflict()).toBe(true);
    expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-use-remote')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-keep-local')).toBeTruthy();
    expect(saveMock).toHaveBeenCalledTimes(1);
  });
});
