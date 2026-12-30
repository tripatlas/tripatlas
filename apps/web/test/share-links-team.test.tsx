/**
 * 团队页 · 分享链接管理（真实 HTTP 适配器 + fakeServer）。
 * ---------------------------------------------------------------
 * - participant 可创建分享链接，只看到/撤销自己创建的链接，且不能选择展示同行人名单；
 * - owner/admin 可看到全部链接（含创建者）并撤销任意一条；
 * - 链接列表展示完整配置（预算/成员/备注/版本/地图/有效期），新链接不再出现重复提示框；
 * - 复制使用解析后的完整 URL；清空有效期发送 expires_at: null。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TeamTab } from '@tripatlas/ui/online';
import { roleHasCapability, type CapabilityId, type Permissions } from '@tripatlas/ui/online';
import { TestServices } from './support/webHarness';
import { persistSession } from './support/data/session';
import { fakeServer, type FakeMember, type FakeShareLink } from './support/fakeServer';

const PLAN_ID = 'plan_team_share';
const NOW = '2031-01-01T00:00:00.000Z';

const OWNER_ID = 'mem_owner_share';
const PART_ID = 'mem_part_share';

const MEMBERS: FakeMember[] = [
  {
    id: OWNER_ID,
    plan_id: PLAN_ID,
    user_id: 'u_owner',
    display_name: '张三',
    role: 'owner',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
    seq: 1,
  },
  {
    id: PART_ID,
    plan_id: PLAN_ID,
    user_id: 'u_part',
    display_name: '王五',
    role: 'participant',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
    seq: 2,
  },
];

function makePermissions(role: 'owner' | 'participant'): Permissions {
  const can = (id: CapabilityId): boolean => roleHasCapability(role, id);
  return {
    role,
    isMember: true,
    isOwner: role === 'owner',
    isAdmin: false,
    isParticipant: role === 'participant',
    isSuperAdmin: false,
    capabilities: [],
    can,
    canEditExpense: () => false,
    canDeleteExpense: () => false,
    members: [],
    myMemberId: role === 'owner' ? OWNER_ID : PART_ID,
    userId: role === 'owner' ? 'u_owner' : 'u_part',
    loading: false,
    error: null,
    ready: true,
    forbidden: false,
    refresh: async () => undefined,
  };
}

function seedUser(id: string, email: string, displayName: string): void {
  fakeServer.addUser({
    id,
    email,
    display_name: displayName,
    platform_role: 'user',
    status: 'active',
    created_at: NOW,
  });
}

function signIn(email: string): void {
  const { token, user } = fakeServer.loginAs(email);
  persistSession({ token, user });
}

function seedBase(shareLinks: FakeShareLink[] = []): void {
  seedUser('u_owner', 'owner@share.local', '张三');
  seedUser('u_part', 'part@share.local', '王五');
  fakeServer.seed({
    plans: [
      {
        id: PLAN_ID,
        owner_user_id: 'u_owner',
        name: '分享权限样例',
        origin: '杭州',
        destinations: ['大理'],
        headcount: 2,
        preferences: {},
        revision: 1,
        status: 'active',
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    members: MEMBERS,
    shareLinks,
  });
}

function seededLink(overrides: Partial<FakeShareLink> & Pick<FakeShareLink, 'id' | 'token' | 'created_by'>): FakeShareLink {
  return {
    plan_id: PLAN_ID,
    include_budget: true,
    show_members: false,
    include_notes: true,
    has_password: false,
    view_count: 0,
    revoked: false,
    created_at: NOW,
    mode: 'latest',
    frozen_version_id: null,
    show_map: true,
    ...overrides,
  };
}

function renderTeam(role: 'owner' | 'participant'): void {
  render(
    <TestServices>
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={makePermissions(role)} />
      </MemoryRouter>
    </TestServices>,
  );
}

/** 让匹配 POST 的请求挂起直到 release()，用于验证提交中的禁用态与防重入。 */
function gateNextPost(pathSuffix: string): { release: () => void; count: () => number } {
  const baseFetch = globalThis.fetch;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let activations = 0;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.includes(pathSuffix)) {
      activations += 1;
      await gate;
    }
    return baseFetch(input, init);
  }) as typeof globalThis.fetch;
  return {
    release: () => {
      globalThis.fetch = baseFetch;
      releaseGate();
    },
    count: () => activations,
  };
}

describe('团队页 · 分享链接权限与配置展示', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    fakeServer.uninstall();
  });

  it('保持页面打开时，链接到期即收起地址和复制入口，保留撤销和重新分享提示', async () => {
    vi.useFakeTimers();
    try {
      seedBase([
        seededLink({ id: 'soon', token: 'temporary', created_by: OWNER_ID, expires_at: new Date(Date.now() + 10_000).toISOString() }),
        seededLink({ id: 'permanent', token: 'lasting', created_by: OWNER_ID, expires_at: null }),
      ]);
      signIn('owner@share.local');
      renderTeam('owner');
      await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
      const row = within(screen.getByTestId('share-link-soon'));
      expect(row.getByRole('button', { name: '复制' })).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(row.queryByRole('button', { name: '复制' })).toBeNull();
      expect(row.queryByText(/\/s\/temporary/)).toBeNull();
      expect(row.getByText(/已过期/)).toBeTruthy();
      expect(row.getByText(/请创建并发送新链接/)).toBeTruthy();
      expect(row.getByRole('button', { name: '撤销' })).toBeTruthy();
      expect(within(screen.getByTestId('share-link-permanent')).getByRole('button', { name: '复制' })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('仅有效且能取回地址的链接可复制，无法取回时说明撤销影响并允许撤销', async () => {
    seedBase([
      seededLink({ id: 'available', token: 'copyable', created_by: OWNER_ID }),
      seededLink({ id: 'missing', token: '', created_by: OWNER_ID }),
      seededLink({ id: 'expired', token: 'old', created_by: OWNER_ID, expires_at: '2000-01-01T00:00:00Z' }),
      seededLink({ id: 'full', token: 'full', created_by: OWNER_ID, view_count: 1, max_views: 1 }),
    ]);
    signIn('owner@share.local');
    renderTeam('owner');
    const available = within(await screen.findByTestId('share-link-available'));
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockRejectedValueOnce(new Error('无法写入')).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      fireEvent.click(available.getByRole('button', { name: '复制' }));
      expect((await available.findByRole('alert')).textContent).toContain('复制失败');
      fireEvent.click(available.getByRole('button', { name: '复制' }));
      expect(await screen.findByText('分享链接已复制')).toBeTruthy();
      expect(available.queryByRole('alert')).toBeNull();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/s/copyable`);
    } finally {
      if (previous) Object.defineProperty(navigator, 'clipboard', previous);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
    for (const id of ['missing', 'expired', 'full']) {
      expect(within(screen.getByTestId(`share-link-${id}`)).queryByRole('button', { name: '复制' })).toBeNull();
    }
    const missing = within(screen.getByTestId('share-link-missing'));
    expect(missing.getByText(/撤销后旧链接失效，新链接需重新发送/)).toBeTruthy();
    fireEvent.click(missing.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(screen.queryByTestId('share-link-missing')).toBeNull());
  });

  it('participant 只看到自己的链接、不出现加载失败，创建时没有成员名单选项且默认值为推荐值', async () => {
    seedBase([
      seededLink({
        id: 'sl_owner',
        token: 'tok_owner',
        created_by: OWNER_ID,
        show_map: false,
        expires_at: null,
      }),
      seededLink({
        id: 'sl_part',
        token: 'tok_part',
        created_by: PART_ID,
        include_budget: false,
        include_notes: false,
        show_members: true,
        mode: 'frozen',
        frozen_version_id: 'iv_1',
        expires_at: '2035-01-01T00:00:00.000Z',
      }),
    ]);
    signIn('part@share.local');
    renderTeam('participant');

    await screen.findByTestId('member-row-mem_part_share');
    expect(screen.queryByTestId('team-load-error')).toBeNull();
    const section = await screen.findByTestId('share-links-section');
    expect(within(section).getByTestId('share-link-sl_part')).toBeTruthy();
    expect(within(section).queryByTestId('share-link-sl_owner')).toBeNull();
    const legacyConfig = screen.getByTestId('share-link-config-sl_part').textContent ?? '';
    expect(legacyConfig).toContain('不含预算');
    expect(legacyConfig).toContain('含成员名单');
    expect(legacyConfig).toContain('不含备注');
    expect(legacyConfig).toContain('冻结版本');
    expect(legacyConfig).toContain('显示地图');
    // participant 视角不显示创建者列
    expect(legacyConfig).not.toContain('创建者');

    fireEvent.click(screen.getByTestId('create-share-link'));
    expect(screen.queryByTestId('share-show-members')).toBeNull();
    expect(screen.queryByTestId('share-show-map')).toBeNull();
    expect(screen.queryByText('包含备注')).toBeNull();
    expect((screen.getByTestId('share-mode-latest') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('share-include-budget') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId('share-include-budget'));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await screen.findByTestId('team-notice');
    expect(screen.getByTestId('team-notice').textContent).toContain('分享链接已创建');
    await waitFor(() => expect(fakeServer.state.shareLinks.length).toBe(3));
    const created = fakeServer.state.shareLinks[2]!;
    expect(created.created_by).toBe(PART_ID);
    expect(created.include_budget).toBe(false);
    expect(created.show_members).toBe(false);
    expect(created.include_notes).toBe(true);
    expect(created.show_map).toBe(true);
    expect(created.mode).toBe('latest');
    expect(typeof created.expires_at).toBe('string');
    expect(Date.parse(created.expires_at ?? '')).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    // 新链接直接出现在列表：配置完整、有「新创建」标记，不再出现重复的「新链接已生成」框
    const row = await screen.findByTestId(`share-link-${created.id}`);
    expect(screen.queryByTestId('new-share-link')).toBeNull();
    expect(screen.queryByText(/新链接已生成/)).toBeNull();
    const config = screen.getByTestId(`share-link-config-${created.id}`).textContent ?? '';
    expect(config).toContain('不含预算');
    expect(config).toContain('不含成员名单');
    expect(config).toContain('含备注');
    expect(config).toContain('跟随最新');
    expect(config).toContain('显示地图');
    expect(within(row).getByTestId('share-link-new-badge')).toBeTruthy();
    // 复制/展示的是解析后的完整 URL，而不是相对路径
    const urlCode = row.querySelector('code')?.textContent ?? '';
    expect(urlCode).toBe(`${window.location.origin}/s/${created.token}`);
  });

  it('撤销失败定位到对应链接的错误，可原位重试且不影响其他链接', async () => {
    seedBase([
      seededLink({ id: 'keep', token: 'keep', created_by: OWNER_ID }),
      seededLink({ id: 'target', token: '', created_by: PART_ID }),
    ]);
    signIn('owner@share.local');
    renderTeam('owner');
    const row = within(await screen.findByTestId('share-link-target'));
    const revoke = row.getByRole('button', { name: '撤销' });
    fakeServer.failNext(
      (request) => request.method === 'DELETE' && request.path === `/api/plans/${PLAN_ID}/share-links/target`,
      { status: 500, code: 'INTERNAL_ERROR', message: '网络中断' },
    );
    revoke.focus();
    fireEvent.click(revoke);
    const error = await row.findByRole('alert');
    expect(error.textContent).toContain('网络中断');
    expect(document.activeElement).toBe(error);
    expect(screen.queryByTestId('team-notice')).toBeNull();
    expect(within(screen.getByTestId('share-link-keep')).queryByRole('alert')).toBeNull();
    fireEvent.click(revoke);
    await waitFor(() => expect(screen.queryByTestId('share-link-target')).toBeNull());
    expect(screen.getByTestId('share-link-keep')).toBeTruthy();
  });

  it('owner 看到全部链接、显示创建者，并可撤销 participant 创建的链接', async () => {
    seedBase([
      seededLink({
        id: 'sl_owner',
        token: 'tok_owner',
        created_by: OWNER_ID,
        show_members: false,
        include_notes: true,
        include_budget: true,
        show_map: false,
      }),
      seededLink({
        id: 'sl_part',
        token: 'tok_part',
        created_by: PART_ID,
        include_notes: false,
      }),
    ]);
    signIn('owner@share.local');
    renderTeam('owner');

    await screen.findByTestId('member-row-mem_owner_share');
    expect(screen.queryByTestId('team-load-error')).toBeNull();
    expect(await screen.findByTestId('share-link-sl_owner')).toBeTruthy();
    expect(screen.getByTestId('share-link-sl_part')).toBeTruthy();

    const ownerConfig = screen.getByTestId('share-link-config-sl_owner').textContent ?? '';
    expect(ownerConfig).toContain('含预算估算');
    expect(ownerConfig).toContain('不含成员名单');
    expect(ownerConfig).toContain('含备注');
    expect(ownerConfig).toContain('跟随最新');
    expect(ownerConfig).toContain('不显示地图');
    expect(ownerConfig).toContain('创建者：张三');

    const partConfig = screen.getByTestId('share-link-config-sl_part').textContent ?? '';
    expect(partConfig).toContain('不含备注');
    expect(partConfig).toContain('创建者：王五');

    // 管理角色可撤销其他成员创建的链接
    const partRow = screen.getByTestId('share-link-sl_part');
    fireEvent.click(within(partRow).getByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(screen.queryByTestId('share-link-sl_part')).toBeNull();
    });
    expect(fakeServer.state.shareLinks.find((link) => link.id === 'sl_part')?.revoked).toBe(true);
  });

  it('默认有效期为 7 天后；点「设为永久」清空后创建 → 请求显式发送 expires_at: null', async () => {
    seedBase();
    signIn('owner@share.local');
    renderTeam('owner');

    await screen.findByTestId('member-row-mem_owner_share');
    fireEvent.click(await screen.findByTestId('create-share-link'));
    const dateInput = screen.getByTestId('share-expires-date') as HTMLInputElement;
    expect(dateInput.value).toMatch(/^\d{4}年\d{2}月\d{2}日$/);
    fireEvent.click(screen.getByTestId('share-expires-permanent'));
    expect(screen.getByText('已清空：链接永久有效。')).toBeTruthy();
    expect(screen.queryByTestId('share-expires-permanent')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => expect(fakeServer.state.shareLinks.length).toBe(1));
    expect(fakeServer.state.shareLinks[0]?.expires_at).toBeUndefined();
    const post = fakeServer.requests.find(
      (request) => request.method === 'POST' && request.path === `/api/plans/${PLAN_ID}/share-links`,
    );
    expect(post?.body).toMatchObject({ expires_at: null });
  });

  it('生成邀请失败时在弹窗内提示，不写入页面级通知', async () => {
    seedBase();
    signIn('owner@share.local');
    renderTeam('owner');
    await screen.findByTestId(`member-row-${OWNER_ID}`);

    fireEvent.click(screen.getByTestId('invite-member'));
    fakeServer.failNext(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/plans/${PLAN_ID}/members/invitations`,
      { status: 500, code: 'INTERNAL_ERROR', message: '生成邀请失败' },
    );
    fireEvent.click(screen.getByTestId('generate-invite-link'));

    const error = await screen.findByTestId('invite-error');
    expect(error.textContent).toContain('生成邀请失败');
    expect(screen.queryByTestId('team-notice')).toBeNull();
    expect(screen.queryByTestId('invite-link')).toBeNull();
    expect((screen.getByTestId('generate-invite-link') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('invite-close') as HTMLButtonElement).disabled).toBe(false);
  });

  it('生成邀请时禁用关闭与重复提交，完成后展示链接，改选角色后不可再复制旧链接', async () => {
    seedBase();
    signIn('owner@share.local');
    renderTeam('owner');
    await screen.findByTestId(`member-row-${OWNER_ID}`);

    const gate = gateNextPost(`/api/plans/${PLAN_ID}/members/invitations`);
    try {
      fireEvent.click(screen.getByTestId('invite-member'));
      const submit = screen.getByTestId('generate-invite-link') as HTMLButtonElement;
      fireEvent.click(submit);
      await waitFor(() => expect(gate.count()).toBe(1));

      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toContain('生成中…');
      expect((screen.getByTestId('invite-close') as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(submit);
      fireEvent.click(submit);
      expect(gate.count()).toBe(1);

      gate.release();
      await screen.findByTestId('invite-link');
      expect(screen.getByTestId('copy-invite-link')).toBeTruthy();
      await waitFor(() => {
        expect((screen.getByTestId('generate-invite-link') as HTMLButtonElement).disabled).toBe(false);
        expect((screen.getByTestId('invite-close') as HTMLButtonElement).disabled).toBe(false);
      });
      fireEvent.mouseDown(within(screen.getByTestId('invite-role')).getByRole('combobox'));
      fireEvent.click(await screen.findByRole('option', { name: '管理' }));
      expect(screen.queryByTestId('copy-invite-link')).toBeNull();
      expect(screen.queryByTestId('invite-link')).toBeNull();
      expect(gate.count()).toBe(1);
    } finally {
      gate.release();
    }
  });

  it('创建分享失败时在弹窗内提示、保留弹窗，重新打开后清空错误', async () => {
    seedBase();
    signIn('owner@share.local');
    renderTeam('owner');
    await screen.findByTestId(`member-row-${OWNER_ID}`);

    fireEvent.click(await screen.findByTestId('create-share-link'));
    fakeServer.failNext(
      (request) =>
        request.method === 'POST' && request.path === `/api/plans/${PLAN_ID}/share-links`,
      { status: 403, code: 'FORBIDDEN', message: '没有权限创建分享链接' },
    );
    fireEvent.click(screen.getByTestId('share-submit'));

    const error = await screen.findByTestId('share-create-error');
    expect(error.textContent).toContain('没有权限创建分享链接');
    expect(screen.queryByTestId('team-notice')).toBeNull();
    expect(fakeServer.state.shareLinks.length).toBe(0);
    expect(screen.getByTestId('share-link-dialog')).toBeTruthy();
    expect((screen.getByTestId('share-cancel') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('share-cancel'));
    await waitFor(() => expect(screen.queryByTestId('share-link-dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('create-share-link'));
    expect(screen.queryByTestId('share-create-error')).toBeNull();
  });

  it('创建分享进行中禁用取消与提交，重复点击只创建一个链接', async () => {
    seedBase();
    signIn('owner@share.local');
    renderTeam('owner');
    await screen.findByTestId(`member-row-${OWNER_ID}`);

    const gate = gateNextPost(`/api/plans/${PLAN_ID}/share-links`);
    try {
      fireEvent.click(await screen.findByTestId('create-share-link'));
      const submit = screen.getByTestId('share-submit') as HTMLButtonElement;
      fireEvent.click(submit);
      await waitFor(() => expect(gate.count()).toBe(1));

      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toContain('创建中…');
      expect((screen.getByTestId('share-cancel') as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(submit);
      fireEvent.click(submit);
      expect(gate.count()).toBe(1);
      expect(fakeServer.state.shareLinks.length).toBe(0);

      gate.release();
      await waitFor(() => expect(fakeServer.state.shareLinks.length).toBe(1));
      await waitFor(() => expect(screen.queryByTestId('share-link-dialog')).toBeNull());
      expect((await screen.findByTestId('team-notice')).textContent).toContain('分享链接已创建');
      expect(gate.count()).toBe(1);
    } finally {
      gate.release();
    }
  });
});
