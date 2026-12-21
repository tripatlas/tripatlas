import { describe, expect, it } from 'vitest';
import {
  normalizeReminderCategory,
  parseTripOutput,
  parseTripPatchOutput,
  prepareStoredTrip,
  summarizeTripPatch,
  type Trip,
} from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../../src/trip/golden/zhangjiajie.js';
import { REAL_MODEL_OUTPUT_SAMPLES } from './realModelSamples.js';

function golden(): Trip {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
}

const patchSamples = REAL_MODEL_OUTPUT_SAMPLES.filter((sample) => sample.promptKey.startsWith('patch-'));

describe('真实模型输出回归：补丁场景', () => {
  it('真实模型补丁回复均可被解析、应用并通过校验', () => {
    for (const sample of patchSamples) {
      const result = parseTripPatchOutput(sample.raw, { plan: ZHANGJIAJIE_PLAN, base_trip: golden() });
      expect(result.ok, `${sample.id}: ${result.ok ? '' : result.message}`).toBe(true);
      if (result.ok) {
        const summary = summarizeTripPatch(result.ops, golden());
        expect(summary.total, sample.id).toBe(result.ops.length);
        expect(result.reply.length, sample.id).toBeGreaterThan(0);
      }
    }
  });

  it('轻松版：改第二天标题/步骤、移除杨家界并追加穿衣提醒', () => {
    const sample = patchSamples.find((item) => item.id === 'patch-casual');
    expect(sample).toBeTruthy();
    const base = golden();
    const result = parseTripPatchOutput(sample!.raw, { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ops.length).toBe(5);
    expect(result.trip.days[1]?.title).toContain('袁家界');
    expect(result.trip.days[1]?.steps.some((step) => step.id === 'd2-3')).toBe(false);
    expect(result.trip.reminders).toHaveLength((base.reminders?.length ?? 0) + 1);
    expect(result.trip.reminders?.at(-1)?.category).toBe('穿衣');
    const summary = summarizeTripPatch(result.ops, base);
    expect(summary.day_nos).toContain(2);
    expect(summary.text).toContain('5 处');
  });

  it('咨询版：只返回回答、空 ops，不改动原行程', () => {
    const sample = patchSamples.find((item) => item.id === 'patch-question');
    expect(sample).toBeTruthy();
    const base = golden();
    const result = parseTripPatchOutput(sample!.raw, { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ops).toEqual([]);
    expect(result.reply).toContain('老人');
    expect(summarizeTripPatch(result.ops, base).total).toBe(0);
    // 空补丁只做结构规范化（例如去掉空 extras），内容保持不变。
    expect(result.trip.title).toBe(base.title);
    expect(result.trip.days).toHaveLength(base.days.length);
    expect(result.trip.reminders).toEqual(base.reminders);
  });
});

const fullSamples = REAL_MODEL_OUTPUT_SAMPLES.filter((sample) => sample.promptKey === 'full-edit');

const CREATE_PLAN = {
  title: '长沙到张家界 4 日游',
  origin: '长沙',
  destinations: ['张家界'],
  date_from: '2026-12-24',
  date_to: '2026-12-27',
  days: 4,
  travelers: 2,
  budget_min_yuan: 1000,
  budget_max_yuan: 2000,
  preferences: ['自然风光', '慢节奏'],
  member_roles: ['成人'],
  accommodation_standard: '舒适型',
  must_visit: ['天门山', '国家森林公园'],
  avoid: ['太早起床'],
  special_needs: '',
  notes: '',
};

describe('真实模型输出回归：整份行程场景', () => {
  it('整份修改样本通过校验并编译；模型自造的提醒分类被归一化为允许分类', () => {
    for (const sample of fullSamples) {
      const parsed = parseTripOutput(sample.raw, { plan: ZHANGJIAJIE_PLAN });
      expect(parsed.ok, `${sample.id}: ${parsed.ok ? '' : parsed.message}`).toBe(true);
      if (!parsed.ok) continue;
      const categories = new Set((parsed.trip.reminders ?? []).map((reminder) => reminder.category));
      expect(categories.has('穿衣')).toBe(true);
      expect([...categories].every((category) => ['订票时机', '避寒', '穿衣', '关键节点', '风险', '吃食'].includes(category))).toBe(true);
      // 导入/整份修改兜底走 prepareStoredTrip，也必须接受同一份输出。
      expect(() => prepareStoredTrip(JSON.parse(sample.raw), ZHANGJIAJIE_PLAN)).not.toThrow();
    }
  });

  it('normalizeReminderCategory 归类真实模型自造分类', () => {
    expect(normalizeReminderCategory('防滑鞋')).toBe('穿衣');
    expect(normalizeReminderCategory('预约门票')).toBe('订票时机');
    expect(normalizeReminderCategory('保暖')).toBe('避寒');
    expect(normalizeReminderCategory('美食')).toBe('吃食');
    expect(normalizeReminderCategory('返程时间')).toBe('关键节点');
    expect(normalizeReminderCategory('无法归类的自造分类')).toBe('风险');
    expect(normalizeReminderCategory('风险')).toBe('风险');
  });

  it('缺失/空白提醒分类不会被容错吞掉，仍由校验拒绝', () => {
    const broken = golden() as unknown as Record<string, unknown>;
    broken['reminders'] = [{ text: '带伞' }, { category: '  ', text: '另一条' }];
    const parsed = parseTripOutput(JSON.stringify(broken), { plan: ZHANGJIAJIE_PLAN });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.failure_kind).toBe('validation');
      expect(parsed.message).toContain('提醒分类不合法');
    }
    expect(() => prepareStoredTrip(broken, ZHANGJIAJIE_PLAN)).toThrow(/提醒分类不合法/);
  });

  it('full-edit：第二天下午改为杨家界慢线并追加防滑鞋提醒', () => {
    const sample = fullSamples.find((item) => item.id === 'full-edit');
    expect(sample).toBeTruthy();
    const parsed = parseTripOutput(sample!.raw, { plan: ZHANGJIAJIE_PLAN });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.title).toContain('长沙到张家界');
    expect(parsed.trip.days[1]?.steps.find((step) => step.id === 'd2-3')?.do).toContain('慢线');
    const shoeReminder = (parsed.trip.reminders ?? []).find((reminder) => reminder.text.includes('鞋底纹路深的防滑鞋'));
    expect(shoeReminder?.category).toBe('穿衣');
    expect(parsed.view.days).toHaveLength(4);
  });

  it('create-full：从零生成样本通过校验并编译出 4 天行程', () => {
    const sample = REAL_MODEL_OUTPUT_SAMPLES.find((item) => item.promptKey === 'create-full');
    expect(sample).toBeTruthy();
    const parsed = parseTripOutput(sample!.raw, { plan: CREATE_PLAN });
    expect(parsed.ok, parsed.ok ? '' : parsed.message).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.v).toBe(1);
    expect(parsed.trip.title).toContain('张家界');
    expect(parsed.trip.days).toHaveLength(4);
    expect(parsed.view.days).toHaveLength(4);
    expect(parsed.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    const categories = new Set((parsed.trip.reminders ?? []).map((reminder) => reminder.category));
    expect([...categories].every((category) => ['订票时机', '避寒', '穿衣', '关键节点', '风险', '吃食'].includes(category))).toBe(true);
    expect(() => prepareStoredTrip(JSON.parse(sample!.raw), CREATE_PLAN)).not.toThrow();
  });
});
