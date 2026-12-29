/**
 * 真实多端并发场景（真实服务端 + SQLite + Web 命令层 + 移动端同步协议）：
 * 1. Web 与离线移动端同时改同一资料字段 → 服务端保留两候选并形成冲突 → 用户显式选择后收敛；
 * 2. Web 新建生效行程与移动端离线写生效指针并发 → active 投影为 null，解决冲突后恢复生效行。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  applyOp,
  authorOp,
  createMergeState,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import { expenseRegisterPath, planRegisterPath } from '@tripatlas/sync';
import { collectExpenseConflicts } from '@tripatlas/core/sync';
import { exportPlanRegisters } from '../src/modules/syncLibrary/planRegisters.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildBoundPayload } from './helpers/boundPlan.js';

interface BoundDevice {
  ownerToken: string;
  ownerMemberId: string;
  planId: string;
  libraryId: string;
  deviceToken: string;
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

describe('真实多端并发场景', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function setupBoundDevice(email: string, planTitle: string): Promise<BoundDevice> {
    const api = () => harness.request();
    const owner = await registerUser(harness, email, 'password-123', '并发测试用户');
    const plan = await createPlan(harness, owner.token, planTitle);
    const cred = await api()
      .post('/api/auth/device-credentials')
      .set(auth(owner.token))
      .send({ label: '并发测试手机' });
    expect(cred.status).toBe(201);
    const deviceToken = String(cred.body['token']);

    const manifestHash = `manifest-${plan.planId}`;
    const begin = await api()
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: manifestHash });
    expect(begin.status).toBe(201);
    const exported = await exportPlanRegisters(harness.db, plan.planId);
    const preview = await api()
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: begin.body['binding_session_id'],
        preview_token: begin.body['preview_token'],
        manifest_hash: manifestHash,
        local_plans: { [plan.planId]: exported.registers },
      });
    expect(preview.status).toBe(200);
    const confirm = await api()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: begin.body['binding_session_id'],
        preview_token: begin.body['preview_token'],
        manifest_hash: manifestHash,
        preview_hash: preview.body['preview_hash'],
      });
    expect(confirm.status).toBe(200);
    return {
      ownerToken: owner.token,
      ownerMemberId: plan.ownerMemberId,
      planId: plan.planId,
      libraryId: String(begin.body['library_id']),
      deviceToken,
    };
  }

  /** 移动端离线时从服务端拉取并重建的合并状态（离线操作的知识只到这一刻）。 */
  async function pullMobileState(device: BoundDevice): Promise<MergeState> {
    const api = () => harness.request();
    const ops: Array<{ op: SyncOp }> = [];
    let cursor = 0;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await api()
        .get(`/api/sync/v1/pull?since=${cursor}&limit=50`)
        .set(auth(device.deviceToken));
      expect(page.status).toBe(200);
      ops.push(...(page.body['ops'] as Array<{ op: SyncOp }>));
      cursor = Number(page.body['next_cursor']);
      if (!page.body['has_more']) break;
    }
    const state = createMergeState({
      libraryId: device.libraryId,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    });
    for (const item of ops) expect(applyOp(state, item.op).status).toBe('applied');
    return state;
  }

  async function readWebBaseline(device: BoundDevice): Promise<{ revision: number; tokens: Record<string, string> }> {
    const res = await harness
      .request()
      .get(`/api/plans/${device.planId}/sync-commands/baseline`)
      .set(auth(device.ownerToken));
    expect(res.status).toBe(200);
    return { revision: Number(res.body['revision']), tokens: res.body['tokens'] as Record<string, string> };
  }

  it('Web 与离线手机同时修改计划标题：Web 先落库、手机后推送，冲突保留双方候选并可显式解决', async () => {
    const device = await setupBoundDevice('concurrency-title@example.com', '并发标题计划');
    const mobileOfflineState = await pullMobileState(device);
    const baseline = await readWebBaseline(device);
    const titlePath = planRegisterPath('title');

    // 1) Web 在旧基线上改标题 → 成功落库（成为服务端 op，知识包含当时库内全部操作）。
    const webSave = await harness
      .request()
      .post(`/api/plans/${device.planId}/sync-commands`)
      .set(auth(device.ownerToken))
      .send({
        command: 'plan.update',
        payload: { title: 'Web 改的标题' },
        base_revision_id: String(baseline.revision),
        base_tokens: { [titlePath]: baseline.tokens[titlePath] ?? 'absent' },
        idempotency_key: 'mut_web_title_1',
      });
    expect(webSave.status).toBe(200);

    // 2) 手机离线期间也改了标题（知识停留在 Web 保存之前），联网后推送。
    const mobileOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: device.libraryId,
      planId: device.planId,
      replicaId: 'mobile:offline-phone',
      replicaSeq: 1,
      actorMemberId: device.ownerMemberId,
      writes: [{ register: titlePath, value: '手机改的标题' }],
      knowledge: mobileOfflineState.knowledge,
      maxLamport: mobileOfflineState.maxLamport,
    });
    const push = await harness
      .request()
      .post('/api/sync/v1/push')
      .set(auth(device.deviceToken))
      .send({ ops: [mobileOp] });
    expect(push.status).toBe(200);
    expect(push.body['results'][0]['status']).toBe('accepted');

    // 3) 冲突页读到真实候选：Web 与手机两个值都在，来源保留各自副本。
    const listed = await harness
      .request()
      .get(`/api/plans/${device.planId}/sync-commands/conflicts`)
      .set(auth(device.ownerToken));
    expect(listed.status).toBe(200);
    const conflicts = listed.body['conflicts'] as Array<{
      conflict_id: string;
      register: string;
      candidates: Array<{ opId: string; value: unknown; origin?: { replicaId: string } }>;
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.register).toBe(titlePath);
    const values = conflicts[0]!.candidates.map((candidate) => candidate.value).sort();
    expect(values).toEqual(['Web 改的标题', '手机改的标题'].sort());
    expect(conflicts[0]!.candidates.some((candidate) => candidate.origin?.replicaId === 'mobile:offline-phone')).toBe(true);

    // 4) 用户显式选择手机候选 → 标题收敛为手机值，冲突清空。
    const chosen = conflicts[0]!.candidates.find((candidate) => candidate.value === '手机改的标题');
    expect(chosen).toBeTruthy();
    const resolve = await harness
      .request()
      .post(`/api/plans/${device.planId}/sync-commands/conflicts/${conflicts[0]!.conflict_id}/resolve`)
      .set(auth(device.ownerToken))
      .send({ chosen_candidate_id: chosen!.opId });
    expect(resolve.status).toBe(200);
    expect(resolve.body['resolved']).toBe(true);

    const plan = await harness
      .request()
      .get(`/api/plans/${device.planId}`)
      .set(auth(device.ownerToken));
    expect(plan.status).toBe(200);
    expect(plan.body['name']).toBe('手机改的标题');
    const after = await harness
      .request()
      .get(`/api/plans/${device.planId}/sync-commands/conflicts`)
      .set(auth(device.ownerToken));
    expect(after.body['conflicts']).toEqual([]);
  });

  it('Web 新建生效行程与手机离线写生效指针并发：投影 active 为 null，解决冲突后恢复生效行程', async () => {
    const device = await setupBoundDevice('concurrency-pointer@example.com', '并发行程计划');
    const mobileOfflineState = await pullMobileState(device);
    const baseline = await readWebBaseline(device);
    const pointerPath = planRegisterPath('activeVersionId');

    // 1) Web 在旧基线上新建并激活第一版行程。
    const created = await harness
      .request()
      .post(`/api/plans/${device.planId}/sync-commands`)
      .set(auth(device.ownerToken))
      .send({
        command: 'version.create',
        payload: {
          payload: buildBoundPayload('Web 新建的行程'),
          expected_active_version_id: null,
          base_version_id: null,
          source: 'manual',
          import_level: 'L0',
        },
        base_revision_id: String(baseline.revision),
        base_tokens: { [pointerPath]: baseline.tokens[pointerPath] ?? 'absent' },
      });
    expect(created.status).toBe(200);
    const webVersionId = String(created.body['version_id']);

    // 2) 手机离线编辑保存过快照（知识停留在 Web 新建之前），联网后推送生效指针。
    const mobileOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: device.libraryId,
      planId: device.planId,
      replicaId: 'mobile:offline-phone',
      replicaSeq: 1,
      actorMemberId: device.ownerMemberId,
      writes: [{ register: pointerPath, value: 'snap_mobile_offline' }],
      knowledge: mobileOfflineState.knowledge,
      maxLamport: mobileOfflineState.maxLamport,
    });
    const push = await harness
      .request()
      .post('/api/sync/v1/push')
      .set(auth(device.deviceToken))
      .send({ ops: [mobileOp] });
    expect(push.status).toBe(200);
    expect(push.body['results'][0]['status']).toBe('accepted');

    // 3) 投影进入指针冲突：行程读取 active 为 null，冲突列表给出两个候选。
    const listed = await harness
      .request()
      .get(`/api/plans/${device.planId}/sync-commands/conflicts`)
      .set(auth(device.ownerToken));
    const conflicts = listed.body['conflicts'] as Array<{
      conflict_id: string;
      register: string;
      candidates: Array<{ opId: string; value: unknown }>;
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.register).toBe(pointerPath);
    const itineraryDuringConflict = await harness
      .request()
      .get(`/api/plans/${device.planId}/itinerary`)
      .set(auth(device.ownerToken));
    expect(itineraryDuringConflict.status).toBe(200);
    expect(itineraryDuringConflict.body['active']).toBeNull();

    // 4) 用户在冲突页选择 Web 行程 → 生效行恢复。
    const chosen = conflicts[0]!.candidates.find((candidate) => candidate.value === webVersionId);
    expect(chosen).toBeTruthy();
    const resolve = await harness
      .request()
      .post(`/api/plans/${device.planId}/sync-commands/conflicts/${conflicts[0]!.conflict_id}/resolve`)
      .set(auth(device.ownerToken))
      .send({ chosen_candidate_id: chosen!.opId });
    expect(resolve.status).toBe(200);

    const itineraryAfter = await harness
      .request()
      .get(`/api/plans/${device.planId}/itinerary`)
      .set(auth(device.ownerToken));
    expect(itineraryAfter.status).toBe(200);
    expect(itineraryAfter.body['active']).toMatchObject({ id: webVersionId });
    expect((itineraryAfter.body['trip'] as Record<string, unknown>)['title']).toBe('Web 新建的行程');
  });

  it('Web 与离线手机同时修改同一账单：冲突期间账单从列表与结算隔离，显式选择后恢复所选内容', async () => {
    const device = await setupBoundDevice('concurrency-expense@example.com', '并发账单计划');
    const api = () => harness.request();
    const owner = { Authorization: `Bearer ${device.ownerToken}` };

    // 1) Web 先创建一笔账单（成为服务端基线）。
    const baseline0 = await readWebBaseline(device);
    const created = await api()
      .post(`/api/plans/${device.planId}/sync-commands`)
      .set(owner)
      .send({
        command: 'expense.create',
        payload: {
          occurred_on: '2031-05-01',
          category: '餐饮',
          payment_method: '现金',
          payer_id: device.ownerMemberId,
          amount: 10000,
          unit_basis: 'per_item',
          split_mode: 'equal',
          participants: [device.ownerMemberId],
          note: '初始账单',
        },
        base_revision_id: String(baseline0.revision),
      });
    expect(created.status).toBe(200);
    const expenseId = String(created.body['expense_id']);

    // 2) 手机在此后离线（知识包含账单创建，不含 Web 的后续编辑）。
    const mobileOfflineState = await pullMobileState(device);

    // 3) Web 在旧基线上把金额改为 200 元。
    const baseline1 = await readWebBaseline(device);
    const register = expenseRegisterPath(expenseId, 'revision');
    const webUpdated = await api()
      .post(`/api/plans/${device.planId}/sync-commands`)
      .set(owner)
      .send({
        command: 'expense.update',
        payload: { expense_id: expenseId, amount: 20000, note: 'Web 改的 200 元', split_mode: 'equal' },
        base_revision_id: String(baseline1.revision),
        base_tokens: { [register]: baseline1.tokens[register] ?? 'absent' },
      });
    expect(webUpdated.status).toBe(200);

    // 4) 手机离线把同一笔账单改成 300 元并联网推送：同一 revision 寄存器形成两个候选。
    const createdAt = new Date().toISOString();
    const mobileOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: device.libraryId,
      planId: device.planId,
      replicaId: 'mobile:offline-phone',
      replicaSeq: 1,
      actorMemberId: device.ownerMemberId,
      writes: [
        {
          register,
          value: {
            occurredOn: '2031-05-01',
            phaseId: null,
            phaseAuto: true,
            category: '餐饮',
            paymentMethod: '现金',
            payerId: device.ownerMemberId,
            amountCents: 30000,
            amountCnyCents: 30000,
            currency: 'CNY',
            fxRate: null,
            unitBasis: 'per_item',
            unitPriceCents: null,
            quantity: null,
            splitMode: 'equal',
            participants: [device.ownerMemberId],
            shares: { [device.ownerMemberId]: 30000 },
            note: '手机改的 300 元',
            attachmentIds: [],
            relatedExpenseId: null,
            budgetItemId: null,
            nodeKey: null,
            createdAt,
          },
        },
      ],
      knowledge: mobileOfflineState.knowledge,
      maxLamport: mobileOfflineState.maxLamport,
    });
    const push = await api()
      .post('/api/sync/v1/push')
      .set({ Authorization: `Bearer ${device.deviceToken}` })
      .send({ ops: [mobileOp] });
    expect(push.status).toBe(200);
    expect(push.body['results'][0]['status']).toBe('accepted');

    // 5) 冲突期间：账单列表与结算都不包含这笔冲突账单；数据库行标记 sync_conflict=1（旧内容保留用于对照）。
    const listDuring = await api().get(`/api/plans/${device.planId}/expenses`).set(owner);
    expect(listDuring.status).toBe(200);
    expect(listDuring.body).toEqual([]);
    const settlementDuring = await api().get(`/api/plans/${device.planId}/settlement`).set(owner);
    expect(settlementDuring.status).toBe(200);
    expect(settlementDuring.body).toMatchObject({ team_total: 0, balances: [], transfers: [], balanced: true, complete: false });
    const summaryDuring = await api()
      .get(`/api/plans/${device.planId}/expenses/summary?group=category`)
      .set(owner);
    expect(summaryDuring.status).toBe(200);
    expect(summaryDuring.body['groups'].reduce((sum: number, g: { total: number }) => sum + g.total, 0)).toBe(0);
    const rowDuring = await harness.db.query<Record<string, unknown>>(
      'SELECT amount, sync_conflict, deleted_at FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(Number(rowDuring.rows[0]?.['amount'])).toBe(20000);
    expect(Number(rowDuring.rows[0]?.['sync_conflict'])).toBe(1);

    // 6) 冲突页列出两个候选；显式选择手机候选后恢复列表与结算，并采用所选内容。
    const listed = await api().get(`/api/plans/${device.planId}/sync-commands/conflicts`).set(owner);
    expect(listed.status).toBe(200);
    const conflicts = listed.body['conflicts'] as Array<{
      conflict_id: string;
      register: string;
      candidates: Array<{ opId: string; value: unknown }>;
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.register).toBe(register);
    expect(collectExpenseConflicts(conflicts)).toEqual({ expenseIds: new Set([expenseId]), hasUnknown: false });
    const chosen = conflicts[0]!.candidates.find(
      (candidate) => (candidate.value as { note?: string }).note === '手机改的 300 元',
    );
    expect(chosen).toBeTruthy();
    const resolve = await api()
      .post(`/api/plans/${device.planId}/sync-commands/conflicts/${conflicts[0]!.conflict_id}/resolve`)
      .set(owner)
      .send({ chosen_candidate_id: chosen!.opId });
    expect(resolve.status).toBe(200);
    expect(resolve.body['resolved']).toBe(true);

    const listAfter = await api().get(`/api/plans/${device.planId}/expenses`).set(owner);
    expect(listAfter.status).toBe(200);
    expect(listAfter.body).toHaveLength(1);
    expect(listAfter.body[0]).toMatchObject({ id: expenseId, amount: 30000, note: '手机改的 300 元' });
    const settlementAfter = await api().get(`/api/plans/${device.planId}/settlement`).set(owner);
    expect(settlementAfter.status).toBe(200);
    expect(settlementAfter.body).toMatchObject({
      team_total: 30000,
      balances: [{ member_id: device.ownerMemberId, due: 30000, paid: 30000, net: 0 }],
      transfers: [],
      balanced: true,
      complete: true,
    });
    const rowAfter = await harness.db.query<Record<string, unknown>>(
      'SELECT sync_conflict FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(Number(rowAfter.rows[0]?.['sync_conflict'])).toBe(0);
  });
});
