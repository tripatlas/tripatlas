import { withTestServices } from './support/webHarness';
/**
 * 新增页面与对话框的行为测试：邀请接受、超管只读计划详情、账单票据。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { Expense } from '@tripatlas/core/types';

import { setAuthToken } from '../src/services/http/client';
import { createBrowserHostPort } from '../src/host';
import { setHostPort } from '../../../packages/ui/src/online/host';
import { ReceiptDialog as SharedReceiptDialog } from '@tripatlas/ui/online';
import { adminPlanDetail, downloadReceipt, uploadReceipt } from '../src/services/http/onlineApi';
import { AdminPlanDetailPage as SharedAdminPlanDetailPage } from '@tripatlas/ui/online';
import { InviteAcceptPage as SharedInviteAcceptPage } from '@tripatlas/ui/online';

vi.mock('../src/services/http/onlineApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/http/onlineApi')>(),
  adminPlanDetail: vi.fn(),
  downloadReceipt: vi.fn(),
  uploadReceipt: vi.fn(),
}));

const AdminPlanDetailPage = withTestServices(SharedAdminPlanDetailPage);
const InviteAcceptPage = withTestServices(SharedInviteAcceptPage);
const ReceiptDialog = withTestServices(SharedReceiptDialog);
describe('邀请接受页', () => {
  beforeEach(() => {
    setAuthToken('web-session');
  });
  afterEach(() => {
    setAuthToken(null);
    vi.unstubAllGlobals();
  });

  const renderInvite = (token: string) => render(
    <MemoryRouter initialEntries={[`/invite/${encodeURIComponent(token)}`]}>
      <Routes>
        <Route path="/invite/:token" element={<InviteAcceptPage />} />
      </Routes>
    </MemoryRouter>,
  );

  it('先通过鉴权 GET 展示计划和角色，显式点击才 POST 入组并显示打开计划入口', async () => {
    let respond!: (response: Response) => void;
    const preview = new Promise<Response>((resolve) => { respond = resolve; });
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({
      id: 'mem_1',
      plan_id: 'plan_abc',
      display_name: '同行成员',
      role: 'participant',
      contact: 'none',
      joined_at: '2026-12-01T00:00:00.000Z',
      status: 'active',
      is_me: true,
    }))).mockImplementationOnce(() => preview);
    vi.stubGlobal('fetch', fetchMock);

    renderInvite('tok+#?123');

    expect(screen.queryByTestId('invite-accept')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [previewUrl, previewInit] = fetchMock.mock.calls[0]!;
    expect(new URL(previewUrl).pathname).toBe('/api/invitations/tok%2B%23%3F123/preview');
    expect(previewInit).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer web-session' } });
    expect(previewInit.body).toBeUndefined();

    respond(Response.json({ plan_title: '滇西环线', role: 'participant' }));
    expect(await screen.findByText('滇西环线')).toBeTruthy();
    expect(screen.getByText('参与')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('invite-accept'));

    expect(await screen.findByTestId('invite-accepted')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [acceptUrl, acceptInit] = fetchMock.mock.calls[1]!;
    expect(new URL(acceptUrl).pathname).toBe('/api/invitations/tok%2B%23%3F123/accept');
    expect(acceptInit.method).toBe('POST');
    const link = screen.getByTestId('invite-open-plan');
    expect(link.getAttribute('href')).toBe('/plans/plan_abc');
  });

  it('预览后到期，接受时仍展示失效而非入组成功', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ plan_title: '川西小环线', role: 'admin' }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'LINK_EXPIRED', message: '邀请已过期' } }, { status: 410 })));

    renderInvite('tok_old');
    fireEvent.click(await screen.findByTestId('invite-accept'));

    const error = await screen.findByTestId('invite-error');
    expect(error.textContent).toContain('邀请链接已过期或已失效');
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();
  });

  it.each([
    [404, 'NOT_FOUND', '当前服务端不支持邀请预览，请联系管理员升级服务端'],
    [404, 'LINK_NOT_FOUND', '邀请链接已过期或已失效'],
    [410, 'LINK_EXPIRED', '邀请链接已过期或已失效'],
  ])('预览收到 %s/%s 给出对应提示且不提供接受入口', async (status, code, message) => {
    const fetchMock = vi.fn(async () => Response.json({
      error: { code, message: '测试服务端错误' },
    }, { status }));
    vi.stubGlobal('fetch', fetchMock);

    renderInvite('tok_missing');

    const error = await screen.findByTestId('invite-error');
    expect(error.textContent).toContain(message);
    expect(screen.queryByTestId('invite-accept')).toBeNull();
    expect(screen.queryByTestId('invite-accepted')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('超管只读计划详情页', () => {
  it('展示计划字段与治理标记，不含写操作', async () => {
    vi.mocked(adminPlanDetail).mockResolvedValue({
      id: 'plan_1',
      title: '西南环线',
      origin: '成都',
      destinations: ['昆明', '大理'],
      start_date: '2026-12-01',
      end_date: '2026-12-07',
      owner_user_id: 'user_1',
      owner_display_name: '管理员',
      owner_email_masked: 'a***@example.com',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-02T00:00:00.000Z',
      member_count: 3,
      itinerary_version_count: 2,
      has_expenses: true,
      status: 'active',
      notes: '重点观察',
      flags: [
        {
          flag: 'watch',
          reason: '异常登录',
          created_by: 'super_1',
          created_at: '2026-11-03T00:00:00.000Z',
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={['/admin/plans/plan_1']}>
        <Routes>
          <Route path="/admin/plans/:planId" element={<AdminPlanDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const detail = await screen.findByTestId('admin-plan-detail');
    expect(detail.textContent).toContain('西南环线');
    expect(detail.textContent).toContain('昆明、大理');
    expect(detail.textContent).toContain('管理员');
    expect(screen.getByText('异常登录')).toBeTruthy();
    expect(screen.getByText('重点观察')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /保存|删除|编辑/ })).toBeNull();
  });

  it('加载失败展示错误并可重试', async () => {
    vi.mocked(adminPlanDetail)
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockResolvedValueOnce({
        id: 'plan_1',
        title: '重试成功',
        origin: '',
        destinations: [],
        start_date: '',
        end_date: '',
        owner_user_id: 'user_1',
        owner_display_name: '管理员',
        owner_email_masked: '',
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-11-02T00:00:00.000Z',
        member_count: 1,
        itinerary_version_count: 0,
        has_expenses: false,
        status: 'active',
        notes: null,
        flags: [],
      });

    render(
      <MemoryRouter initialEntries={['/admin/plans/plan_1']}>
        <Routes>
          <Route path="/admin/plans/:planId" element={<AdminPlanDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const error = await screen.findByTestId('admin-plan-error');
    expect(error.textContent).toContain('网络异常');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('重试成功')).toBeTruthy();
  });
});

describe('账单票据对话框', () => {
  const expense = {
    id: 'exp_1',
    plan_id: 'plan_1',
    occurred_on: '2026-12-01',
    category: '餐饮',
    payer_id: 'mem_1',
    amount: 1000,
    amount_cny: 1000,
    split_mode: 'equal',
    participants: ['mem_1'],
    shares: {},
    receipts: ['rcpt_old'],
  } as unknown as Expense;

  it('列出已有票据并上传新文件后刷新列表', async () => {
    vi.mocked(uploadReceipt).mockResolvedValue([
      {
        id: 'rcpt_new',
        expense_id: 'exp_1',
        mime: 'image/png',
        size_bytes: 4,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const onUploaded = vi.fn();

    render(
      <ReceiptDialog
        open
        planId="plan_1"
        expense={expense}
        canUpload
        onClose={() => undefined}
        onUploaded={onUploaded}
      />,
    );

    expect(screen.getByTestId('receipt-item-rcpt_old')).toBeTruthy();
    const file = new File(['data'], 'bill.png', { type: 'image/png' });
    const pickFiles = vi.fn(async () => [file]);
    setHostPort({ ...createBrowserHostPort(), pickFiles });
    fireEvent.click(screen.getByTestId('receipt-file-pick'));
    await waitFor(() => expect(pickFiles).toHaveBeenCalled());
    await waitFor(() =>
      expect((screen.getByTestId('receipt-upload-submit') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('receipt-upload-submit'));

    await waitFor(() => expect(screen.getByTestId('receipt-item-rcpt_new')).toBeTruthy());
    expect(uploadReceipt).toHaveBeenCalledWith('plan_1', 'exp_1', [file]);
    expect(onUploaded).toHaveBeenCalled();
  });

  it('拒绝超过单笔上限的文件选择', async () => {
    render(
      <ReceiptDialog
        open
        planId="plan_1"
        expense={expense}
        canUpload
        onClose={() => undefined}
        onUploaded={() => undefined}
      />,
    );

    const files = Array.from({ length: 3 }, (_, index) =>
      new File(['x'], `bill-${index}.png`, { type: 'image/png' }),
    );
    setHostPort({ ...createBrowserHostPort(), pickFiles: vi.fn(async () => files) });
    fireEvent.click(screen.getByTestId('receipt-file-pick'));

    expect((await screen.findByTestId('receipt-error')).textContent).toContain('最多 3 张');
    expect((screen.getByTestId('receipt-upload-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('连续查看时仅最新请求生效，关闭时中止请求并回收预览地址', async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const createObjectURL = vi.fn(() => `blob:receipt-${++urlSeq}`);
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    type Deferred = {
      resolve: (blob: Blob) => void;
      signal?: AbortSignal;
    };
    const pending: Deferred[] = [];
    vi.mocked(downloadReceipt).mockImplementation((_id, _planId, options) => {
      return new Promise<Blob>((resolve) => {
        pending.push({ resolve, signal: options?.signal });
      });
    });
    const onClose = vi.fn();
    const twoReceipts = { ...expense, receipts: ['rcpt_a', 'rcpt_b'] } as unknown as Expense;
    try {
      render(
        <ReceiptDialog
          open
          planId="plan_1"
          expense={twoReceipts}
          canUpload={false}
          onClose={onClose}
          onUploaded={() => undefined}
        />,
      );

      fireEvent.click(screen.getByTestId('receipt-preview-rcpt_a'));
      fireEvent.click(screen.getByTestId('receipt-preview-rcpt_b'));
      await waitFor(() => expect(downloadReceipt).toHaveBeenCalledTimes(2));
      // 第二次请求顶掉第一次：旧请求的 signal 被中止。
      expect(pending[0]?.signal?.aborted).toBe(true);
      expect(pending[1]?.signal?.aborted).toBe(false);

      // 第二次先返回并生效。
      await act(async () => {
        pending[1]!.resolve(new Blob(['second'], { type: 'image/png' }));
      });
      expect(await screen.findByAltText('票据 rcpt_b')).toBeTruthy();
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      // 第一次的迟到响应必须被丢弃，不覆盖当前预览，也不额外创建/回收 URL。
      await act(async () => {
        pending[0]!.resolve(new Blob(['first'], { type: 'image/png' }));
      });
      expect(screen.getByAltText('票据 rcpt_b')).toBeTruthy();
      expect(screen.queryByAltText('票据 rcpt_a')).toBeNull();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:receipt-1');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: originalCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: originalRevoke });
      vi.mocked(downloadReceipt).mockReset();
    }
  });

  it('卸载时中止在途预览请求，迟到响应不创建预览地址', async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => 'blob:late');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
    let resolveDownload: ((blob: Blob) => void) | undefined;
    let signal: AbortSignal | undefined;
    vi.mocked(downloadReceipt).mockImplementation((_id, _planId, options) => {
      signal = options?.signal;
      return new Promise<Blob>((resolve) => {
        resolveDownload = resolve;
      });
    });
    try {
      const view = render(
        <ReceiptDialog
          open
          planId="plan_1"
          expense={expense}
          canUpload={false}
          onClose={() => undefined}
          onUploaded={() => undefined}
        />,
      );
      fireEvent.click(screen.getByTestId('receipt-preview-rcpt_old'));
      await waitFor(() => expect(downloadReceipt).toHaveBeenCalledTimes(1));
      expect(signal?.aborted).toBe(false);

      view.unmount();
      expect(signal?.aborted).toBe(true);
      await act(async () => {
        resolveDownload?.(new Blob(['late'], { type: 'image/png' }));
      });
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: originalCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: originalRevoke });
      vi.mocked(downloadReceipt).mockReset();
    }
  });
});
