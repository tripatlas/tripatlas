import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type PrivateDraftStatus = 'pending' | 'adopted' | 'rejected' | 'discarded' | 'revoked';

interface WireDocument {
  id: string;
  planId: string;
  baseVersionId: string | null;
  versionNo: number;
  baseSyncSeq?: number;
  payload: string | null;
  issues: string | null;
  sourceChannel: string;
  status: PrivateDraftStatus;
  reply: string | null;
  aiReply: string | null;
  createdAt: string;
  updatedAt: string;
  writerId: string;
  expiresAt: string;
  adoptedVersionId: string | null;
  revokedReason: string | null;
}

interface WireRecord extends WireDocument {
  syncSeq: number;
}

const draftDocument = (overrides: Partial<WireDocument> = {}): WireDocument => ({
  id: 'draft_private_0001',
  planId: '',
  baseVersionId: null,
  versionNo: 0,
  payload: JSON.stringify({ title: '私有草稿行程' }),
  issues: null,
  sourceChannel: 'manual',
  status: 'pending',
  reply: null,
  aiReply: null,
  createdAt: '2026-05-01T08:00:00.000Z',
  updatedAt: '2026-05-01T08:00:00.000Z',
  writerId: 'device-a',
  expiresAt: '2026-05-31T08:00:00.000Z',
  adoptedVersionId: null,
  revokedReason: null,
  ...overrides,
});

describe('私有草稿同步（/api/sync/v1/private-drafts）', () => {
  let harness: Harness;
  let ownerToken: string;
  let participantToken: string;
  let planId: string;
  let participantMemberId: string;
  let ownerDeviceToken: string;
  let participantDeviceToken: string;

  const api = () => harness.request();

  const createDeviceToken = async (sessionToken: string): Promise<string> => {
    const created = await api()
      .post('/api/auth/device-credentials')
      .set(auth(sessionToken))
      .send({ label: '私有草稿测试设备' });
    expect(created.status).toBe(201);
    return String(created.body['token']);
  };

  const push = (token: string, drafts: WireDocument[]) =>
    api().post('/api/sync/v1/private-drafts/push').set(auth(token)).send({ drafts });

  const pull = (token: string, since: number, limit?: number) => {
    const query = limit === undefined ? `since=${since}` : `since=${since}&limit=${limit}`;
    return api().get(`/api/sync/v1/private-drafts/pull?${query}`).set(auth(token));
  };

  const findRecord = (body: Record<string, unknown>, id: string): WireRecord | undefined =>
    (body['drafts'] as WireRecord[] | undefined)?.find((item) => item.id === id);

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'private-drafts-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const participant = await registerUser(harness, 'private-drafts-member@example.com', 'password-123', '同行');
    participantToken = participant.token;
    const plan = await createPlan(harness, ownerToken, '私有草稿计划');
    planId = plan.planId;

    const invitation = await api()
      .post(`/api/plans/${planId}/members/invitations`)
      .set(auth(ownerToken))
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accepted = await api()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set(auth(participantToken))
      .send({ display_name: '同行' });
    expect([200, 201]).toContain(accepted.status);

    const members = await api().get(`/api/plans/${planId}/members`).set(auth(ownerToken));
    const participantMember = (members.body as { id: string; role: string }[]).find((m) => m.role === 'participant');
    participantMemberId = participantMember?.id ?? '';
    expect(participantMemberId).not.toBe('');

    ownerDeviceToken = await createDeviceToken(ownerToken);
    participantDeviceToken = await createDeviceToken(participantToken);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('未携带设备凭证时拒绝访问', async () => {
    const response = await api().get('/api/sync/v1/private-drafts/pull?since=0');
    expect(response.status).toBe(401);
  });

  it('push 写入后可按账号拉回，重复推送视为过期', async () => {
    const id = 'draft_private_push_0001';
    const first = await push(ownerDeviceToken, [draftDocument({ id, planId })]);
    expect(first.status).toBe(200);
    const firstResult = (
      first.body['results'] as { id: string; outcome: string; syncSeq?: number; updatedAt?: string }[]
    )[0];
    expect(firstResult).toMatchObject({ id, outcome: 'applied' });
    expect(typeof firstResult?.syncSeq).toBe('number');
    expect(typeof firstResult?.updatedAt).toBe('string');
    expect(firstResult?.updatedAt).not.toBe('2026-05-01T08:00:00.000Z');

    const repeated = await push(ownerDeviceToken, [draftDocument({ id, planId })]);
    expect((repeated.body['results'] as { outcome: string; syncSeq?: number; updatedAt?: string }[])[0]).toMatchObject({
      id,
      outcome: 'stale',
      syncSeq: firstResult?.syncSeq,
      updatedAt: firstResult?.updatedAt,
    });

    const pulled = await pull(ownerDeviceToken, 0);
    expect(pulled.status).toBe(200);
    expect(String(pulled.headers['cache-control'] ?? '')).toContain('private');
    const target = findRecord(pulled.body as Record<string, unknown>, id);
    expect(target).toMatchObject({
      id,
      planId,
      status: 'pending',
      writerId: 'device-a',
      sourceChannel: 'manual',
      updatedAt: firstResult?.updatedAt,
      syncSeq: firstResult?.syncSeq,
    });
  });

  it('同优先级按服务端序号乐观并发，客户端时间与 writerId 不决定新鲜度', async () => {
    const id = 'draft_private_lww_0001';
    const t1 = '2026-05-02T08:00:00.000Z';
    const tOld = '2026-05-02T09:00:00.000Z';
    const tClientOld = '2026-05-02T07:00:00.000Z';

    const first = await push(ownerDeviceToken, [
      draftDocument({ id, planId, updatedAt: t1, writerId: 'device-z', payload: JSON.stringify({ title: '第一版' }) }),
    ]);
    const firstResult = (
      first.body['results'] as { outcome: string; syncSeq?: number; updatedAt?: string }[]
    )[0];
    expect(firstResult?.outcome).toBe('applied');
    expect(typeof firstResult?.syncSeq).toBe('number');
    expect(typeof firstResult?.updatedAt).toBe('string');
    expect(firstResult?.updatedAt).not.toBe(t1);

    const withoutBaseline = await push(ownerDeviceToken, [
      draftDocument({ id, planId, updatedAt: tOld, writerId: 'device-z', payload: JSON.stringify({ title: '无基线' }) }),
    ]);
    expect(
      (withoutBaseline.body['results'] as { outcome: string; syncSeq?: number; updatedAt?: string }[])[0],
    ).toMatchObject({
      outcome: 'stale',
      syncSeq: firstResult?.syncSeq,
      updatedAt: firstResult?.updatedAt,
    });

    const second = await push(ownerDeviceToken, [
      draftDocument({
        id,
        planId,
        baseSyncSeq: firstResult?.syncSeq,
        updatedAt: tClientOld,
        writerId: 'device-a',
        payload: JSON.stringify({ title: '第二版' }),
      }),
    ]);
    const secondResult = (
      second.body['results'] as { outcome: string; syncSeq?: number; updatedAt?: string }[]
    )[0];
    expect(secondResult?.outcome).toBe('applied');
    expect(Number(secondResult?.syncSeq)).toBeGreaterThan(Number(firstResult?.syncSeq));
    expect(String(secondResult?.updatedAt) > String(firstResult?.updatedAt)).toBe(true);

    const staleOldBase = await push(ownerDeviceToken, [
      draftDocument({
        id,
        planId,
        baseSyncSeq: firstResult?.syncSeq,
        updatedAt: tOld,
        writerId: 'device-z',
        payload: JSON.stringify({ title: '旧基线并发' }),
      }),
    ]);
    expect(
      (staleOldBase.body['results'] as { outcome: string; syncSeq?: number; updatedAt?: string }[])[0],
    ).toMatchObject({
      outcome: 'stale',
      syncSeq: secondResult?.syncSeq,
      updatedAt: secondResult?.updatedAt,
    });

    const pulled = await pull(ownerDeviceToken, 0);
    const target = findRecord(pulled.body as Record<string, unknown>, id);
    expect(target?.updatedAt).toBe(secondResult?.updatedAt);
    expect(target?.writerId).toBe('device-a');
    expect(target?.payload).toBe(JSON.stringify({ title: '第二版' }));
    expect(target?.syncSeq).toBe(secondResult?.syncSeq);
  });

  it('采纳压过并发放弃，撤回压过采纳并清空正文', async () => {
    const id = 'draft_private_terminal_0001';
    const base = draftDocument({ id, planId, updatedAt: '2026-05-03T08:00:00.000Z', writerId: 'device-a' });
    expect(((await push(ownerDeviceToken, [base])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const adopted = {
      ...base,
      status: 'adopted' as const,
      updatedAt: '2026-05-03T09:00:00.000Z',
      adoptedVersionId: 'itin_adopted_0001',
    };
    expect(((await push(ownerDeviceToken, [adopted])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const discardedLater = draftDocument({
      id,
      planId,
      status: 'discarded',
      updatedAt: '2026-05-03T10:00:00.000Z',
      writerId: 'device-z',
    });
    expect(((await push(ownerDeviceToken, [discardedLater])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('stale');

    const revokedLater = draftDocument({
      id,
      planId,
      status: 'revoked',
      revokedReason: 'member_left',
      payload: null,
      updatedAt: '2026-05-03T11:00:00.000Z',
      writerId: 'device-z',
    });
    expect(((await push(ownerDeviceToken, [revokedLater])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const pulled = await pull(ownerDeviceToken, 0);
    const target = findRecord(pulled.body as Record<string, unknown>, id);
    expect(target).toMatchObject({
      status: 'revoked',
      revokedReason: 'member_left',
      payload: null,
      adoptedVersionId: null,
    });
  });

  it('同 id 他人不可覆盖，非成员不能推送', async () => {
    const id = 'draft_private_owner_only_0001';
    expect(((await push(ownerDeviceToken, [draftDocument({ id, planId })])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const hijack = await push(participantDeviceToken, [
      draftDocument({ id, planId, updatedAt: '2026-05-04T00:00:00.000Z', writerId: 'device-z' }),
    ]);
    expect((hijack.body['results'] as { outcome: string; code?: string }[])[0]).toMatchObject({
      id,
      outcome: 'rejected',
      code: 'forbidden',
    });

    const participantPulled = await pull(participantDeviceToken, 0, 500);
    expect(findRecord(participantPulled.body as Record<string, unknown>, id)).toBeUndefined();

    const outsider = await registerUser(harness, 'private-drafts-outsider@example.com', 'password-123', '局外人');
    const outsiderDeviceToken = await createDeviceToken(outsider.token);
    const outsiderPush = await push(outsiderDeviceToken, [draftDocument({ id: 'draft_private_outsider_0001', planId })]);
    expect((outsiderPush.body['results'] as { outcome: string; code?: string }[])[0]).toMatchObject({
      outcome: 'rejected',
      code: 'plan_unavailable',
    });
  });

  it('pull 按游标分页并返回 hasMore', async () => {
    await push(participantDeviceToken, [
      draftDocument({ id: 'draft_private_page_0001', planId, writerId: 'device-p' }),
      draftDocument({ id: 'draft_private_page_0002', planId, writerId: 'device-p' }),
      draftDocument({ id: 'draft_private_page_0003', planId, writerId: 'device-p' }),
    ]);

    const page1 = await pull(participantDeviceToken, 0, 2);
    expect(page1.status).toBe(200);
    expect(page1.body['hasMore']).toBe(true);
    expect((page1.body['drafts'] as unknown[]).length).toBe(2);
    const cursor = Number(page1.body['nextCursor']);
    expect(cursor).toBeGreaterThan(0);

    const page2 = await pull(participantDeviceToken, cursor, 2);
    expect(page2.body['hasMore']).toBe(false);
    expect((page2.body['drafts'] as unknown[]).length).toBe(1);
    const tail = await pull(participantDeviceToken, Number(page2.body['nextCursor']), 100);
    expect(tail.body['drafts']).toEqual([]);
  });

  it('计划彻底删除后草稿转为撤回墓碑，成员草稿不阻塞 owner 删除', async () => {
    const purgedPlan = await createPlan(harness, ownerToken, '待清除私有草稿计划');
    const invitation = await api()
      .post(`/api/plans/${purgedPlan.planId}/members/invitations`)
      .set(auth(ownerToken))
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accepted = await api()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set(auth(participantToken))
      .send({ display_name: '同行' });
    expect([200, 201]).toContain(accepted.status);

    const ownerDraftId = 'draft_private_purged_owner_0001';
    const memberDraftId = 'draft_private_purged_member_0001';
    expect(((await push(ownerDeviceToken, [draftDocument({ id: ownerDraftId, planId: purgedPlan.planId })])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');
    expect(((await push(participantDeviceToken, [draftDocument({ id: memberDraftId, planId: purgedPlan.planId, writerId: 'device-p' })])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const purge = await api()
      .post(`/api/plans/${purgedPlan.planId}/purge`)
      .set(auth(ownerToken))
      .send({ confirm_plan_id: purgedPlan.planId });
    expect(purge.status).toBe(200);

    const ownerPulled = await pull(ownerDeviceToken, 0, 500);
    expect(findRecord(ownerPulled.body as Record<string, unknown>, ownerDraftId)).toMatchObject({
      status: 'revoked',
      revokedReason: 'plan_purged',
      payload: null,
    });
    const memberPulled = await pull(participantDeviceToken, 0, 500);
    expect(findRecord(memberPulled.body as Record<string, unknown>, memberDraftId)).toMatchObject({
      status: 'revoked',
      revokedReason: 'plan_purged',
      payload: null,
    });
  });

  it('成员被移除后其草稿转为撤回墓碑且不能再推送', async () => {
    const memberDraftId = 'draft_private_member_removed_0001';
    expect(((await push(participantDeviceToken, [draftDocument({ id: memberDraftId, planId, writerId: 'device-p' })])).body['results'] as { outcome: string }[])[0]?.outcome).toBe('applied');

    const remove = await api()
      .delete(`/api/plans/${planId}/members/${participantMemberId}?confirm=true`)
      .set(auth(ownerToken));
    expect([200, 204]).toContain(remove.status);

    const pulled = await pull(participantDeviceToken, 0, 500);
    expect(findRecord(pulled.body as Record<string, unknown>, memberDraftId)).toMatchObject({
      status: 'revoked',
      revokedReason: 'member_removed',
      payload: null,
    });

    const afterRemoval = await push(participantDeviceToken, [
      draftDocument({ id: 'draft_private_after_removal_0001', planId, writerId: 'device-p' }),
    ]);
    expect((afterRemoval.body['results'] as { outcome: string; code?: string }[])[0]).toMatchObject({
      outcome: 'rejected',
      code: 'plan_unavailable',
    });
  });
});
