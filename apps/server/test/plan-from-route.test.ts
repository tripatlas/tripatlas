import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('POST /api/plans/from-route', () => {
  let harness: Harness;
  let ownerToken: string;
  let otherToken: string;

  const postRoute = (token: string) => harness.request().post('/api/plans/from-route').set(auth(token));
  const body = (key: string) => ({
    title: ' 周末路线 ', date_from: '2028-02-29', trip: buildTripV1('出游', { days: 2 }), client_mutation_id: key,
  });
  async function creationRowCounts() {
    const result = await harness.db.query(`SELECT
      (SELECT COUNT(*) FROM plans) AS plans,
      (SELECT COUNT(*) FROM plan_members) AS members,
      (SELECT COUNT(*) FROM plan_member_accounts) AS member_accounts,
      (SELECT COUNT(*) FROM itinerary_versions) AS versions,
      (SELECT COUNT(*) FROM online_write_receipts) AS write_receipts`);
    return result.rows[0];
  }

  beforeAll(async () => {
    harness = await createHarness();
    ownerToken = (await registerUser(harness, 'route-creator@example.com')).token;
    otherToken = (await registerUser(harness, 'route-other@example.com')).token;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('仅从独立行程创建计划与生效 v1，清除非白名单内容且不带入关系', async () => {
    const { planId: sourceId, ownerMemberId } = await createPlan(harness, otherToken, '另一账号的计划');
    const api = harness.request();
    const input = body('route-create');
    const source = await api.post(`/api/plans/${sourceId}/itinerary/versions`).set(auth(otherToken))
      .send({ payload: input.trip }).expect(201);
    await api.post(`/api/plans/${sourceId}/share-links`).set(auth(otherToken)).send({ mode: 'frozen' }).expect(201);
    await api.post(`/api/plans/${sourceId}/expenses`).set(auth(otherToken)).send({
      occurred_on: '2028-02-29', category: '餐饮', payment_method: '现金', payer_id: ownerMemberId,
      amount: 1000, unit_basis: 'per_person', split_mode: 'equal', participants: [ownerMemberId],
    }).expect(201);
    const trip = {
      ...input.trip,
      source_plan_id: sourceId,
      source_version_id: source.body['id'],
      collaborators: [ownerMemberId],
      summary: ['仅原计划可见'],
      places: { ...input.trip.places, sight: { ...input.trip.places['sight'], hidden_attachment: 'attachment-secret' } },
      days: input.trip.days.map((day) => ({ ...day, note: '私有日记', steps: day.steps.map((step) => ({
        ...step, id: `src-${step.id}`, expense_id: 'expense-secret',
      })) })),
    };
    const created = await postRoute(ownerToken).send({ ...input, trip }).expect(201);
    expect(created.body).toMatchObject({
      name: '周末路线', origin: '上海', start_date: '2028-02-29', end_date: '2028-03-01', days: 2, headcount: 1,
      member_count: 1, my_role: 'owner', sync_bound: false,
    });
    const newId = created.body['id'];
    const versionId = created.body['active_version_id'];
    expect(newId).not.toBe(sourceId);
    expect(versionId).not.toBe(source.body['id']);
    const itinerary = await api.get(`/api/plans/${newId}/itinerary`).set(auth(ownerToken)).expect(200);
    expect(itinerary.body['versions']).toHaveLength(1);
    expect(itinerary.body['active']).toMatchObject({ id: versionId, version_no: 1, is_active: true, derived_from_version_id: null });
    expect(itinerary.body['trip']).toMatchObject({ title: '周末路线', days: [
      { steps: [{ do: '游览西湖', move: { cost: { low: 73, high: 100 } } }] },
      { steps: [{ do: '返程' }] },
    ] });
    const stored = await harness.db.query<{ data_json: string }>('SELECT data_json FROM itinerary_versions WHERE id = ?', [versionId]);
    const storedTrip = stored.rows[0]?.data_json;
    expect(storedTrip).toBeTruthy();
    for (const forbidden of [sourceId, source.body['id'], ownerMemberId, '仅原计划可见', '私有日记', 'attachment-secret', 'expense-secret', 'src-d1-1']) {
      expect(storedTrip).not.toContain(forbidden);
    }
    const expenses = await api.get(`/api/plans/${newId}/expenses`).set(auth(ownerToken)).expect(200);
    expect(expenses.body).toEqual([]);
    const shares = await api.get(`/api/plans/${newId}/share-links`).set(auth(ownerToken)).expect(200);
    expect(shares.body).toEqual([]);
    await api.get(`/api/plans/${newId}`).set(auth(otherToken)).expect(403);
  });

  it('拒绝未登录与无效输入，且失败不留下计划、成员、版本或回执', async () => {
    const api = harness.request();
    const input = body('route-invalid');
    await api.post('/api/plans/from-route').send(input).expect(401);
    const before = await creationRowCounts();
    const badReference = buildTripV1('有坏引用');
    badReference.days[0]!.steps[0]!.place = 'nonexistent';
    const cases = [
      { ...input, title: '  ' },
      { ...input, date_from: '2027-02-29' },
      { ...input, date_from: '9999-12-31' },
      { ...input, trip: { ...input.trip, v: 2 } },
      { ...input, trip: { ...input.trip, days: [] } },
      { ...input, trip: badReference },
      { ...input, source_plan_id: 'plan_someone_else' },
      { ...input, client_mutation_id: '' },
    ];
    for (const invalid of cases) {
      const response = await postRoute(ownerToken).send(invalid).expect(400);
      expect(response.body['error']['code']).toBe('VALIDATION_FAILED');
    }
    expect(await creationRowCounts()).toEqual(before);
    await postRoute(ownerToken).send(input).expect(201);
  });

  it('同账号同请求并发或重放不重复创建，同键的其他请求或账号不能取得原计划', async () => {
    const input = { ...body('route-replayed'), title: '幂等路线' };
    const [first, second] = await Promise.all([
      postRoute(ownerToken).send(input).expect(201),
      postRoute(ownerToken).send({ ...input, trip: { days: input.trip.days, places: input.trip.places, title: input.trip.title, v: 1 } }).expect(201),
    ]);
    expect(first.body['id']).toBe(second.body['id']);
    expect(first.body['active_version_id']).toBe(second.body['active_version_id']);
    const changed = await postRoute(ownerToken).send({ ...input, trip: buildTripV1('另一条路线') }).expect(409);
    expect(changed.body['error']['details']).toEqual({ reason: 'idempotency_key_reused' });
    const other = await postRoute(otherToken).send(input).expect(409);
    expect(other.body['error']['details']).toEqual({ reason: 'idempotency_key_owned_by_another_user' });
    const replay = await postRoute(ownerToken).send(input).expect(201);
    expect(replay.body['id']).toBe(first.body['id']);
    const list = await harness.request().get('/api/plans').set(auth(ownerToken)).expect(200);
    expect(list.body.filter((plan: { name: string }) => plan.name === input.title)).toEqual([
      expect.objectContaining({ id: first.body['id'], active_version_id: first.body['active_version_id'], itinerary_version_count: 1 }),
    ]);
  });

  it('个人库基线包含首版；首版写入异常时计划、成员和回执一并回滚', async () => {
    const api = harness.request();
    const device = await api.post('/api/auth/device-credentials').set(auth(ownerToken)).send({ label: '路线入库测试' }).expect(201);
    const deviceAuth = auth(String(device.body['token']));
    const begin = await api.post('/api/sync/v1/bind/begin').set(deviceAuth)
      .send({ manifest_hash: 'route-enroll' }).expect(201);
    const binding = { binding_session_id: begin.body['binding_session_id'], preview_token: begin.body['preview_token'], manifest_hash: 'route-enroll' };
    const preview = await api.post('/api/sync/v1/bind/preview').set(deviceAuth).send({ ...binding, local_plans: {} }).expect(200);
    await api.post('/api/sync/v1/bind/confirm').set(deviceAuth).send({ ...binding, preview_hash: preview.body['preview_hash'] }).expect(200);

    const input = { ...body('route-rollback'), title: '检验原子新建' };
    const before = await creationRowCounts();
    await harness.db.exec(`CREATE TRIGGER test_fail_route_version BEFORE INSERT ON itinerary_versions
      WHEN (SELECT name FROM plans WHERE id = NEW.plan_id) = '检验原子新建'
      BEGIN SELECT RAISE(ABORT, 'test version write failure'); END`);
    try {
      await postRoute(ownerToken).send(input).expect(500);
      expect(await creationRowCounts()).toEqual(before);
    } finally {
      await harness.db.exec('DROP TRIGGER test_fail_route_version');
    }
    const created = await postRoute(ownerToken).send(input).expect(201);
    expect(created.body).toMatchObject({ sync_bound: true, active_version_id: expect.any(String) });
    const baseline = await api.get(`/api/plans/${created.body['id']}/sync-commands/baseline`).set(auth(ownerToken)).expect(200);
    expect(baseline.body['tokens'][`itineraryVersion/${created.body['active_version_id']}/content`]).toEqual(expect.any(String));
  });
});
