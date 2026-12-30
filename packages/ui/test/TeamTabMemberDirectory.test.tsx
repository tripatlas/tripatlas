// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { SyncPort } from '@tripatlas/core';
import type { Member } from '@tripatlas/core/types';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { CapabilityProvider } from '../src/online/appCapabilities.js';
import type { Permissions } from '../src/online/hooks/usePermissions.js';
import { TeamTab } from '../src/online/pages/TeamTab.js';
import { OnlineServicesProvider } from '../src/online/services.js';
import { BOUND_BASIC, BOUND_FULL } from './support/capabilityProfiles.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

it('仅活动团队显式刷新账号目录，离线保留匿名编辑但不把账号成员当作匿名成员', async () => {
  const planId = 'plan-fixture';
  const member = (id: string, display_name: string, is_anonymous: boolean): Member => ({
    id, display_name, is_anonymous, plan_id: planId, user_id: '', role: 'participant',
    contact: 'none', joined_at: '2026-05-01T00:00:00.000Z', status: 'active',
  });
  const services = createStubServices(async () => { throw new Error('unexpected service'); });
  services.share.listShareLinks = async () => [];
  const listMembers = vi.fn(async () => [member('anon', '匿名同伴', true)]);
  services.members.listMembers = listMembers;
  let emit: Parameters<SyncPort['subscribe']>[0] | undefined;
  services.sync = {
    subscribe(listener: Parameters<SyncPort['subscribe']>[0]) {
      emit = listener;
      return () => { emit = undefined; };
    },
  } as SyncPort;
  const permissions: Permissions = {
    myMemberId: 'owner', userId: 'local-owner', role: 'owner', isMember: true, isOwner: true,
    isAdmin: false, isParticipant: false, isSuperAdmin: false, capabilities: ['member:manage'],
    can: (capability) => capability === 'member:manage', canEditExpense: () => false, canDeleteExpense: () => false,
    members: [], ready: true, loading: false, error: null, forbidden: false, refresh: async () => undefined,
  };
  const tree = (active: boolean, online: boolean) => (
    <MemoryRouter>
      <CapabilityProvider capabilities={online ? BOUND_FULL : BOUND_BASIC}>
        <OnlineServicesProvider services={services}>
          <TeamTab planId={planId} permissions={permissions} syncBound active={active} />
        </OnlineServicesProvider>
      </CapabilityProvider>
    </MemoryRouter>
  );
  const { rerender } = render(tree(false, true));
  expect(listMembers).not.toHaveBeenCalled();

  rerender(tree(true, true));
  await screen.findByTestId('member-edit-anon');
  expect(listMembers).toHaveBeenCalledWith(planId, { refreshAccountDirectory: true });
  listMembers.mockResolvedValue([member('anon', '匿名同伴', true), member('invitee', '已接受邀请', false)]);
  act(() => emit?.({ type: 'data-changed', planIds: [planId], reason: 'pull' }));
  expect(await screen.findByTestId('member-role-invitee')).toBeTruthy();
  expect(screen.queryByTestId('member-edit-invitee')).toBeNull();

  rerender(tree(true, false));
  expect(screen.getByTestId('member-row-invitee')).toBeTruthy();
  expect(screen.queryByTestId('member-role-invitee')).toBeNull();
  expect(screen.queryByTestId('member-edit-invitee')).toBeNull();
  expect(screen.queryByTestId('member-remove-invitee')).toBeNull();
  expect(screen.getByTestId('member-edit-anon')).toBeTruthy();
  expect(screen.getByTestId('member-remove-anon')).toBeTruthy();
});
