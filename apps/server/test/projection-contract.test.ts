import { afterEach, describe, expect, it } from 'vitest';

import { createHarness, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function makeHarness(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

describe('server projection contract (TODO 4.2)', () => {
  it('derives search_text from full plan fields on create and on every searchable patch', async () => {
    const harness = await makeHarness();
    const owner = await registerUser(harness, 'search@example.com', 'password-123', '搜索用户');

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: ' 云南  七日 ',
        origin: ' 昆明 ',
        destinations: ['西双版纳', ' 腾冲 '],
        notes: '带伞',
      });
    expect(created.status).toBe(201);
    const planId = String(created.body['id']);

    const readSearch = async (): Promise<string> => {
      const { rows } = await harness.db.query<{ search_text: string }>(
        'SELECT search_text FROM plans WHERE id = ?',
        [planId],
      );
      return rows[0]?.search_text ?? '';
    };

    expect(await readSearch()).toBe('云南 七日 昆明 西双版纳 腾冲 带伞');

    // 只改 notes（不改 name）：旧实现不会重算 search_text，这里必须完整重算。
    const patchNotes = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ notes: '雪山   徒步' });
    expect(patchNotes.status).toBe(200);
    expect(await readSearch()).toBe('云南 七日 昆明 西双版纳 腾冲 雪山 徒步');

    // 只改 origin：必须保留 title / destinations / notes。
    const patchOrigin = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ origin: '丽江' });
    expect(patchOrigin.status).toBe(200);
    expect(await readSearch()).toBe('云南 七日 丽江 西双版纳 腾冲 雪山 徒步');

    // 只改 destinations：保留其他字段并替换目的地词项。
    const patchDestinations = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ destinations: ['大理', '香格里拉'] });
    expect(patchDestinations.status).toBe(200);
    expect(await readSearch()).toBe('云南 七日 丽江 大理 香格里拉 雪山 徒步');

    // 改 name 并清空 notes。
    const patchTitle = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '滇西北', notes: null });
    expect(patchTitle.status).toBe(200);
    expect(await readSearch()).toBe('滇西北 丽江 大理 香格里拉');
  });

  it('derives public_roster_json through the shared roster rule on creation and member changes', async () => {
    const harness = await makeHarness();
    const owner = await registerUser(harness, 'roster-owner@example.com', 'password-123', '甲owner');
    const member = await registerUser(harness, 'roster-member@example.com', 'password-123', '乙member');

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '花名册计划' });
    const planId = String(created.body['id']);

    const readRoster = async (): Promise<unknown> => {
      const { rows } = await harness.db.query<{ public_roster_json: string }>(
        'SELECT public_roster_json FROM plans WHERE id = ?',
        [planId],
      );
      return JSON.parse(rows[0]?.public_roster_json ?? '[]') as unknown;
    };
    expect(await readRoster()).toEqual([{ display_name: '甲owner' }]);

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accept = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ display_name: '乙member' });
    expect(accept.status).toBe(200);

    // 花名册固定为 {display_name} 且按 seq 排序；成员资料变化/移除后重新派生。
    expect(await readRoster()).toEqual([{ display_name: '甲owner' }, { display_name: '乙member' }]);
    const memberId = String(accept.body['id']);
    const remove = await harness
      .request()
      .delete(`/api/plans/${planId}/members/${memberId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(remove.status).toBe(204);
    expect(await readRoster()).toEqual([{ display_name: '甲owner' }]);
  });

  it('invalidates public share cache when plan profile or member roster changes even if version id is unchanged', async () => {
    const harness = await makeHarness();
    const owner = await registerUser(harness, 'cache-owner@example.com', 'password-123', '缓存owner');
    const second = await registerUser(harness, 'cache-second@example.com', 'password-123', '新成员昵称');

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '缓存计划A', destinations: ['杭州'] });
    expect(created.status).toBe(201);
    const planId = String(created.body['id']);

    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ show_members: true });
    expect(link.status).toBe(201);
    const token = String(link.body['token']);

    const first = await harness.request().get(`/api/public/plans/${token}`);
    expect(first.status).toBe(200);
    const firstPublic = first.body['plan_public'] as {
      title: string;
      members?: { display_name: string }[];
    };
    expect(firstPublic.title).toBe('缓存计划A');
    expect(firstPublic.members?.map((item) => item.display_name)).toEqual(['缓存owner']);

    // 资料变化：版本 ID 仍为 none，但名称必须立即更新（旧缓存键只含版本 ID，会返回 A）。
    const patched = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '缓存计划B' });
    expect(patched.status).toBe(200);
    const afterProfile = await harness.request().get(`/api/public/plans/${token}`);
    expect(afterProfile.status).toBe(200);
    expect((afterProfile.body['plan_public'] as { title: string }).title).toBe('缓存计划B');

    // 花名册变化：接受邀请后公开页展示新成员，不得命中旧缓存。
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accept = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${second.token}`)
      .send({ display_name: '新成员昵称' });
    expect(accept.status).toBe(200);

    const afterRoster = await harness.request().get(`/api/public/plans/${token}`);
    expect(afterRoster.status).toBe(200);
    const roster = ((afterRoster.body['plan_public'] as { members?: { display_name: string }[] }).members ?? [])
      .map((item) => item.display_name);
    expect(roster).toEqual(['缓存owner', '新成员昵称']);
  });
});
