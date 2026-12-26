// @vitest-environment jsdom
/**
 * usePermissions 预取成员后的后台刷新：
 * 1. 首帧直接使用预取成员（ready=true）；
 * 2. 挂载后仍发起一次静默刷新，期间不清空权限/不闪骨架；
 * 3. 刷新成功后更新角色与能力；403 失效；普通网络错误保留预取结果。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Member } from '@tripatlas/core/types';
import {
  usePermissionsWithSession,
  type Permissions,
} from '../src/online/hooks/usePermissions.js';
import type { OnlineServices } from '../src/online/services.js';

function makeMember(role: Member['role'], id = `m-${role}`): Member {
  return {
    id,
    user_id: 'u-1',
    plan_id: 'p1',
    display_name: `${role} 用户`,
    role,
    contact: 'none',
    joined_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
  };
}

let latest: Permissions | null = null;

function Probe({
  services,
  initialMembers,
}: {
  services: OnlineServices;
  initialMembers: readonly Member[];
}): JSX.Element {
  const permissions = usePermissionsWithSession(
    'p1',
    'u-owner',
    'u-1',
    false,
    services,
    initialMembers,
  );
  latest = permissions;
  return (
    <div data-testid="permissions-state">
      {`${permissions.role ?? 'none'}|${permissions.ready}|${permissions.loading}|${permissions.error?.message ?? ''}|${permissions.forbidden}`}
    </div>
  );
}

function fakeServices(listMembers: OnlineServices['members']['listMembers']): OnlineServices {
  return { members: { listMembers } } as unknown as OnlineServices;
}

function snapshot(): string {
  return screen.getByTestId('permissions-state').textContent ?? '';
}

describe('usePermissions 预取成员后的后台刷新', () => {
  it('首帧使用预取角色，并在后台刷新完成后更新为目标角色', async () => {
    let resolveList!: (members: Member[]) => void;
    const listMembers = vi.fn(
      () =>
        new Promise<Member[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    const services = fakeServices(listMembers);
    render(
      <Probe services={services} initialMembers={[makeMember('participant')]} />,
    );

    expect(snapshot()).toBe('participant|true|false||false');
    await waitFor(() => expect(listMembers).toHaveBeenCalledWith('p1'));
    // 后台刷新未完成前保持已预取的 ready 角色，不切回骨架/加载态。
    expect(snapshot()).toBe('participant|true|false||false');

    await act(async () => {
      resolveList([makeMember('admin')]);
      await Promise.resolve();
    });
    await waitFor(() => expect(snapshot()).toBe('admin|true|false||false'));
    expect(latest?.can('member:manage')).toBe(true);
  });

  it('后台刷新普通网络错误时保留预取角色，不把页面打成错误态', async () => {
    const listMembers = vi.fn(async () => {
      throw new Error('网络异常');
    });
    render(
      <Probe
        services={fakeServices(listMembers)}
        initialMembers={[makeMember('participant')]}
      />,
    );

    expect(snapshot()).toBe('participant|true|false||false');
    await waitFor(() => expect(listMembers).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(snapshot()).toBe('participant|true|false||false');
  });

  it('后台刷新确认已失去访问权限（403）时清空角色并标记 forbidden', async () => {
    const listMembers = vi.fn(async () => {
      throw Object.assign(new Error('已无权访问该计划'), { status: 403 });
    });
    render(
      <Probe
        services={fakeServices(listMembers)}
        initialMembers={[makeMember('participant')]}
      />,
    );

    expect(snapshot()).toBe('participant|true|false||false');
    await waitFor(() =>
      expect(snapshot()).toBe('none|true|false|已无权访问该计划|true'),
    );
    expect(latest?.members).toEqual([]);
  });

  it('手动 refresh 仍进入加载态并在完成后更新角色', async () => {
    let resolveList!: (members: Member[]) => void;
    const listMembers = vi
      .fn<OnlineServices['members']['listMembers']>()
      .mockResolvedValueOnce([makeMember('participant')])
      .mockImplementationOnce(
        () =>
          new Promise<Member[]>((resolve) => {
            resolveList = resolve;
          }),
      );
    render(
      <Probe
        services={fakeServices(listMembers)}
        initialMembers={[makeMember('participant')]}
      />,
    );
    await waitFor(() => expect(listMembers).toHaveBeenCalledTimes(1));
    expect(snapshot()).toBe('participant|true|false||false');

    let pending: Promise<void> | undefined;
    act(() => {
      pending = latest!.refresh();
    });
    await waitFor(() => expect(snapshot()).toBe('participant|false|true||false'));
    await act(async () => {
      resolveList([makeMember('admin')]);
      await pending;
    });
    expect(snapshot()).toBe('admin|true|false||false');
  });
});

afterEach(() => {
  cleanup();
  latest = null;
});
