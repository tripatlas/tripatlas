import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  memberRegisterPath,
  planRegisterPath,
} from '@tripatlas/sync';
import { createHarness, registerUser, createPlan, type Harness } from './helpers/harness.js';
import {
  rebuildLibraryProjection,
  runProjectionMaintenance,
  verifyLibraryProjection,
} from '../src/modules/syncLibrary/projectionMaintenance.js';

function buildLocalRegisters(ownerMemberId: string, title: string): Record<string, unknown> {
  return {
    [planRegisterPath('title')]: title,
    [planRegisterPath('origin')]: '昆明',
    [planRegisterPath('destinations')]: ['大理'],
    [planRegisterPath('dates')]: { from: null, to: null },
    [planRegisterPath('travelers')]: 2,
    [planRegisterPath('budget')]: { minYuan: null, maxYuan: null },
    [planRegisterPath('preferences')]: {},
    [planRegisterPath('accommodationStandard')]: null,
    [planRegisterPath('memberRoles')]: [],
    [planRegisterPath('notes')]: null,
    [planRegisterPath('lifecycle')]: { deleted: false, deletedAt: null },
    [planRegisterPath('activeVersionId')]: null,
    [memberRegisterPath(ownerMemberId, 'profile')]: { displayName: '投影测试用户', seq: 0 },
    [memberRegisterPath(ownerMemberId, 'role')]: 'owner',
    [memberRegisterPath(ownerMemberId, 'lifecycle')]: { status: 'active' },
  };
}

describe('投影维护与一致性校验（TODO 6.5）', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;
  let planId: string;
  let ownerMemberId: string;
  let libraryId: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    harness = await createHarness();
    const user = await registerUser(harness, 'projection@example.com');
    ownerToken = user.token;
    ownerUserId = user.userId;
    const plan = await createPlan(harness, ownerToken, '投影维护计划');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;

    const credRes = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set(auth(ownerToken))
      .send({ label: '投影维护设备' });
    expect(credRes.status).toBe(201);
    const deviceToken = credRes.body.token as string;

    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'projection-manifest' });
    expect(begin.status).toBe(201);
    libraryId = begin.body.library_id as string;

    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: begin.body.binding_session_id,
        preview_token: begin.body.preview_token,
        manifest_hash: 'projection-manifest',
        local_plans: { [planId]: buildLocalRegisters(ownerMemberId, '投影基线标题') },
      });
    expect(preview.status).toBe(200);

    const confirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: begin.body.binding_session_id,
        preview_token: begin.body.preview_token,
        manifest_hash: 'projection-manifest',
        preview_hash: preview.body.preview_hash,
      });
    expect(confirm.status).toBe(200);
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('校验通过、检测漂移并在重建后恢复投影与状态', async () => {
    const initial = await verifyLibraryProjection(harness.db, libraryId);
    expect(initial.ok).toBe(true);
    expect(initial.checked_plans).toBe(1);
    expect(initial.issues).toEqual([]);

    await harness.db.exec("UPDATE plans SET name = ?, revision = ? WHERE id = ?", [
      '被篡改的计划名',
      999999,
      planId,
    ]);
    await harness.db.exec('UPDATE plan_members SET display_name = ? WHERE plan_id = ? AND member_id = ?', [
      '被篡改成员',
      planId,
      ownerMemberId,
    ]);
    await harness.db.exec(
      `INSERT INTO sync_conflicts
        (library_id, plan_id, register, conflict_id, candidates_json, status, resolution_op_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, 'open', NULL, ?, ?, NULL)`,
      [libraryId, planId, 'plan/title', 'cf_fake_conflict', '[]', new Date().toISOString(), new Date().toISOString()],
    );

    const drifted = await verifyLibraryProjection(harness.db, libraryId);
    expect(drifted.ok).toBe(false);
    const codes = drifted.issues.map((issue) => issue.code);
    expect(codes).toContain('plan_name_mismatch');
    expect(codes).toContain('plan_revision_mismatch');
    expect(codes).toContain('member_display_name_mismatch');
    expect(codes).toContain('conflicts_mismatch');

    const rebuilt = await runProjectionMaintenance(harness.db, {
      libraryId,
      apply: true,
    });
    expect(rebuilt.applied).toBe(true);
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.libraries[0]?.ok).toBe(true);

    const planRow = await harness.db.query<{ name: string; revision: number }>(
      'SELECT name, revision FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow.rows[0]?.name).toBe('投影基线标题');
    expect(Number(planRow.rows[0]?.revision)).not.toBe(999999);

    const memberRow = await harness.db.query<{ display_name: string }>(
      'SELECT display_name FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, ownerMemberId],
    );
    expect(memberRow.rows[0]?.display_name).toBe('投影测试用户');

    const conflictRows = await harness.db.query<{ conflict_id: string }>(
      'SELECT conflict_id FROM sync_conflicts WHERE library_id = ? AND plan_id = ?',
      [libraryId, planId],
    );
    expect(conflictRows.rows.some((row) => row.conflict_id === 'cf_fake_conflict')).toBe(false);

    const audit = await harness.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE action = 'sync.projection.rebuild' AND target_id = ?",
      [libraryId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
  });

  it('状态行缺失时可从操作日志重放校验并重建状态', async () => {
    await harness.db.exec('DELETE FROM sync_library_states WHERE library_id = ?', [libraryId]);
    const replayed = await verifyLibraryProjection(harness.db, libraryId);
    expect(replayed.ok).toBe(true);

    const rebuilt = await rebuildLibraryProjection(harness.db, libraryId);
    expect(rebuilt.ok).toBe(true);
    const state = await harness.db.query<{ library_id: string }>(
      'SELECT library_id FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    expect(state.rows.length).toBe(1);

    const finalVerify = await verifyLibraryProjection(harness.db, libraryId);
    expect(finalVerify.ok).toBe(true);
    expect(finalVerify.issues).toEqual([]);
  });
});
