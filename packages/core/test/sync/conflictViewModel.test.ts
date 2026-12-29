import { describe, expect, it } from 'vitest';

import {
  buildSyncConflictView,
  buildSyncConflictViews,
  collectExpenseConflicts,
  describeSyncRegisterPath,
  formatSyncConflictValue,
  summarizeSyncConflictValue,
} from '../../src/sync/conflictViewModel';

const origin = (replicaId: string, replicaSeq: number) => ({ replicaId, replicaSeq });

it('按解码后的账单 ID 去重，区分其他实体和未知冲突', () => {
  const rows = ['expense/a~1b/revision', 'expense/a~1b/lifecycle', 'expense/b/lifecycle',
    'plan/title', 'attachment/b/lifecycle'].map((register) => ({ register }));
  expect(collectExpenseConflicts(rows)).toEqual({ expenseIds: new Set(['a/b', 'b']), hasUnknown: false });
  expect(collectExpenseConflicts([...rows, { register: 'expense/c/future' }])).toEqual({
    expenseIds: new Set(['a/b', 'b']), hasUnknown: true,
  });
});

describe('冲突视图模型', () => {
  it('解析计划寄存器路径并生成中文标签', () => {
    expect(describeSyncRegisterPath('plan/title')).toEqual({
      kind: 'plan',
      entityId: null,
      field: 'title',
      fieldLabel: '计划标题',
      label: '计划标题',
    });
    const member = describeSyncRegisterPath('member/mem~1a/profile');
    expect(member.kind).toBe('member');
    expect(member.entityId).toBe('mem/a');
    expect(member.fieldLabel).toBe('成员资料');
    expect(member.label).toContain('成员 mem/a');
    expect(describeSyncRegisterPath('unknown/x/y').kind).toBe('unknown');
    expect(describeSyncRegisterPath('plan/notAField').kind).toBe('unknown');
    expect(describeSyncRegisterPath('').kind).toBe('unknown');
  });

  it('构造计划标题冲突视图并保留全部候选', () => {
    const view = buildSyncConflictView({
      conflictId: 'cf_abc',
      planId: 'plan-1',
      register: 'plan/title',
      candidates: [
        { opId: 'op-1', origin: origin('r1', 3), value: '云南七日游', valueHash: 'h1' },
        { opId: 'op-2', origin: origin('r2', 5), value: '云南八日游', valueHash: 'h2' },
      ],
    });
    expect(view.conflictId).toBe('cf_abc');
    expect(view.registerKind).toBe('plan');
    expect(view.title).toBe('计划标题存在并发修改');
    expect(view.canResolve).toBe(true);
    expect(view.candidates).toHaveLength(2);
    expect(view.candidates[0]).toMatchObject({
      candidateId: 'op-1',
      opId: 'op-1',
      value: '云南七日游',
      valueHash: 'h1',
    });
    expect(view.candidates[0]?.summary).toBe('计划标题：云南七日游');
    expect(view.candidates[0]?.originLabel).toContain('r1');
    expect(view.candidates[0]?.originLabel).toContain('3');
    expect(view.recommendedCandidateId).toBeNull();
    expect(view.resolutionHint).toContain('选择');
  });

  it('preferredCandidateId 只接受存在的候选', () => {
    const input = {
      conflictId: 'cf_1',
      planId: 'p',
      register: 'plan/notes',
      candidates: [
        { opId: 'a', origin: origin('r', 1), value: 'A', valueHash: 'ha' },
        { opId: 'b', origin: origin('r', 2), value: null },
      ],
    };
    expect(buildSyncConflictView(input, { preferredCandidateId: 'b' }).recommendedCandidateId).toBe('b');
    expect(buildSyncConflictView(input, { preferredCandidateId: 'missing' }).recommendedCandidateId).toBeNull();
    expect(buildSyncConflictView(input).candidates[1]?.valueHash).toBe('');
    const single = buildSyncConflictView({ ...input, candidates: [input.candidates[0]!] });
    expect(single.canResolve).toBe(false);
    expect(single.resolutionHint).toContain('不足两个');
  });

  it('候选原始值安全格式化：空值、普通值、不可序列化对象都有兜底', () => {
    expect(formatSyncConflictValue(undefined)).toBe('（空）');
    expect(formatSyncConflictValue({ title: '成都四日', days: 4 })).toBe(
      JSON.stringify({ title: '成都四日', days: 4 }, null, 2),
    );
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(formatSyncConflictValue(cyclic)).toBe('（无法展示的内容）');
  });

  it('批量构造视图时按冲突 ID 应用推荐候选并保持顺序', () => {
    const views = buildSyncConflictViews(
      [
        {
          conflictId: 'cf_a',
          planId: 'p',
          register: 'plan/dates',
          candidates: [
            { opId: 'a1', origin: origin('r1', 1), value: { from: '2026-05-01', to: '2026-05-07' }, valueHash: 'h' },
            { opId: 'a2', origin: origin('r2', 1), value: { from: null, to: null }, valueHash: 'h' },
          ],
        },
        {
          conflictId: 'cf_b',
          planId: 'p',
          register: 'plan/budget',
          candidates: [
            { opId: 'b1', origin: origin('r1', 2), value: { minYuan: 1000, maxYuan: 3000 }, valueHash: 'h' },
            { opId: 'b2', origin: origin('r2', 2), value: { minYuan: null, maxYuan: 5000 }, valueHash: 'h' },
          ],
        },
      ],
      { preferredCandidateByConflictId: { cf_b: 'b2' } },
    );
    expect(views.map((view) => view.conflictId)).toEqual(['cf_a', 'cf_b']);
    expect(views[0]?.recommendedCandidateId).toBeNull();
    expect(views[1]?.recommendedCandidateId).toBe('b2');
    expect(views[0]?.candidates[0]?.summary).toBe('日期：2026-05-01 至 2026-05-07');
    expect(views[0]?.candidates[1]?.summary).toBe('日期：未定 至 未定');
    expect(views[1]?.candidates[0]?.summary).toContain('¥1000');
    expect(views[1]?.candidates[1]?.summary).toContain('未设下限');
  });

  it('按寄存器类别生成可读摘要', () => {
    expect(
      summarizeSyncConflictValue('member', 'profile', { displayName: '小王', seq: 2 }),
    ).toBe('显示名「小王」，顺序 2');
    expect(summarizeSyncConflictValue('member', 'role', 'admin')).toBe('角色：admin');
    expect(summarizeSyncConflictValue('member', 'lifecycle', { status: 'left' })).toBe('成员已离开');
    expect(summarizeSyncConflictValue('member', 'lifecycle', { status: 'active' })).toBe('成员正常');

    expect(summarizeSyncConflictValue('plan', 'lifecycle', { deleted: true, deletedAt: '2026-01-01' })).toBe(
      '已删除（进入回收站）',
    );
    expect(summarizeSyncConflictValue('plan', 'lifecycle', { deleted: false, deletedAt: null })).toBe('未删除');
    expect(summarizeSyncConflictValue('plan', 'destinations', ['大理', '丽江'])).toBe('目的地：大理、丽江');
    expect(summarizeSyncConflictValue('plan', 'origin', '上海')).toBe('出发地：上海');
    expect(summarizeSyncConflictValue('plan', 'travelers', 4)).toBe('同行人数：4');
    expect(summarizeSyncConflictValue('plan', 'notes', null)).toBe('备注：（空）');

    expect(
      summarizeSyncConflictValue('itineraryVersion', 'content', {
        title: '滇西环线',
        dayCount: 7,
        fingerprint: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      }),
    ).toBe('行程「滇西环线」· 7 天 · 指纹 sha256:0123456789a…');
    expect(
      summarizeSyncConflictValue('expense', 'revision', {
        occurredOn: '2026-05-02',
        category: '餐饮',
        amountCnyCents: 12850,
        note: '团队晚餐',
      }),
    ).toBe('账单 2026-05-02 · 餐饮 · ¥128.50 · 团队晚餐');
    expect(
      summarizeSyncConflictValue('expense', 'lifecycle', { deleted: true, deletedAt: null }),
    ).toBe('已删除（进入回收站）');
    expect(
      summarizeSyncConflictValue('attachment', 'meta', { fileName: '门票.png', byteSize: 2048 }),
    ).toBe('附件「门票.png」· 2048 字节');
    expect(
      summarizeSyncConflictValue('attachment', 'lifecycle', { deleted: false, deletedAt: null }),
    ).toBe('未删除');

    const long = summarizeSyncConflictValue('unknown', null, 'x'.repeat(300));
    expect(long.length).toBeLessThanOrEqual(160);
    expect(long.endsWith('…')).toBe(true);
  });
});
