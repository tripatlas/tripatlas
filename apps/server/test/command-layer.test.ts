/**
 * 绑定计划命令层：基线校验、命令事务、幂等回执、冲突解决与旧表投影。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  applyOp,
  authorOp,
  listConflicts,
  planRegisterPath,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import { nowIso } from '../src/lib/ids.js';
import { SyncLibraryRepository } from '../src/modules/syncLibrary/repository.js';
import { materializeServerPlanProjection } from '../src/modules/syncLibrary/projectionMaterializer.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildBoundPayload as buildPayload, seedBoundPlan } from './helpers/boundPlan.js';

async function getPlanRevision(harness: Harness, token: string, planId: string): Promise<number> {
  const response = await harness
    .request()
    .get(`/api/plans/${planId}`)
    .set('Authorization', `Bearer ${token}`);
  expect(response.status).toBe(200);
  return Number(response.body['revision']);
}

describe('绑定计划命令层', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'commands@example.com', 'password-123', '命令层用户');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('旧版草稿请求不能绕过并发改期，最新基线也不能静默解决日期冲突', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '草稿并发改期');
    const { libraryId } = await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    const auth = `Bearer ${ownerToken}`;
    const url = `/api/plans/${planId}/sync-commands`;
    const draft = await harness.request().post(`/api/plans/${planId}/drafts`).set('Authorization', auth)
      .send({ trip: buildPayload('草稿首版'), source_channel: 'manual' }).expect(201);
    const initial = await harness.request().get(`${url}/baseline`).set('Authorization', auth).expect(200);
    const submit = (revision: number, tokens: Record<string, string>) => harness.request().post(url)
      .set('Authorization', auth).send({
        command: 'draft.adopt', base_revision_id: String(revision), base_tokens: tokens,
        payload: { draft_id: draft.body.id, expected_active_version_id: null },
      });
    await harness.db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const row = await repo.findState(libraryId);
      if (!row) throw new Error('missing state');
      const state = JSON.parse(row.state_json) as MergeState;
      const remote = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId, planId, replicaId: 'remote:dates', replicaSeq: 1, actorMemberId: ownerMemberId,
        writes: [{ register: planRegisterPath('dates'), value: { from: '2031-05-01', to: '2031-05-04' } }],
        knowledge: { frontier: {}, sparse: [] }, maxLamport: state.maxLamport,
      });
      expect(applyOp(state, remote).status).toBe('applied');
      expect(projectPlan(state, planId).registers['plan/dates']?.status).toBe('conflict');
      await repo.upsertState({ libraryId, epoch: row.epoch, librarySeq: row.library_seq, stateJson: JSON.stringify(state), now: nowIso() });
    });
    const stale = await submit(initial.body.revision, { 'plan/activeVersionId': initial.body.tokens['plan/activeVersionId'] });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe('baseline_stale');
    const latest = await harness.request().get(`${url}/baseline`).set('Authorization', auth).expect(200);
    const blocked = await submit(latest.body.revision, latest.body.tokens);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.reason).toBe('plan_dates_conflict');
    const after = await harness.request().get(`${url}/baseline`).set('Authorization', auth).expect(200);
    expect(after.body).toEqual(latest.body);
    const pending = await harness.request().get(`/api/drafts/${draft.body.id}`).set('Authorization', auth).expect(200);
    expect(pending.body.status).toBe('pending');
  });

  it('缺少或过期基线被拒绝，命令单事务写入并投影旧表，幂等回执不重复落操作', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '基线校验计划');
    const seeded = await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    const revision = await getPlanRevision(harness, ownerToken, planId);

    const missing = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'plan.update', payload: { origin: '丽江' } });
    expect(missing.status).toBe(400);
    expect(missing.body['error']['code']).toBe('BASELINE_REQUIRED');
    expect(missing.body['error']['details']['current_revision']).toBe(revision);

    const stale = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'plan.update', payload: { origin: '丽江' }, base_revision_id: '1' });
    expect(stale.status).toBe(409);
    expect(stale.body['error']['code']).toBe('CONFLICT');
    expect(stale.body['error']['details']['reason']).toBe('baseline_stale');
    expect(stale.body['error']['details']['current_revision']).toBe(revision);

    const update = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'cmd-update-1')
      .send({
        command: 'plan.update',
        base_revision_id: String(revision),
        payload: {
          title: '更新后的标题',
          origin: '丽江',
          destinations: ['玉龙雪山', '泸沽湖'],
          notes: '新的备注内容',
          accommodation_standard: '舒适型',
        },
      });
    expect(update.status).toBe(200);
    expect(String(update.body['plan_id'])).toBe(planId);
    expect(String(update.body['library_id'])).toBe(seeded.libraryId);
    expect(Number(update.body['library_seq'])).toBe(seeded.lastSeq + 1);
    expect(update.body['updated_registers']).toContain('plan/title');
    const opId = String(update.body['op_id']);
    expect(opId.length).toBeGreaterThan(0);

    const plan = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(plan.status).toBe(200);
    expect(plan.body['name']).toBe('更新后的标题');
    expect(plan.body['origin']).toBe('丽江');
    expect(plan.body['notes']).toBe('新的备注内容');
    expect(plan.body['revision']).not.toBe(revision);

    // 相同幂等键重放：即便基线已过期也直接返回原回执，不新增操作日志。
    const replay = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'cmd-update-1')
      .send({
        command: 'plan.update',
        base_revision_id: String(revision),
        payload: { origin: '另一值' },
      });
    expect(replay.status).toBe(200);
    expect(replay.body['op_id']).toBe(opId);
    expect(replay.body['library_seq']).toBe(update.body['library_seq']);

    const ops = await harness.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ?',
      [planId],
    );
    expect(Number(ops.rows[0]?.count)).toBe(seeded.baselineOps + 1);

    // 同一幂等键用于不同命令：拒绝。
    const conflict = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'cmd-update-1')
      .send({ command: 'plan.delete', base_revision_id: String(plan.body['revision']) });
    expect(conflict.status).toBe(409);
    expect(conflict.body['error']['details']['reason']).toBe('idempotency_key_conflict');

    const audit = await harness.db.query<{ action: string; after_snapshot: string; target_id: string }>(
      "SELECT action, after_snapshot, target_id FROM audit_log WHERE action = 'plan.command.apply' AND target_id = ?",
      [planId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.target_id).toBe(planId);
    const after = String(audit.rows[0]?.after_snapshot ?? '');
    expect(after).toContain(opId);
    expect(after).not.toContain('丽江');
    expect(after).not.toContain('新的备注内容');
    expect(after).not.toContain('玉龙雪山');
  });

  it('匿名成员与版本命令经过命令层并更新成员/版本/指针', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '成员版本计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    let revision = await getPlanRevision(harness, ownerToken, planId);

    const added = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'member.add',
        base_revision_id: String(revision),
        payload: { display_name: '同行者', role: 'participant' },
      });
    expect(added.status).toBe(200);
    const memberId = String(added.body['member_id']);
    expect(memberId.length).toBeGreaterThan(0);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const members = await harness
      .request()
      .get(`/api/plans/${planId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(members.status).toBe(200);
    const list = members.body as Array<{ id: string; display_name?: string; role: string }>;
    expect(list.some((member) => member.id === memberId && member.role === 'participant')).toBe(true);

    const staleUpdate = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'member.update',
        base_revision_id: String(added.body['library_seq']),
        payload: { member_id: memberId, display_name: '改名同行者' },
      });
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.body['error']['details']['reason']).toBe('baseline_stale');

    const updated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'member.update',
        base_revision_id: String(revision),
        payload: { member_id: memberId, display_name: '改名同行者', seq: 5 },
      });
    expect(updated.status).toBe(200);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(revision),
        payload: {
          payload: buildPayload('第一版行程'),
          expected_active_version_id: null,
          base_version_id: null,
          source: 'manual',
          import_level: 'L0',
        },
      });
    expect(created.status).toBe(200);
    const version1 = String(created.body['version_id']);
    expect(String(created.body['active_version_id'])).toBe(version1);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const activeMismatch = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(revision),
        payload: {
          payload: buildPayload('不应创建'),
          expected_active_version_id: null,
          import_level: 'L0',
        },
      });
    expect(activeMismatch.status).toBe(409);
    expect(activeMismatch.body['error']['details']['reason']).toBe('active_version_mismatch');

    const phases = [
      { id: 'ph-1', name: '大理阶段', city: '大理', start_day_no: 1, end_day_no: 2, source: 'manual' },
    ];
    const withPhases = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.set_phases',
        base_revision_id: String(revision),
        payload: { phases, base_version_id: version1, expected_active_version_id: version1 },
      });
    expect(withPhases.status).toBe(200);
    const version2 = String(withPhases.body['version_id']);
    expect(version2).not.toBe(version1);
    expect(String(withPhases.body['active_version_id'])).toBe(version2);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const v1Detail = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${version1}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(v1Detail.status).toBe(200);

    const activated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.activate',
        base_revision_id: String(revision),
        payload: { version_id: version1, expected_active_version_id: version2 },
      });
    expect(activated.status).toBe(200);
    expect(String(activated.body['active_version_id'])).toBe(version1);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const deleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.delete',
        base_revision_id: String(revision),
        payload: { version_id: version1 },
      });
    expect(deleted.status).toBe(200);
    // 删除当前生效版本后回退到剩余最新版本（version_no 更大的派生版本）。
    expect(String(deleted.body['active_version_id'])).toBe(version2);
    revision = await getPlanRevision(harness, ownerToken, planId);

    const removed = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'member.remove',
        base_revision_id: String(revision),
        payload: { member_id: memberId },
      });
    expect(removed.status).toBe(200);
    const left = await harness.db.query<{ status: string }>(
      'SELECT status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, memberId],
    );
    expect(left.rows[0]?.status).toBe('left');

    const ownerRemoval = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'member.remove',
        base_revision_id: String(await getPlanRevision(harness, ownerToken, planId)),
        payload: { member_id: ownerMemberId },
      });
    expect(ownerRemoval.status).toBe(409);
  });

  it('费用命令写入修订寄存器并投影到旧 expenses 表，支持幂等重试', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '费用命令计划');
    const { libraryId, baselineOps } = await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    let revision = await getPlanRevision(harness, ownerToken, planId);

    const createBody = {
      command: 'expense.create',
      base_revision_id: String(revision),
      payload: {
        occurred_on: '2031-05-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: ownerMemberId,
        amount: 12000,
        unit_basis: 'per_item',
        split_mode: 'equal',
        participants: [ownerMemberId],
        note: '午餐',
      },
    };
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'exp-create-1')
      .send(createBody);
    expect(created.status).toBe(200);
    const expenseId = String(created.body['expense_id']);
    const initialExpense = {
      occurredOn: '2031-05-01',
      phaseId: null,
      phaseAuto: true,
      category: '餐饮',
      paymentMethod: '现金',
      payerId: ownerMemberId,
      amountCents: 12000,
      amountCnyCents: 12000,
      currency: 'CNY',
      fxRate: null,
      unitBasis: 'per_item',
      unitPriceCents: null,
      quantity: null,
      splitMode: 'equal',
      participants: [ownerMemberId],
      shares: { [ownerMemberId]: 12000 },
      note: '午餐',
      attachmentIds: [],
      relatedExpenseId: null,
      budgetItemId: null,
      nodeKey: null,
      createdAt: expect.any(String),
    };
    expect(created.body['expense']).toEqual(initialExpense);
    const row = await harness.db.query<Record<string, unknown>>('SELECT * FROM expenses WHERE id = ?', [expenseId]);
    expect(row.rows.length).toBe(1);
    expect(Number(row.rows[0]?.['amount'])).toBe(12000);
    expect(Number(row.rows[0]?.['amount_cny'])).toBe(12000);
    expect(String(row.rows[0]?.['note'])).toBe('午餐');
    expect(JSON.parse(String(row.rows[0]?.['shares_json']))).toEqual({ [ownerMemberId]: 12000 });

    const replay = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'exp-create-1')
      .send(createBody);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(created.body);

    revision = await getPlanRevision(harness, ownerToken, planId);
    const updated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.update',
        base_revision_id: String(revision),
        payload: { expense_id: expenseId, amount: 20000, note: '晚餐', split_mode: 'equal' },
      });
    expect(updated.status).toBe(200);
    const editedExpense = {
      ...initialExpense,
      amountCents: 20000,
      amountCnyCents: 20000,
      shares: { [ownerMemberId]: 20000 },
      note: '晚餐',
      createdAt: created.body['expense']['createdAt'],
    };
    expect(updated.body).toMatchObject({ expense_id: expenseId, expense: editedExpense });
    const updatedRow = await harness.db.query<Record<string, unknown>>('SELECT * FROM expenses WHERE id = ?', [
      expenseId,
    ]);
    expect(Number(updatedRow.rows[0]?.['amount'])).toBe(20000);
    expect(String(updatedRow.rows[0]?.['note'])).toBe('晚餐');
    expect(JSON.parse(String(updatedRow.rows[0]?.['shares_json']))).toEqual({ [ownerMemberId]: 20000 });

    revision = await getPlanRevision(harness, ownerToken, planId);
    const deleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.delete',
        base_revision_id: String(revision),
        payload: { expense_id: expenseId },
      });
    expect(deleted.status).toBe(200);
    const deletedRow = await harness.db.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(deletedRow.rows[0]?.deleted_at).not.toBeNull();
    expect(deleted.body).toMatchObject({ expense_id: expenseId, deleted: true, deleted_at: deletedRow.rows[0]?.deleted_at });
    revision = await getPlanRevision(harness, ownerToken, planId);

    const updateWhileDeleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'expense.update', base_revision_id: String(revision), payload: { expense_id: expenseId, note: null } });
    expect(updateWhileDeleted.status).toBe(409);
    expect(updateWhileDeleted.body['error']).toMatchObject({ code: 'CONFLICT', details: { reason: 'expense_deleted' } });

    const restored = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.restore',
        base_revision_id: String(revision),
        payload: { expense_id: expenseId },
      });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ expense_id: expenseId, deleted: false, deleted_at: null });
    const restoredRow = await harness.db.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(restoredRow.rows[0]?.deleted_at).toBeNull();

    const missingBaseline = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'expense.delete', payload: { expense_id: expenseId } });
    expect(missingBaseline.status).toBe(400);
    expect(missingBaseline.body['error']['code']).toBe('BASELINE_REQUIRED');

    const ops = await new SyncLibraryRepository(harness.db).listOpsForPlan(libraryId, planId);
    const writes = ops.slice(baselineOps).map((row) => (JSON.parse(row.payload_json) as SyncOp).writes);
    const lifecycle = `expense/${expenseId}/lifecycle`;
    const revisionRegister = `expense/${expenseId}/revision`;
    expect(writes).toEqual([
      [
        { register: lifecycle, value: { deleted: false, deletedAt: null } },
        { register: revisionRegister, value: initialExpense },
      ],
      [{ register: revisionRegister, value: editedExpense }],
      [{ register: lifecycle, value: { deleted: true, deletedAt: deletedRow.rows[0]?.deleted_at } }],
      [{ register: lifecycle, value: { deleted: false, deletedAt: null } }],
    ]);
  });

  it('多币种费用命令按人民币金额生成份额，拒绝不一致的 amount_cny', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '多币种费用命令计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    let revision = await getPlanRevision(harness, ownerToken, planId);
    const payload = {
      occurred_on: '2031-05-02',
      category: '餐饮',
      payment_method: '现金',
      payer_id: ownerMemberId,
      amount: 10000,
      currency: ' usd ',
      fx_rate: 7.2,
      unit_basis: 'per_group',
      quantity: 1.25,
      split_mode: 'equal',
      participants: [ownerMemberId],
      note: ' 午餐 ',
    };

    const forged = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.create',
        base_revision_id: String(revision),
        payload: { ...payload, amount_cny: 1 },
      });
    expect(forged.status).toBe(400);
    expect(JSON.stringify(forged.body)).toContain('amount_cny');

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'expense.create', base_revision_id: String(revision), payload });
    expect(created.status).toBe(200);
    expect(created.body['expense']).toMatchObject({ currency: 'USD', fxRate: '7.2', quantity: '1.25', note: '午餐' });
    const expenseId = String(created.body['expense_id']);
    let row = await harness.db.query<Record<string, unknown>>(
      'SELECT amount, amount_cny, shares_json, currency FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(Number(row.rows[0]?.['amount'])).toBe(10000);
    expect(Number(row.rows[0]?.['amount_cny'])).toBe(72000);
    expect(String(row.rows[0]?.['currency'])).toBe('USD');
    expect(JSON.parse(String(row.rows[0]?.['shares_json']))).toEqual({ [ownerMemberId]: 72000 });

    revision = await getPlanRevision(harness, ownerToken, planId);
    const updated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.update',
        base_revision_id: String(revision),
        payload: { expense_id: expenseId, fx_rate: 7, note: null },
      });
    expect(updated.status).toBe(200);
    expect(updated.body['expense']).toMatchObject({ currency: 'USD', fxRate: '7', quantity: '1.25', note: null });
    row = await harness.db.query<Record<string, unknown>>(
      'SELECT amount_cny, shares_json FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(Number(row.rows[0]?.['amount_cny'])).toBe(70000);
    expect(JSON.parse(String(row.rows[0]?.['shares_json']))).toEqual({ [ownerMemberId]: 70000 });

    revision = await getPlanRevision(harness, ownerToken, planId);
    const cny = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.create',
        base_revision_id: String(revision),
        payload: { ...payload, amount: 8000, currency: 'CNY' },
      });
    expect(cny.status).toBe(200);
    const cnyRow = await harness.db.query<Record<string, unknown>>(
      'SELECT amount_cny, shares_json, fx_rate FROM expenses WHERE id = ?',
      [String(cny.body['expense_id'])],
    );
    expect(cnyRow.rows[0]?.['fx_rate']).toBeNull();
    expect(Number(cnyRow.rows[0]?.['amount_cny'])).toBe(8000);
    expect(JSON.parse(String(cnyRow.rows[0]?.['shares_json']))).toEqual({ [ownerMemberId]: 8000 });
  });

  it('并发候选形成冲突，冲突列表与解决入口产出解决操作并清除冲突', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '冲突解决计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    const revision = await getPlanRevision(harness, ownerToken, planId);

    // 服务端命令写入一个 origin 候选。
    const first = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        base_revision_id: String(revision),
        payload: { origin: '候选甲' },
      });
    expect(first.status).toBe(200);

    // 注入远端副本的并发操作（不覆盖服务端先前的操作），形成冲突候选。
    const now = nowIso();
    let conflictId = '';
    await harness.db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const binding = await repo.findBindingByPlan(planId);
      if (!binding) throw new Error('missing binding');
      const library = await repo.lockLibrary(binding.library_id);
      if (!library) throw new Error('missing library');
      const stateRow = await repo.findState(library.id);
      const state = JSON.parse(String(stateRow?.state_json)) as MergeState;
      const remoteOp: SyncOp = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: library.id,
        planId,
        replicaId: 'remote:device-a',
        replicaSeq: 1,
        actorMemberId: ownerMemberId,
        writes: [{ register: planRegisterPath('origin'), value: '候选乙' }],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: state.maxLamport,
      });
      const applied = applyOp(state, remoteOp);
      expect(applied.status).toBe('applied');
      const { librarySeq, epoch } = await repo.allocateLibrarySeq(library.id, now);
      await repo.insertOp({
        libraryId: library.id,
        librarySeq,
        opId: remoteOp.opId,
        planId,
        replicaId: remoteOp.replicaId,
        replicaSeq: remoteOp.replicaSeq,
        lamport: remoteOp.lamport,
        actorMemberId: remoteOp.actorMemberId,
        actorUserId: ownerUserId,
        deviceId: 'device-a',
        opType: 'remote',
        payloadHash: remoteOp.payloadHash,
        payloadJson: JSON.stringify(remoteOp),
        createdAt: now,
      });
      const conflicts = listConflicts(state).filter((conflict) => conflict.planId === planId);
      expect(conflicts.length).toBe(1);
      expect(conflicts[0]?.register).toBe(planRegisterPath('origin'));
      conflictId = conflicts[0]!.conflictId;
      await repo.replaceConflicts(
        library.id,
        planId,
        conflicts.map((conflict) => ({
          conflictId: conflict.conflictId,
          register: conflict.register,
          candidates: conflict.candidates,
        })),
        now,
      );
      await repo.upsertState({
        libraryId: library.id,
        epoch,
        librarySeq,
        stateJson: JSON.stringify(state),
        now,
      });
      await materializeServerPlanProjection(tx, projectPlan(state, planId), {
        now,
        accountLinks: { [ownerMemberId]: ownerUserId },
        fallbackOwnerUserId: ownerUserId,
      });
    });

    // 非成员（跨账号）不可读取或操作绑定计划。
    const outsider = await registerUser(harness, 'outsider@example.com', 'password-123', '外部用户');
    const outsiderRead = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(outsiderRead.status).toBe(403);
    const outsiderWrite = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${outsider.token}`)
      .send({ command: 'plan.update', base_revision_id: '1', payload: { origin: '外部' } });
    expect(outsiderWrite.status).toBe(403);

    const listed = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(listed.status).toBe(200);
    const conflicts = listed.body['conflicts'] as Array<{
      conflict_id: string;
      register: string;
      candidates: Array<{ opId: string; value: unknown }>;
      resolution_endpoint: string;
    }>;
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]?.conflict_id).toBe(conflictId);
    expect(conflicts[0]?.register).toBe('plan/origin');
    expect(conflicts[0]?.candidates.length).toBe(2);
    const chosen = conflicts[0]!.candidates.find((candidate) => candidate.value === '候选甲');
    expect(chosen).toBeTruthy();
    expect(conflicts[0]?.resolution_endpoint).toContain(conflictId);

    const resolved = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/conflicts/${conflictId}/resolve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ chosen_candidate_id: chosen!.opId });
    expect(resolved.status).toBe(200);
    expect(resolved.body['resolved']).toBe(true);
    expect(String(resolved.body['op_id']).length).toBeGreaterThan(0);

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(after.status).toBe(200);
    expect((after.body['conflicts'] as unknown[]).length).toBe(0);

    const plan = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(plan.status).toBe(200);
    expect(plan.body['origin']).toBe('候选甲');

    const audit = await harness.db.query<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_log WHERE action = 'plan.command.apply' ORDER BY id DESC",
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(String(audit.rows[0]?.after_snapshot ?? '')).not.toContain('候选甲');
  });

  it('已绑定计划的草稿采纳走命令层单事务幂等，重复采纳不重复落版本', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '草稿采纳计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const draftId = 'draft_cmd_adopt_1';
    await harness.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status, reply, created_by, created_at, expires_at, adopted_version_id, updated_at, writer_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'server')`,
      [
        draftId,
        planId,
        0,
        null,
        JSON.stringify(buildPayload('草稿行程')),
        JSON.stringify([]),
        'manual',
        'pending',
        null,
        ownerUserId,
        now,
        expiresAt,
        null,
        now,
      ],
    );

    // 缺少基线仍被拒绝。
    const missing = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'draft.adopt', payload: { draft_id: draftId } });
    expect(missing.status).toBe(400);
    expect(missing.body['error']['code']).toBe('BASELINE_REQUIRED');

    // 旧采纳路由对已绑定计划关闭。
    const legacy = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ client_mutation_id: 'legacy-adopt-1' });
    expect(legacy.status).toBe(403);
    expect(legacy.body['error']['code']).toBe('PLAN_BOUND_COMMAND_ONLY');

    let revision = await getPlanRevision(harness, ownerToken, planId);
    const first = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'draft.adopt',
        payload: { draft_id: draftId },
        base_revision_id: String(revision),
        idempotency_key: 'adopt-draft-1',
      });
    expect(first.status).toBe(200);
    const versionId = String(first.body['version_id']);
    expect(versionId.startsWith('itin_')).toBe(true);
    expect(first.body['idempotent']).toBe(false);
    expect(first.body['active_version_id']).toBe(versionId);

    const opsAfterFirst = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ?',
      [planId],
    );
    const draftAfter = await harness.db.query<{ status: string; adopted_version_id: string | null }>(
      'SELECT status, adopted_version_id FROM drafts WHERE id = ?',
      [draftId],
    );
    expect(draftAfter.rows[0]?.status).toBe('adopted');
    expect(draftAfter.rows[0]?.adopted_version_id).toBe(versionId);

    // 相同幂等键 + 任意内容重试：直接返回既有回执（即使基线已过期）。
    revision = await getPlanRevision(harness, ownerToken, planId);
    const replay = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'draft.adopt',
        payload: { draft_id: draftId },
        base_revision_id: 'stale-revision',
        idempotency_key: 'adopt-draft-1',
      });
    expect(replay.status).toBe(200);
    expect(replay.body['version_id']).toBe(versionId);
    expect(replay.body['op_id']).toBe(first.body['op_id']);

    // 换新幂等键重试：命中草稿已采纳重放，不再产生新版本或新操作。
    const replayFreshKey = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'draft.adopt',
        payload: { draft_id: draftId },
        base_revision_id: String(revision),
      });
    expect(replayFreshKey.status).toBe(200);
    expect(replayFreshKey.body['version_id']).toBe(versionId);
    expect(replayFreshKey.body['idempotent']).toBe(true);
    expect(replayFreshKey.body['op_id']).toBeNull();

    const opsAfterReplay = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ?',
      [planId],
    );
    expect(opsAfterReplay.rows[0]?.count).toBe(opsAfterFirst.rows[0]?.count);
    const versions = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [planId, versionId],
    );
    expect(versions.rows[0]?.count).toBe(1);
  });

  it('附件上传登记与墓碑删除走命令层，并同步 blob 引用', async () => {
    const { createHash } = await import('node:crypto');
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '附件命令测试');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);

    let revision = await getPlanRevision(harness, ownerToken, planId);
    const expenseResponse = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'expense.create',
        payload: {
          occurred_on: '2026-12-17',
          category: '餐饮',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 12000,
          unit_basis: 'per_item',
          split_mode: 'equal',
          participants: [ownerMemberId],
          note: '午餐',
        },
        base_revision_id: String(revision),
      });
    expect(expenseResponse.status).toBe(200);
    const expenseId = String(expenseResponse.body['expense_id']);

    const creds = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: '附件测试设备' });
    expect(creds.status).toBe(201);
    const deviceToken = String(creds.body['token']);

    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fake-png-bytes-for-attachment-test'),
    ]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const upload = await harness
      .request()
      .post('/api/sync/v1/blobs')
      .set('Authorization', `Bearer ${deviceToken}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-blob-sha256', hash)
      .set('x-blob-mime', 'image/png')
      .send(bytes);
    expect(upload.status).toBe(201);
    expect(upload.body['sha256']).toBe(hash);

    revision = await getPlanRevision(harness, ownerToken, planId);
    const added = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'attachment.add',
        payload: {
          expense_id: expenseId,
          file_name: '票据.png',
          mime_type: 'image/png',
          byte_size: bytes.length,
          sha256: hash,
        },
        base_revision_id: String(revision),
      });
    expect(added.status).toBe(200);
    const attachmentId = String(added.body['attachment_id']);
    expect(added.body['attachment_ids']).toEqual([attachmentId]);
    expect(added.body['sha256']).toBe(hash);

    const download = await harness
      .request()
      .get(`/api/sync/v1/blobs/${hash}`)
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(download.status).toBe(200);
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(download.body).toBeInstanceOf(Buffer);
    expect(Buffer.compare(download.body as Buffer, bytes)).toBe(0);

    revision = await getPlanRevision(harness, ownerToken, planId);
    const deleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'attachment.delete',
        payload: { expense_id: expenseId, attachment_id: attachmentId },
        base_revision_id: String(revision),
      });
    expect(deleted.status).toBe(200);
    expect(deleted.body['deleted']).toBe(true);
    expect(deleted.body['attachment_ids']).toEqual([]);

    const afterDelete = await harness
      .request()
      .get(`/api/sync/v1/blobs/${hash}`)
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(afterDelete.status).toBe(404);
  });

  it('基线端点返回与投影同源的字段组令牌，匹配令牌可写入、过期令牌返回 409', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '基线通道计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);

    const detail = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);

    const baseline = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(baseline.status).toBe(200);
    expect(baseline.body['plan_id']).toBe(planId);
    expect(baseline.body['revision']).toBe(detail.body['revision']);
    expect(String(baseline.body['projection_etag'])).toMatch(/^sha256:/);
    const tokens = baseline.body['tokens'] as Record<string, string>;
    const registers = baseline.body['registers'] as Record<string, { status: string; token: string; value_hash: string | null }>;
    const originPath = planRegisterPath('origin');
    const originRegister = registers[originPath];
    expect(originRegister?.status).toBe('resolved');
    expect(originRegister?.token).toBe(originRegister?.value_hash);
    expect(tokens[originPath]).toBe(originRegister?.token);
    expect(String(tokens[originPath]).length).toBeGreaterThan(0);

    const updated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { origin: '贵阳' },
        base_revision_id: String(baseline.body['revision']),
        base_tokens: { [originPath]: tokens[originPath] },
      });
    expect(updated.status).toBe(200);

    const latest = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(latest.status).toBe(200);
    const latestTokens = latest.body['tokens'] as Record<string, string>;
    expect(latestTokens[originPath]).not.toBe(tokens[originPath]);

    const staleToken = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { origin: '成都' },
        // 故意带过期的全计划 revision：有字段组令牌时应按字段组令牌判定。
        base_revision_id: String(baseline.body['revision']),
        base_tokens: { [originPath]: tokens[originPath] },
      });
    expect(staleToken.status).toBe(409);
    expect(staleToken.body['error']['code']).toBe('CONFLICT');
    expect(staleToken.body['error']['details']['reason']).toBe('baseline_token_mismatch');
    expect(staleToken.body['error']['details']['register']).toBe(originPath);
    expect(staleToken.body['error']['details']['expected_token']).toBe(tokens[originPath]);
    expect(staleToken.body['error']['details']['current_token']).toBe(latestTokens[originPath]);
    expect(staleToken.body['error']['details']['current_revision']).toBe(latest.body['revision']);

    // 另一字段变化（revision 前进）后，携带未变化字段的旧令牌仍可写入。
    const titlePath = planRegisterPath('title');
    const titleToken = latestTokens[titlePath];
    const otherField = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { notes: '另一台设备补的备注' },
        base_revision_id: String(latest.body['revision']),
        base_tokens: { [planRegisterPath('notes')]: latestTokens[planRegisterPath('notes')] ?? 'absent' },
      });
    expect(otherField.status).toBe(200);

    const unrelatedChange = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { title: '只看标题字段' },
        base_revision_id: String(latest.body['revision']),
        base_tokens: { [titlePath]: titleToken },
      });
    expect(unrelatedChange.status).toBe(200);

    // 无字段组令牌时，过期 revision 仍返回 baseline_stale。
    const staleRevision = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { origin: '重庆' },
        base_revision_id: String(latest.body['revision']),
      });
    expect(staleRevision.status).toBe(409);
    expect(staleRevision.body['error']['details']['reason']).toBe('baseline_stale');

    const accepted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'plan.update',
        payload: { origin: '成都' },
        base_revision_id: String(latest.body['revision']),
        base_tokens: { [originPath]: latestTokens[originPath] },
      });
    expect(accepted.status).toBe(200);

    const freshOwner = await registerUser(harness, 'unbound-baseline@example.com');
    const unbound = await createPlan(harness, freshOwner.token, '未绑定计划');
    const unboundBaseline = await harness
      .request()
      .get(`/api/plans/${unbound.planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${freshOwner.token}`);
    expect(unboundBaseline.status).toBe(409);
    expect(unboundBaseline.body['error']['details']['reason']).toBe('plan_not_bound');
  });

  it('命令构造校验成员资格、日期与预算区间以及阶段结构', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '业务校验计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    let revision = String(await getPlanRevision(harness, ownerToken, planId));
    const post = (command: string, payload: Record<string, unknown>) =>
      harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ command, payload, base_revision_id: revision });

    const reversedDates = await post('plan.update', {
      dates: { start_date: '2031-05-03', end_date: '2031-05-01' },
    });
    expect(reversedDates.status).toBe(400);
    const invalidDate = await post('plan.update', {
      dates: { start_date: '2031-02-31', end_date: '2031-03-01' },
    });
    expect(invalidDate.status).toBe(400);
    const reversedBudget = await post('plan.update', {
      budget_low_cents: 300,
      budget_high_cents: 100,
    });
    expect(reversedBudget.status).toBe(400);

    const expenseBase = {
      occurred_on: '2031-05-01',
      category: '餐饮',
      payment_method: '现金',
      payer_id: ownerMemberId,
      amount: 12000,
      unit_basis: 'per_item',
      split_mode: 'equal',
      participants: [ownerMemberId],
    };
    const invalidPayer = await post('expense.create', { ...expenseBase, payer_id: 'mem_unknown' });
    expect(invalidPayer.status).toBe(400);
    const invalidParticipant = await post('expense.create', {
      ...expenseBase,
      participants: [ownerMemberId, 'mem_unknown'],
    });
    expect(invalidParticipant.status).toBe(400);
    const invalidOccurredOn = await post('expense.create', {
      ...expenseBase,
      occurred_on: '2031-02-31',
    });
    expect(invalidOccurredOn.status).toBe(400);

    const version = await post('version.create', {
      payload: buildPayload('阶段校验行程'),
      expected_active_version_id: null,
      base_version_id: null,
      source: 'manual',
      import_level: 'L0',
    });
    expect(version.status).toBe(200);
    const versionId = String(version.body['version_id']);
    revision = String(await getPlanRevision(harness, ownerToken, planId));
    const badPhaseType = await post('version.set_phases', {
      phases: [{ id: 'ph-1', name: '阶段一', start_day_no: '1', end_day_no: 2, source: 'manual' }],
      expected_active_version_id: versionId,
    });
    expect(badPhaseType.status).toBe(400);
    const extraPhaseField = await post('version.set_phases', {
      phases: [{ id: 'ph-1', name: '阶段一', start_day_no: 1, end_day_no: 2, source: 'manual', extra: true }],
      expected_active_version_id: versionId,
    });
    expect(extraPhaseField.status).toBe(400);
  });

  it('快照命令不占版本号、不进版本列表，并可封存为派生自基线的编号版本', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '快照命令计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    let revision = String(await getPlanRevision(harness, ownerToken, planId));
    const post = (command: string, payload: Record<string, unknown>) =>
      harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ command, payload, base_revision_id: revision });
    const itinerary = async () => {
      const res = await harness
        .request()
        .get(`/api/plans/${planId}/itinerary`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(res.status).toBe(200);
      return res.body as Record<string, unknown>;
    };

    const v1res = await post('version.create', {
      payload: buildPayload('第一版'),
      expected_active_version_id: null,
      source: 'manual',
      import_level: 'L0',
    });
    expect(v1res.status).toBe(200);
    const v1 = String(v1res.body['version_id']);
    revision = String(await getPlanRevision(harness, ownerToken, planId));

    const snapRes = await post('version.create', {
      kind: 'snapshot',
      payload: buildPayload('未封存修改'),
      base_version_id: v1,
      expected_active_version_id: v1,
      source: 'manual',
      import_level: 'L0',
    });
    expect(snapRes.status).toBe(200);
    const snapshotId = String(snapRes.body['version_id']);
    expect(snapshotId).not.toBe(v1);
    expect(String(snapRes.body['active_version_id'])).toBe(snapshotId);
    revision = String(await getPlanRevision(harness, ownerToken, planId));

    const afterSnap = await itinerary();
    expect((afterSnap['versions'] as Array<Record<string, unknown>>).map((v) => v['id'])).toEqual([v1]);
    expect(afterSnap['active']).toMatchObject({
      id: snapshotId,
      kind: 'snapshot',
      version_no: 0,
      derived_from_version_id: v1,
    });
    expect((afterSnap['trip'] as Record<string, unknown>)['title']).toBe('未封存修改');

    // 同内容快照不重复写。
    const again = await post('version.create', {
      kind: 'snapshot',
      payload: buildPayload('未封存修改'),
      base_version_id: snapshotId,
      expected_active_version_id: snapshotId,
      source: 'manual',
      import_level: 'L0',
    });
    expect(again.status).toBe(200);
    expect(String(again.body['version_id'])).toBe(snapshotId);
    revision = String(await getPlanRevision(harness, ownerToken, planId));

    const sealRes = await post('version.create', {
      kind: 'version',
      payload: buildPayload('未封存修改'),
      base_version_id: snapshotId,
      expected_active_version_id: snapshotId,
      source: 'manual',
      import_level: 'L0',
    });
    expect(sealRes.status).toBe(200);
    const sealedId = String(sealRes.body['version_id']);
    expect(sealedId).not.toBe(snapshotId);
    expect(String(sealRes.body['active_version_id'])).toBe(sealedId);
    revision = String(await getPlanRevision(harness, ownerToken, planId));

    const afterSeal = await itinerary();
    const versions = afterSeal['versions'] as Array<Record<string, unknown>>;
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({
      id: sealedId,
      kind: 'version',
      version_no: 2,
      derived_from_version_id: v1,
    });
    expect(afterSeal['active']).toMatchObject({ id: sealedId, kind: 'version', version_no: 2 });

    // 同内容编号版本不重复生成。
    const noop = await post('version.create', {
      payload: buildPayload('未封存修改'),
      expected_active_version_id: sealedId,
      source: 'manual',
      import_level: 'L0',
    });
    expect(noop.status).toBe(200);
    expect(String(noop.body['version_id'])).toBe(sealedId);
    expect(((await itinerary())['versions'] as unknown[])).toHaveLength(2);
  });
});

describe('绑定计划命令层 · 协作角色权限', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  async function addCollaborator(
    planId: string,
    input: { memberId: string; role: 'admin' | 'participant' | 'viewer'; email: string; name: string; seq: number },
  ): Promise<{ token: string; userId: string }> {
    const account = await registerUser(harness, input.email, 'password-123', input.name);
    await harness.db.exec(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [planId, input.memberId, input.role, input.name, null, nowIso(), input.seq, 'active'],
    );
    await harness.db.exec(
      `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
       VALUES (?, ?, ?, ?, ?)`,
      [planId, input.memberId, account.userId, 'none', null],
    );
    return account;
  }

  it('按角色能力授权并限制参与者只能操作自己付款的账单', async () => {
    const owner = await registerUser(harness, 'roles-owner@example.com', 'password-123', '所有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '协作权限计划');
    seedBoundPlan(harness, owner.userId, planId, ownerMemberId);

    const admin = await addCollaborator(planId, {
      memberId: 'm_role_admin',
      role: 'admin',
      email: 'roles-admin@example.com',
      name: '管理员',
      seq: 1,
    });
    const participant = await addCollaborator(planId, {
      memberId: 'm_role_part',
      role: 'participant',
      email: 'roles-part@example.com',
      name: '参与者',
      seq: 2,
    });
    const viewer = await addCollaborator(planId, {
      memberId: 'm_role_view',
      role: 'viewer',
      email: 'roles-view@example.com',
      name: '只读成员',
      seq: 3,
    });

    const command = (
      token: string,
      name: string,
      payload: Record<string, unknown>,
      baseRevisionId: string,
    ) =>
      harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${token}`)
        .send({ command: name, payload, base_revision_id: baseRevisionId });

    const currentRevision = async (): Promise<string> =>
      String(await getPlanRevision(harness, owner.token, planId));

    // admin 有 member:manage，可以新增匿名成员。
    const adminAdd = await command(
      admin.token,
      'member.add',
      { display_name: '同行者', role: 'participant' },
      await currentRevision(),
    );
    expect(adminAdd.status).toBe(200);
    expect(typeof adminAdd.body['member_id']).toBe('string');

    // participant 与 viewer 没有成员管理能力，命令层明确拒绝。
    const participantAdd = await command(
      participant.token,
      'member.add',
      { display_name: '不应新增', role: 'participant' },
      await currentRevision(),
    );
    expect(participantAdd.status).toBe(403);
    expect(participantAdd.body['error']['details']['reason']).toBe('bound_plan_capability_denied');

    const viewerUpdate = await command(
      viewer.token,
      'plan.update',
      { origin: '丽江' },
      await currentRevision(),
    );
    expect(viewerUpdate.status).toBe(403);
    expect(viewerUpdate.body['error']['details']['reason']).toBe('bound_plan_capability_denied');

    const viewerRead = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${viewer.token}`);
    // 未知角色在权限矩阵中没有任何能力，读取也按 fail-closed 拒绝。
    expect(viewerRead.status).toBe(403);

    // owner 创建一笔由 owner 付款的账单。
    const ownerExpenseCreate = await command(
      owner.token,
      'expense.create',
      {
        occurred_on: '2031-05-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: ownerMemberId,
        amount: 12000,
        unit_basis: 'per_item',
        split_mode: 'equal',
        participants: [ownerMemberId],
        note: 'owner lunch',
      },
      await currentRevision(),
    );
    expect(ownerExpenseCreate.status).toBe(200);
    const ownerExpenseId = String(ownerExpenseCreate.body['expense_id']);

    // participant 只能修改/删除自己付款的账单，不能动 owner 的账单。
    const participantUpdateOwnerExpense = await command(
      participant.token,
      'expense.update',
      { expense_id: ownerExpenseId, amount: 20000, note: '越权修改', split_mode: 'equal' },
      await currentRevision(),
    );
    expect(participantUpdateOwnerExpense.status).toBe(403);
    expect(participantUpdateOwnerExpense.body['error']['details']['reason']).toBe('expense_not_own');

    const participantDeleteOwnerExpense = await command(
      participant.token,
      'expense.delete',
      { expense_id: ownerExpenseId },
      await currentRevision(),
    );
    expect(participantDeleteOwnerExpense.status).toBe(403);
    expect(participantDeleteOwnerExpense.body['error']['details']['reason']).toBe('expense_not_own');

    const ownerExpenseStillThere = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(ownerExpenseStillThere.status).toBe(200);
    expect(ownerExpenseStillThere.body.some((item: { id: string }) => item.id === ownerExpenseId)).toBe(true);

    // participant 可以创建、修改并删除自己付款的账单。
    const participantExpenseCreate = await command(
      participant.token,
      'expense.create',
      {
        occurred_on: '2031-05-02',
        category: '餐饮',
        payment_method: '现金',
        payer_id: 'm_role_part',
        amount: 8000,
        unit_basis: 'per_item',
        split_mode: 'equal',
        participants: ['m_role_part'],
        note: 'participant lunch',
      },
      await currentRevision(),
    );
    expect(participantExpenseCreate.status).toBe(200);
    const participantExpenseId = String(participantExpenseCreate.body['expense_id']);

    const participantUpdateOwn = await command(
      participant.token,
      'expense.update',
      { expense_id: participantExpenseId, amount: 9000, note: '自己的账单', split_mode: 'equal' },
      await currentRevision(),
    );
    expect(participantUpdateOwn.status).toBe(200);

    const participantDeleteOwn = await command(
      participant.token,
      'expense.delete',
      { expense_id: participantExpenseId },
      await currentRevision(),
    );
    expect(participantDeleteOwn.status).toBe(200);

    // admin 具有 expense:update，可以修改他人付款的账单。
    const adminUpdateOwnerExpense = await command(
      admin.token,
      'expense.update',
      { expense_id: ownerExpenseId, amount: 25000, note: '管理员修正', split_mode: 'equal' },
      await currentRevision(),
    );
    expect(adminUpdateOwnerExpense.status).toBe(200);
  });

  it('成员更新、移除与解绑按角色层级限制，同级管理员不可互相操作', async () => {
    const owner = await registerUser(harness, 'level-owner@example.com', 'password-123', '层级所有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '角色层级计划');
    await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);
    const admin = await addCollaborator(planId, {
      memberId: 'm_level_admin',
      role: 'admin',
      email: 'level-admin@example.com',
      name: '层级管理员',
      seq: 1,
    });

    const command = (
      token: string,
      name: string,
      payload: Record<string, unknown>,
      baseRevisionId: string,
    ) =>
      harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${token}`)
        .send({ command: name, payload, base_revision_id: baseRevisionId });
    const currentRevision = async (): Promise<string> =>
      String(await getPlanRevision(harness, owner.token, planId));

    const peerAdded = await command(
      admin.token,
      'member.add',
      { display_name: '同级管理员', role: 'admin' },
      await currentRevision(),
    );
    expect(peerAdded.status).toBe(200);
    const peerAdminId = String(peerAdded.body['member_id']);

    const partAdded = await command(
      admin.token,
      'member.add',
      { display_name: '普通成员', role: 'participant' },
      await currentRevision(),
    );
    expect(partAdded.status).toBe(200);
    const participantId = String(partAdded.body['member_id']);

    const peerUpdate = await command(
      admin.token,
      'member.update',
      { member_id: peerAdminId, display_name: '越级改名' },
      await currentRevision(),
    );
    expect(peerUpdate.status).toBe(403);
    expect(peerUpdate.body['error']['code']).toBe('FORBIDDEN');
    expect(peerUpdate.body['error']['details']).toMatchObject({
      reason: 'role_not_higher',
      member_id: peerAdminId,
    });

    const peerRemove = await command(
      admin.token,
      'member.remove',
      { member_id: peerAdminId },
      await currentRevision(),
    );
    expect(peerRemove.status).toBe(403);
    expect(peerRemove.body['error']['details']['reason']).toBe('role_not_higher');

    const peerUnlink = await command(
      admin.token,
      'member.unlink',
      { member_id: peerAdminId },
      await currentRevision(),
    );
    expect(peerUnlink.status).toBe(403);
    expect(peerUnlink.body['error']['details']['reason']).toBe('role_not_higher');

    const peerRow = await harness.db.query<{ role: string; display_name: string; status: string }>(
      'SELECT role, display_name, status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, peerAdminId],
    );
    expect(peerRow.rows[0]).toEqual({ role: 'admin', display_name: '同级管理员', status: 'active' });

    // admin 可管理 participant；把 participant 提升为 admin 后再次操作即受同级限制。
    const partUpdate = await command(
      admin.token,
      'member.update',
      { member_id: participantId, display_name: '参与者改名' },
      await currentRevision(),
    );
    expect(partUpdate.status).toBe(200);

    const partPromote = await command(
      admin.token,
      'member.update',
      { member_id: participantId, role: 'admin' },
      await currentRevision(),
    );
    expect(partPromote.status).toBe(200);

    const promotedUpdate = await command(
      admin.token,
      'member.update',
      { member_id: participantId, display_name: '再次越级' },
      await currentRevision(),
    );
    expect(promotedUpdate.status).toBe(403);
    expect(promotedUpdate.body['error']['details']['reason']).toBe('role_not_higher');

    const promotedRemove = await command(
      admin.token,
      'member.remove',
      { member_id: participantId },
      await currentRevision(),
    );
    expect(promotedRemove.status).toBe(403);
    expect(promotedRemove.body['error']['details']['reason']).toBe('role_not_higher');

    // owner 可管理 admin；把成员降回 participant 后 admin 又可管理。
    const ownerDemote = await command(
      owner.token,
      'member.update',
      { member_id: participantId, role: 'participant' },
      await currentRevision(),
    );
    expect(ownerDemote.status).toBe(200);

    const partUpdateAgain = await command(
      admin.token,
      'member.update',
      { member_id: participantId, display_name: '降级后改名' },
      await currentRevision(),
    );
    expect(partUpdateAgain.status).toBe(200);

    const ownerUnlink = await command(
      owner.token,
      'member.unlink',
      { member_id: peerAdminId },
      await currentRevision(),
    );
    expect(ownerUnlink.status).toBe(200);

    const ownerRemove = await command(
      owner.token,
      'member.remove',
      { member_id: participantId },
      await currentRevision(),
    );
    expect(ownerRemove.status).toBe(200);

    const ownerSelfRemove = await command(
      owner.token,
      'member.remove',
      { member_id: ownerMemberId },
      await currentRevision(),
    );
    expect(ownerSelfRemove.status).toBe(409);
    expect(ownerSelfRemove.body['error']['details']['reason']).toBe('owner_member_protected');
  });

  it('成员冲突列表与解决沿用角色层级授权：admin 不可解决同级管理员冲突，owner 可解决', async () => {
    const owner = await registerUser(harness, 'level-conflict-owner@example.com', 'password-123', '层级冲突所有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '成员冲突层级计划');
    await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);
    const admin = await addCollaborator(planId, {
      memberId: 'm_level_conflict_admin',
      role: 'admin',
      email: 'level-conflict-admin@example.com',
      name: '冲突管理员',
      seq: 1,
    });

    const command = (
      token: string,
      name: string,
      payload: Record<string, unknown>,
      baseRevisionId: string,
    ) =>
      harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${token}`)
        .send({ command: name, payload, base_revision_id: baseRevisionId });
    const currentRevision = async (): Promise<string> =>
      String(await getPlanRevision(harness, owner.token, planId));

    const added = await command(
      owner.token,
      'member.add',
      { display_name: '待冲突管理员', role: 'admin' },
      await currentRevision(),
    );
    expect(added.status).toBe(200);
    const targetMemberId = String(added.body['member_id']);
    const seqRow = await harness.db.query<{ seq: number }>(
      'SELECT seq FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, targetMemberId],
    );
    const seq = Number(seqRow.rows[0]?.seq);

    const firstUpdate = await command(
      owner.token,
      'member.update',
      { member_id: targetMemberId, display_name: '候选甲' },
      await currentRevision(),
    );
    expect(firstUpdate.status).toBe(200);

    const profileRegister = `member/${targetMemberId}/profile`;
    const now = nowIso();
    await harness.db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const binding = await repo.findBindingByPlan(planId);
      if (!binding) throw new Error('missing binding');
      const library = await repo.lockLibrary(binding.library_id);
      if (!library) throw new Error('missing library');
      const stateRow = await repo.findState(library.id);
      const state = JSON.parse(String(stateRow?.state_json)) as MergeState;
      const remoteOp: SyncOp = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: library.id,
        planId,
        replicaId: 'remote:member-profile',
        replicaSeq: 1,
        actorMemberId: ownerMemberId,
        writes: [{ register: profileRegister, value: { displayName: '候选乙', seq } }],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: state.maxLamport,
      });
      expect(applyOp(state, remoteOp).status).toBe('applied');
      const { librarySeq, epoch } = await repo.allocateLibrarySeq(library.id, now);
      await repo.insertOp({
        libraryId: library.id,
        librarySeq,
        opId: remoteOp.opId,
        planId,
        replicaId: remoteOp.replicaId,
        replicaSeq: remoteOp.replicaSeq,
        lamport: remoteOp.lamport,
        actorMemberId: remoteOp.actorMemberId,
        actorUserId: owner.userId,
        deviceId: 'device-a',
        opType: 'remote',
        payloadHash: remoteOp.payloadHash,
        payloadJson: JSON.stringify(remoteOp),
        createdAt: now,
      });
      const conflicts = listConflicts(state).filter(
        (conflict) => conflict.planId === planId && conflict.register === profileRegister,
      );
      expect(conflicts).toHaveLength(1);
      await repo.replaceConflicts(
        library.id,
        planId,
        listConflicts(state)
          .filter((conflict) => conflict.planId === planId)
          .map((conflict) => ({
            conflictId: conflict.conflictId,
            register: conflict.register,
            candidates: conflict.candidates,
          })),
        now,
      );
      await repo.upsertState({
        libraryId: library.id,
        epoch,
        librarySeq,
        stateJson: JSON.stringify(state),
        now,
      });
      await materializeServerPlanProjection(tx, projectPlan(state, planId), {
        now,
        fallbackOwnerUserId: owner.userId,
        libraryId: library.id,
      });
    });

    const adminList = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminList.status).toBe(200);
    const adminConflict = (adminList.body['conflicts'] as Array<Record<string, unknown>>).find(
      (item) => item['register'] === profileRegister,
    );
    expect(adminConflict).toBeTruthy();
    expect(adminConflict!['resolvable']).toBe(false);
    expect(adminConflict!['unresolvable_reason']).toBe('role_not_higher');
    expect(adminConflict!['unresolvable_reason_text']).toContain('同级或更高');
    const conflictId = String(adminConflict!['conflict_id']);
    const chosenOpId = String(((adminConflict!['candidates'] as Array<{ opId: string }>)[0])?.opId);

    const adminResolve = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/conflicts/${conflictId}/resolve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ chosen_candidate_id: chosenOpId });
    expect(adminResolve.status).toBe(403);
    expect(adminResolve.body['error']['code']).toBe('FORBIDDEN');
    expect(adminResolve.body['error']['details']).toMatchObject({
      reason: 'role_not_higher',
      register: profileRegister,
    });

    const ownerList = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(ownerList.status).toBe(200);
    const ownerConflict = (ownerList.body['conflicts'] as Array<Record<string, unknown>>).find(
      (item) => item['register'] === profileRegister,
    );
    expect(ownerConflict).toBeTruthy();
    expect(ownerConflict!['resolvable']).toBe(true);

    const ownerResolve = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/conflicts/${conflictId}/resolve`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ chosen_candidate_id: chosenOpId });
    expect(ownerResolve.status).toBe(200);
    expect(ownerResolve.body['resolved']).toBe(true);
  });

  it('冲突解决按目标寄存器复用写入权限，禁止仅 itinerary:write 覆盖 owner 专属寄存器', async () => {
    const owner = await registerUser(harness, 'conflict-owner@example.com', 'password-123', '冲突所有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '冲突权限计划');
    await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);
    const admin = await addCollaborator(planId, {
      memberId: 'm_conflict_admin',
      role: 'admin',
      email: 'conflict-admin@example.com',
      name: '冲突管理员',
      seq: 1,
    });

    const revision = String(await getPlanRevision(harness, owner.token, planId));
    const deleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ command: 'plan.delete', payload: {}, base_revision_id: revision });
    expect(deleted.status).toBe(200);

    const now = nowIso();
    await harness.db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const binding = await repo.findBindingByPlan(planId);
      if (!binding) throw new Error('missing binding');
      const library = await repo.lockLibrary(binding.library_id);
      if (!library) throw new Error('missing library');
      const stateRow = await repo.findState(library.id);
      const state = JSON.parse(String(stateRow?.state_json)) as MergeState;
      const remoteOp: SyncOp = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: library.id,
        planId,
        replicaId: 'remote:lifecycle',
        replicaSeq: 1,
        actorMemberId: ownerMemberId,
        writes: [{ register: planRegisterPath('lifecycle'), value: { deleted: false, deletedAt: null } }],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: state.maxLamport,
      });
      expect(applyOp(state, remoteOp).status).toBe('applied');
      const { librarySeq, epoch } = await repo.allocateLibrarySeq(library.id, now);
      await repo.insertOp({
        libraryId: library.id,
        librarySeq,
        opId: remoteOp.opId,
        planId,
        replicaId: remoteOp.replicaId,
        replicaSeq: remoteOp.replicaSeq,
        lamport: remoteOp.lamport,
        actorMemberId: remoteOp.actorMemberId,
        actorUserId: owner.userId,
        deviceId: 'device-a',
        opType: 'remote',
        payloadHash: remoteOp.payloadHash,
        payloadJson: JSON.stringify(remoteOp),
        createdAt: now,
      });
      const conflicts = listConflicts(state).filter(
        (conflict) => conflict.planId === planId && conflict.register === planRegisterPath('lifecycle'),
      );
      expect(conflicts).toHaveLength(1);
      await repo.replaceConflicts(
        library.id,
        planId,
        listConflicts(state)
          .filter((conflict) => conflict.planId === planId)
          .map((conflict) => ({
            conflictId: conflict.conflictId,
            register: conflict.register,
            candidates: conflict.candidates,
          })),
        now,
      );
      await repo.upsertState({
        libraryId: library.id,
        epoch,
        librarySeq,
        stateJson: JSON.stringify(state),
        now,
      });
      await materializeServerPlanProjection(tx, projectPlan(state, planId), {
        now,
        accountLinks: { [ownerMemberId]: owner.userId },
        fallbackOwnerUserId: owner.userId,
        libraryId: library.id,
      });
    });

    const ownerList = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(ownerList.status).toBe(200);
    const conflict = (ownerList.body['conflicts'] as Array<Record<string, unknown>>).find(
      (item) => item['register'] === planRegisterPath('lifecycle'),
    );
    expect(conflict).toBeTruthy();
    const conflictId = String(conflict!['conflict_id']);
    const chosenOpId = String(((conflict!['candidates'] as Array<{ opId: string }>)[0])?.opId);

    const adminList = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/conflicts`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminList.status).toBe(200);
    const adminConflict = (adminList.body['conflicts'] as Array<Record<string, unknown>>).find(
      (item) => item['register'] === planRegisterPath('lifecycle'),
    );
    expect(adminConflict).toBeTruthy();
    expect(adminConflict!['resolvable']).toBe(false);
    expect(adminConflict!['unresolvable_reason']).toBe('capability_denied');
    expect(adminConflict!['unresolvable_reason_text']).toContain('无权');

    const adminResolve = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/conflicts/${conflictId}/resolve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ chosen_candidate_id: chosenOpId });
    expect(adminResolve.status).toBe(403);
    expect(adminResolve.body['error']['code']).toBe('FORBIDDEN');

    const ownerResolve = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/conflicts/${conflictId}/resolve`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ chosen_candidate_id: chosenOpId });
    expect(ownerResolve.status).toBe(200);
    expect(ownerResolve.body['resolved']).toBe(true);
  });
});
