import { describe, expect, it } from 'vitest';

import type {
  AttachmentMeta,
  ExpenseRecord,
  ItineraryVersionDetail,
  MemberView,
  Plan,
} from '../../src/domain/types.js';
import type { AttachmentFileStore } from '../../src/ports/attachments.js';
import { createAttachmentService } from '../../src/services/attachmentService.js';
import { createExpenseService } from '../../src/services/expenseService.js';
import { createItineraryService } from '../../src/services/itineraryService.js';
import { createMemberService } from '../../src/services/memberService.js';
import type { WorkspaceOperatorBinding } from '../../src/services/operatorContext.js';
import { loadReferenceTrip } from '../helpers/fixture.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';

const NOW = '2026-05-01T08:00:00.000Z';
const LATER = '2026-05-02T00:00:00.000Z';

function seedStore() {
  const store = createMemoryWorkspaceStore();
  const plan: Plan = {
    id: 'p1',
    title: '测试计划',
    origin: '上海',
    destinations: ['成都'],
    travelers: 3,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: NOW,
    updated_at: NOW,
    revision: 0,
  };
  const memberBase = {
    planId: 'p1',
    contactType: 'none' as const,
    joinedAt: NOW,
    status: 'active' as const,
  };
  const members: MemberView[] = [
    { ...memberBase, id: 'm-owner', userId: 'local-owner', displayName: '拥有者', role: 'owner', seq: 1 },
    { ...memberBase, id: 'm-admin', displayName: '管理员', role: 'admin', seq: 2 },
    { ...memberBase, id: 'm-part', displayName: '参与甲', role: 'participant', seq: 3 },
    { ...memberBase, id: 'm-other', displayName: '参与乙', role: 'participant', seq: 4 },
  ];
  const makeExpense = (id: string, payerId: string): ExpenseRecord => ({
    id,
    planId: 'p1',
    occurred_on: '2026-05-01',
    phase_auto: false,
    category: '餐饮',
    payment_method: '微信',
    payer_id: payerId,
    amount: 10000,
    amount_cny: 10000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
    shares: { 'm-owner': 5000, 'm-part': 5000 },
    receipts: [],
    createdAt: NOW,
    updatedAt: NOW,
    revision: 0,
  });
  const attachments: AttachmentMeta[] = [
    {
      id: 'att-owner',
      planId: 'p1',
      expenseId: 'e-owner',
      fileName: 'owner.jpg',
      mimeType: 'image/jpeg',
      byteSize: 3,
      createdAt: NOW,
    },
    {
      id: 'att-part',
      planId: 'p1',
      expenseId: 'e-part',
      fileName: 'part.jpg',
      mimeType: 'image/jpeg',
      byteSize: 3,
      createdAt: NOW,
    },
  ];
  const makeVersion = (id: string, versionNo: number, isActive: boolean): ItineraryVersionDetail => {
    const trip = loadReferenceTrip();
    const tripV1: ItineraryVersionDetail['trip'] = {
      v: 1,
      title: '测试行程',
      places: { westlake: { name: '西湖', type: 'spot', city: '杭州' } },
      days: [{ title: '第一天', steps: [{ id: 'd1-1', place: 'westlake', do: '游览西湖' }] }],
    };
    return {
      id,
      planId: 'p1',
      versionNo,
      source: 'manual',
      fingerprint: `fp-${id}`,
      contractVersion: trip.contract_version,
      rendererVersion: trip.renderer_version,
      isActive,
      createdAt: NOW,
      title: trip.title,
      dayCount: trip.days.length,
      trip: tripV1,
      data: trip,
      phases: [],
    };
  };

  async function seed(): Promise<void> {
    await store.plans.insert(plan);
    for (const member of members) await store.members.insert(member);
    await store.expenses.insert(makeExpense('e-owner', 'm-owner'));
    await store.expenses.insert(makeExpense('e-part', 'm-part'));
    for (const meta of attachments) await store.attachments.insert(meta);
    await store.itinerary.insert(makeVersion('v1', 1, true));
    await store.itinerary.insert(makeVersion('v2', 2, false));
  }

  return { store, plan, seed };
}

function memoryFiles(): AttachmentFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async put(id, bytes) {
      files.set(id, bytes);
    },
    async get(id) {
      return files.get(id) ?? null;
    },
    async delete(id) {
      files.delete(id);
    },
    async listIds() {
      return [...files.keys()];
    },
  };
}

async function setup() {
  const { store, plan, seed } = seedStore();
  await seed();
  let binding: WorkspaceOperatorBinding = {
    state: 'bound',
    accountId: 'acct-m-owner',
    memberIdByPlan: { p1: 'm-owner' },
  };
  const bind = (memberId: string): void => {
    binding = { state: 'bound', accountId: `acct-${memberId}`, memberIdByPlan: { p1: memberId } };
  };
  const clock = { nowIso: () => LATER };
  const ids = { newId: () => 'generated-id' };
  const operatorBinding = () => binding;
  const expenses = createExpenseService({ store, clock, ids, operatorBinding });
  const members = createMemberService({ store, clock, ids, operatorBinding });
  const files = memoryFiles();
  const attachments = createAttachmentService({ store, clock, ids, files, operatorBinding });
  const itinerary = createItineraryService({ store, clock, ids });
  return { store, plan, bind, expenses, members, attachments, files, itinerary };
}

describe('core 服务账单 self 作用域授权', () => {
  it('participant 只能编辑、删除、恢复自己付款的账单', async () => {
    const { store, bind, expenses } = await setup();
    bind('m-owner');
    await expenses.delete('p1', 'e-owner');

    bind('m-part');
    await expect(expenses.update('p1', 'e-owner', { note: '越权修改' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:update' },
    });
    await expect(expenses.delete('p1', 'e-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:delete' },
    });
    await expect(expenses.restore('p1', 'e-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:delete' },
    });
    expect((await store.expenses.findById('p1', 'e-owner'))?.deletedAt).toBe(LATER);
    expect((await store.expenses.findById('p1', 'e-owner'))?.note).toBeUndefined();

    const updated = await expenses.update('p1', 'e-part', { note: '自己的修改' });
    expect(updated.note).toBe('自己的修改');
    await expenses.delete('p1', 'e-part');
    expect((await store.expenses.findById('p1', 'e-part'))?.deletedAt).toBe(LATER);
    const restored = await expenses.restore('p1', 'e-part');
    expect(restored.deletedAt).toBeUndefined();
  });

  it('admin/owner 可操作他人付款的账单', async () => {
    const { bind, expenses } = await setup();
    bind('m-admin');
    const updated = await expenses.update('p1', 'e-part', { note: '管理员修改' });
    expect(updated.note).toBe('管理员修改');
    await expenses.delete('p1', 'e-part');
    const restored = await expenses.restore('p1', 'e-part');
    expect(restored.deletedAt).toBeUndefined();
  });
});

describe('core 服务附件移除归属校验', () => {
  it('participant 不能移除他人付款账单的附件，可移除自己付款账单的附件', async () => {
    const { store, bind, attachments } = await setup();
    bind('m-part');
    await expect(attachments.remove('att-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'attachment:remove' },
    });
    expect(await store.attachments.findById('att-owner')).toBeDefined();

    await attachments.remove('att-part');
    expect(await store.attachments.findById('att-part')).toBeUndefined();
  });

  it('admin 可移除任意成员付款账单的附件', async () => {
    const { store, bind, attachments } = await setup();
    bind('m-admin');
    await attachments.remove('att-owner');
    expect(await store.attachments.findById('att-owner')).toBeUndefined();
  });
});

describe('core 服务软删除计划保护', () => {
  it('已删除计划拒绝账单编辑、删除与恢复', async () => {
    const { store, plan, bind, expenses } = await setup();
    bind('m-owner');
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(expenses.update('p1', 'e-owner', { note: '改' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(expenses.delete('p1', 'e-owner')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(expenses.restore('p1', 'e-owner')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await store.expenses.findById('p1', 'e-owner'))?.deletedAt).toBeUndefined();
    expect((await store.expenses.findById('p1', 'e-owner'))?.note).toBeUndefined();
  });

  it('已删除计划拒绝成员修改与移除', async () => {
    const { store, plan, bind, members } = await setup();
    bind('m-owner');
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(members.update('p1', 'm-other', { displayName: '改名' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(members.remove('p1', 'm-other')).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = await store.members.findById('p1', 'm-other');
    expect(other?.displayName).toBe('参与乙');
    expect(other?.status).toBe('active');
  });

  it('已删除计划拒绝删除行程版本', async () => {
    const { store, plan, itinerary } = await setup();
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(itinerary.deleteVersion('p1', 'v2')).rejects.toMatchObject({ code: 'CONFLICT' });
    const v2 = await store.itinerary.findById('p1', 'v2');
    expect(v2?.deletedAt).toBeUndefined();
  });
});
