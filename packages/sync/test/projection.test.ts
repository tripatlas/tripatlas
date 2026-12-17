import { describe, expect, it } from 'vitest';

import {
  authorOp,
  createMergeState,
  planRegisterPath,
  memberRegisterPath,
  itineraryVersionRegisterPath,
  expenseRegisterPath,
  attachmentRegisterPath,
  projectPlan,
  applyOp,
  deriveAdminPlanReadModel,
  deriveExpenseAttachmentIds,
  deriveOwnerUserId,
  derivePlanProjectionColumns,
  derivePlanSearchText,
  deriveProjectionRevision,
  derivePublicRosterJson,
  computePlanShareCacheTag,
  PROJECTION_ETAG_DOMAIN,
  PROJECTION_REVISION_DOMAIN,
} from '../src/index';
import type { CanonicalValue, SyncOp } from '../src/index';

const LIBRARY_ID = 'lib_projection_test';
const PLAN_ID = 'plan_projection_1';

function makeState() {
  replicaSeq.clear();
  return createMergeState({ libraryId: LIBRARY_ID });
}

let opCounter = 0;
const replicaSeq = new Map<string, number>();

/** 构造合法操作：默认每次使用新副本（并发独立写）；同一 replicaId 连续调用自动递增序号与因果前沿。 */
function opWith(
  writes: Array<{ register: string; value: CanonicalValue }>,
  options: { replicaId?: string; opId?: string } = {},
): SyncOp {
  opCounter += 1;
  const replicaId = options.replicaId ?? `replica-${opCounter}`;
  const seq = (replicaSeq.get(replicaId) ?? 0) + 1;
  replicaSeq.set(replicaId, seq);
  return authorOp({
    protocolVersion: 1,
    mergeRulesVersion: 1,
    libraryId: LIBRARY_ID,
    planId: PLAN_ID,
    replicaId,
    replicaSeq: seq,
    actorMemberId: 'm-owner',
    writes,
    knowledge: { frontier: seq > 1 ? { [replicaId]: seq - 1 } : {}, sparse: [] },
    maxLamport: seq > 1 ? seq - 1 : 0,
    opId: options.opId ?? `op_projection_${opCounter}`,
  });
}

function applyAll(state: ReturnType<typeof makeState>, ops: SyncOp[]): void {
  for (const op of ops) {
    const result = applyOp(state, op);
    expect(result.status).toBe('applied');
  }
}

function basePlanOps(): SyncOp[] {
  return [
    opWith(
      [
      { register: planRegisterPath('title'), value: '成都四日' },
      { register: planRegisterPath('origin'), value: '上海' },
      { register: planRegisterPath('destinations'), value: ['成都', '都江堰'] },
      { register: planRegisterPath('dates'), value: { from: '2026-05-01', to: '2026-05-04' } },
      { register: planRegisterPath('travelers'), value: 2 },
      { register: planRegisterPath('budget'), value: { minYuan: 1000, maxYuan: 2500 } },
      { register: planRegisterPath('preferences'), value: { pace: '慢', food: ['火锅'] } },
      { register: planRegisterPath('memberRoles'), value: ['owner', 'participant'] },
      { register: planRegisterPath('accommodationStandard'), value: '舒适型' },
      { register: planRegisterPath('notes'), value: '带伞 和 防晒' },
      { register: planRegisterPath('lifecycle'), value: { deleted: false, deletedAt: null } },
      { register: planRegisterPath('activeVersionId'), value: 'ver-1' },
      { register: memberRegisterPath('mem-owner', 'profile'), value: { displayName: '我', seq: 1 } },
      { register: memberRegisterPath('mem-owner', 'role'), value: 'owner' },
      { register: memberRegisterPath('mem-owner', 'lifecycle'), value: { status: 'active' } },
      { register: memberRegisterPath('mem-b', 'profile'), value: { displayName: '小李', seq: 2 } },
      { register: memberRegisterPath('mem-b', 'role'), value: 'participant' },
      { register: memberRegisterPath('mem-b', 'lifecycle'), value: { status: 'active' } },
      { register: memberRegisterPath('mem-c', 'profile'), value: { displayName: '已离开', seq: 3 } },
      { register: memberRegisterPath('mem-c', 'role'), value: 'participant' },
      { register: memberRegisterPath('mem-c', 'lifecycle'), value: { status: 'left' } },
      {
        register: itineraryVersionRegisterPath('ver-1', 'content'),
        value: {
          title: '成都四日', dayCount: 4, data: { title: '成都四日' }, phases: [],
          fingerprint: `sha256:${'a'.repeat(64)}`, contractVersion: '2.0', rendererVersion: '1.5',
          source: 'manual', importLevel: 'L1', note: null, createdByMemberId: 'mem-owner',
        },
      },
      { register: itineraryVersionRegisterPath('ver-1', 'lifecycle'), value: { deleted: false, deletedAt: null } },
      ],
      { replicaId: 'replica-a', opId: 'op_base_plan' },
    ),
  ];
}

describe('projection contract: search text and roster', () => {
  it('search_text formula concatenates title, origin, destinations, notes with single spaces', () => {
    expect(derivePlanSearchText({
      title: '  成都  四日 ',
      origin: '上海',
      destinations: ['成都', ' 都江堰 ', ''],
      notes: '带伞',
    })).toBe('成都 四日 上海 成都 都江堰 带伞'.toLowerCase());
    expect(derivePlanSearchText({ title: null, origin: '  ', destinations: [], notes: null })).toBe('');
    expect(derivePlanSearchText({ title: 'ＡＢＣ', notes: 'X' })).toBe('ａｂｃ x');
  });

  it('public roster includes active members ordered by seq then memberId, with conflict/missing placeholders', () => {
    const json = derivePublicRosterJson([
      { memberId: 'm2', displayName: '乙', seq: 2, role: 'participant', status: 'active' },
      { memberId: 'm1', displayName: '甲', seq: 1, role: 'owner', status: 'active' },
      { memberId: 'm3', displayName: '丁', seq: 1, role: 'participant', status: 'active' },
      { memberId: 'm4', displayName: '离开', seq: 0, status: 'left' },
      { memberId: 'm5', displayName: null, displayNameConflict: true, seq: 4, status: 'active' },
      { memberId: 'm6', displayName: null, seq: null, seqConflict: true, status: 'active' },
      { memberId: 'm7', displayName: '状态冲突', seq: 0, status: 'conflict' },
    ]);
    expect(JSON.parse(json)).toEqual([
      { display_name: '甲' },
      { display_name: '丁' },
      { display_name: '乙' },
      { display_name: '（冲突待解决）' },
      { display_name: '（未命名成员）' },
    ]);
  });

  it('owner_user_id requires exactly one active owner member with a linked account', () => {
    const members = [
      { memberId: 'm-owner', displayName: '我', seq: 1, role: 'owner' as const, status: 'active' as const },
      { memberId: 'm-admin', displayName: '管', seq: 2, role: 'admin' as const, status: 'active' as const },
      { memberId: 'm-left', displayName: '离', seq: 3, role: 'owner' as const, status: 'left' as const },
    ];
    expect(deriveOwnerUserId(members, { 'm-owner': 'u-1', 'm-admin': 'u-2' })).toBe('u-1');
    // 缺失账号链接 / 空白 / 多 owner / 无 owner / owner 生命周期冲突 → null
    expect(deriveOwnerUserId(members, { 'm-admin': 'u-2' })).toBeNull();
    expect(deriveOwnerUserId(members, { 'm-owner': '   ' })).toBeNull();
    expect(deriveOwnerUserId([
      ...members,
      { memberId: 'm-owner-2', displayName: '二', seq: 4, role: 'owner' as const, status: 'active' as const },
    ], { 'm-owner': 'u-1', 'm-owner-2': 'u-3' })).toBeNull();
    expect(deriveOwnerUserId([
      { memberId: 'm-owner', displayName: '我', seq: 1, role: 'owner' as const, status: 'conflict' as const },
    ], { 'm-owner': 'u-1' })).toBeNull();
  });
});

describe('projection contract: PlanProjection columns', () => {
  it('derives plan columns deterministically from registers and account links', () => {
    const state = makeState();
    applyAll(state, basePlanOps());
    const projection = projectPlan(state, PLAN_ID);
    const columns = derivePlanProjectionColumns(projection, { accountLinks: { 'mem-owner': 'account-1' } });

    expect(columns.name).toBe('成都四日');
    expect(columns.origin).toBe('上海');
    expect(columns.destinations).toEqual(['成都', '都江堰']);
    expect(columns.destinations_json).toBe('["成都","都江堰"]');
    expect(columns.start_date).toBe('2026-05-01');
    expect(columns.end_date).toBe('2026-05-04');
    expect(columns.headcount).toBe(2);
    expect(columns.budget_low_cents).toBe(100000);
    expect(columns.budget_high_cents).toBe(250000);
    expect(columns.roles).toEqual(['owner', 'participant']);
    expect(columns.roles_json).toBe('["owner","participant"]');
    expect(columns.preferences_json).toBe('{"food":["火锅"],"pace":"慢"}');
    expect(columns.accommodation_standard).toBe('舒适型');
    expect(columns.notes).toBe('带伞 和 防晒');
    expect(columns.active_version_id).toBe('ver-1');
    expect(columns.active_version_status).toBe('active');
    expect(columns.status).toBe('active');
    expect(columns.deleted_at).toBeNull();
    expect(columns.owner_user_id).toBe('account-1');
    expect(columns.public_roster_json).toBe('[{"display_name":"我"},{"display_name":"小李"}]');
    expect(columns.search_text).toBe(derivePlanSearchText({
      title: '成都四日', origin: '上海', destinations: ['成都', '都江堰'], notes: '带伞 和 防晒',
    }));
    expect(columns.member_count).toBe(2);
    expect(columns.revision).toBe(deriveProjectionRevision(projection));
    expect(columns.revision).toBeGreaterThanOrEqual(0);
    expect(Number.isSafeInteger(columns.revision)).toBe(true);
    expect(columns.projection_etag).toMatch(/^sha256:[0-9a-f]{64}$/);
    // 同投影重复派生完全一致
    const again = derivePlanProjectionColumns(projectPlan(state, PLAN_ID), { accountLinks: { 'mem-owner': 'account-1' } });
    expect(again).toEqual(columns);
  });

  it('revision and etag change when any register or conflict changes; domains are separated', () => {
    const state = makeState();
    applyAll(state, basePlanOps());
    const before = projectPlan(state, PLAN_ID);
    const beforeColumns = derivePlanProjectionColumns(before);

    // 并发写入 plan/title 形成冲突：冲突字段不参与 search_text，revision 改变。
    const conflictOp = opWith(
      [{ register: 'plan/title', value: '冲突标题' }],
      { replicaId: 'replica-other', opId: 'op_conflict_title' },
    );
    const result = applyOp(state, conflictOp);
    expect(result.status).toBe('applied');
    const after = projectPlan(state, PLAN_ID);
    const afterColumns = derivePlanProjectionColumns(after);
    expect(afterColumns.name).toBeNull();
    expect(afterColumns.search_text).not.toContain('成都四日');
    expect(afterColumns.search_text).not.toContain('冲突标题');
    expect(afterColumns.revision).not.toBe(beforeColumns.revision);
    expect(afterColumns.projection_etag).not.toBe(beforeColumns.projection_etag);
    // 冲突候选 opId 排序不影响结果
    expect(derivePlanProjectionColumns(projectPlan(state, PLAN_ID))).toEqual(afterColumns);
    expect(PROJECTION_REVISION_DOMAIN).not.toBe(PROJECTION_ETAG_DOMAIN);
  });

  it('deleted lifecycle derives archived status and deleted_at', () => {
    const state = makeState();
    applyAll(state, basePlanOps());
    const deleteOp = opWith(
      [{ register: planRegisterPath('lifecycle'), value: { deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' } }],
      { replicaId: 'replica-a' },
    );
    expect(applyOp(state, deleteOp).status).toBe('applied');
    const columns = derivePlanProjectionColumns(projectPlan(state, PLAN_ID));
    expect(columns.status).toBe('archived');
    expect(columns.deleted_at).toBe('2026-06-01T00:00:00.000Z');
    expect(columns.lifecycle).toBe('deleted');
  });
});

describe('projection contract: share cache tag, admin read model and receipts projection', () => {
  it('share cache tag changes when plan profile, roster or itinerary version changes', () => {
    const base = {
      planRevision: 1,
      name: '成都四日',
      subtitle: null,
      origin: '上海',
      destinationsJson: '["成都"]',
      headcount: 2,
      startDate: '2026-05-01',
      endDate: '2026-05-04',
      days: 4,
      publicRosterJson: '[{"display_name":"我"}]',
      deletedAt: null,
      itineraryVersionId: 'ver-1',
    };
    const tag = computePlanShareCacheTag(base);
    expect(tag).toMatch(/^[0-9a-f]{64}$/);
    expect(computePlanShareCacheTag({ ...base })).toBe(tag);
    // 仅版本 ID 不变，但计划资料 / 花名册 / revision 变化 → 标签必须变化。
    expect(computePlanShareCacheTag({ ...base, name: '新名字' })).not.toBe(tag);
    expect(computePlanShareCacheTag({ ...base, publicRosterJson: '[{"display_name":"我"},{"display_name":"小李"}]' })).not.toBe(tag);
    expect(computePlanShareCacheTag({ ...base, planRevision: 2 })).not.toBe(tag);
    expect(computePlanShareCacheTag({ ...base, itineraryVersionId: 'ver-2' })).not.toBe(tag);
  });

  it('admin read model derives counts and flags from projection', () => {
    const state = makeState();
    applyAll(state, [
      ...basePlanOps(),
      opWith([
        { register: itineraryVersionRegisterPath('ver-2', 'content'), value: {
          title: '第二版', dayCount: 3, data: {}, phases: [], fingerprint: `sha256:${'b'.repeat(64)}`,
          contractVersion: '2.0', rendererVersion: '1.5', source: 'manual', importLevel: 'L0',
          note: null, createdByMemberId: 'mem-owner',
        } },
        { register: itineraryVersionRegisterPath('ver-2', 'lifecycle'), value: { deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' } },
        { register: expenseRegisterPath('exp-1', 'revision'), value: {
          occurredOn: '2026-05-01', phaseId: null, phaseAuto: true, category: '餐饮', paymentMethod: '微信',
          payerId: 'mem-owner', amountCents: 1000, amountCnyCents: 1000, currency: 'CNY', fxRate: null,
          unitBasis: 'per_group', unitPriceCents: null, quantity: null, splitMode: 'equal',
          participants: ['mem-owner'], shares: { 'mem-owner': 1000 }, note: null, attachmentIds: [],
          relatedExpenseId: null, budgetItemId: null, nodeKey: null, createdAt: '2026-05-01T00:00:00.000Z',
        } },
        { register: expenseRegisterPath('exp-1', 'lifecycle'), value: { deleted: false, deletedAt: null } },
        { register: expenseRegisterPath('exp-2', 'revision'), value: {
          occurredOn: '2026-05-02', phaseId: null, phaseAuto: true, category: '餐饮', paymentMethod: '微信',
          payerId: 'mem-owner', amountCents: 500, amountCnyCents: 500, currency: 'CNY', fxRate: null,
          unitBasis: 'per_group', unitPriceCents: null, quantity: null, splitMode: 'equal',
          participants: ['mem-owner'], shares: { 'mem-owner': 500 }, note: null, attachmentIds: [],
          relatedExpenseId: null, budgetItemId: null, nodeKey: null, createdAt: '2026-05-02T00:00:00.000Z',
        } },
        { register: expenseRegisterPath('exp-2', 'lifecycle'), value: { deleted: true, deletedAt: '2026-06-02T00:00:00.000Z' } },
      ]),
    ]);
    const projection = projectPlan(state, PLAN_ID);
    const model = deriveAdminPlanReadModel(projection, { accountLinks: { 'mem-owner': 'account-1' } });
    expect(model.plan_id).toBe(PLAN_ID);
    expect(model.member_count).toBe(2);
    expect(model.itinerary_version_count).toBe(1); // ver-2 已墓碑，ver-1 可见
    expect(model.has_expenses).toBe(true);
    expect(model.owner_user_id).toBe('account-1');
    expect(model.revision).toBe(deriveProjectionRevision(projection));
  });

  it('expenses.receipts_json projection filters conflicted metadata and tombstoned attachments', () => {
    const state = makeState();
    const attachmentMeta = (name: string) => ({
      fileName: name, mimeType: 'image/png', byteSize: 3, sha256: `sha256:${'c'.repeat(64)}`,
      createdAt: '2026-05-01T00:00:00.000Z',
    });
    const changeOp = opWith(
      [
        { register: attachmentRegisterPath('att-1', 'meta'), value: attachmentMeta('a.png') },
        { register: attachmentRegisterPath('att-2', 'meta'), value: attachmentMeta('b.png') },
        { register: attachmentRegisterPath('att-2', 'lifecycle'), value: { deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' } },
        { register: attachmentRegisterPath('att-3', 'meta'), value: attachmentMeta('c.png') },
        { register: expenseRegisterPath('exp-1', 'revision'), value: {
          occurredOn: '2026-05-01', phaseId: null, phaseAuto: true, category: '餐饮', paymentMethod: '微信',
          payerId: 'mem-owner', amountCents: 1000, amountCnyCents: 1000, currency: 'CNY', fxRate: null,
          unitBasis: 'per_group', unitPriceCents: null, quantity: null, splitMode: 'equal',
          participants: ['mem-owner'], shares: { 'mem-owner': 1000 }, note: null,
          attachmentIds: ['att-1', 'att-2', 'att-missing'],
          relatedExpenseId: null, budgetItemId: null, nodeKey: null, createdAt: '2026-05-01T00:00:00.000Z',
        } },
      ],
    );
    expect(applyOp(state, changeOp).status).toBe('applied');
    // att-3 元数据冲突（另一操作写同名 meta）
    const conflictMeta = opWith(
      [{ register: attachmentRegisterPath('att-3', 'meta'), value: attachmentMeta('c2.png') }],
      { replicaId: 'replica-att2', opId: 'op_attach_conflict' },
    );
    expect(applyOp(state, conflictMeta).status).toBe('applied');
    const projection = projectPlan(state, PLAN_ID);
    // att-1 保留，att-2 墓碑排除，att-missing 缺失排除。
    expect(deriveExpenseAttachmentIds(projection, 'exp-1')).toEqual(['att-1']);
  });
});
