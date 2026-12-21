import { describe, expect, it } from 'vitest';
import {
  buildTripFullEditPrompt,
  buildTripPatchPrompt,
  buildTripPatchRepairPrompt,
  compileStoredTrip,
  compileTrip,
  isTripV1,
  normalizeStoredTrip,
  parseTripPatchOutput,
  parseTripPatchValue,
  prepareStoredTrip,
  sliceTripForEdit,
  summarizeTripPatch,
  TRIP_PATCH_JSON_SCHEMA,
  tripPlanContextFromPlan,
  validateTrip,
  type Trip,
} from '../../src/trip/index.js';
import type { TripData } from '../../src/types/trip.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../../src/trip/golden/zhangjiajie.js';

function golden(): Trip {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
}

describe('行程局部编辑切片与补丁解析', () => {
  it('sliceTripForEdit 只挑相关天与涉及地点，并附上全部住宿与预算摘要', () => {
    const slice = sliceTripForEdit(golden(), ZHANGJIAJIE_PLAN, '把第二天下午的袁家界改成慢慢走');
    expect(slice.related_days).toEqual([2]);
    expect(slice.days.map((d) => d.title)).toEqual([golden().days[1]?.title]);
    expect(Object.keys(slice.places)).toContain('yuanjiajie');
    expect(Object.keys(slice.places)).not.toContain('tianmen-cable');
    expect(slice.nights.map((n) => n.day_no)).toEqual([1, 2, 3]);
    expect(slice.budget.low).toBe(1325);
    expect(slice.budget.high).toBe(1994);
    expect(slice.budget.status).toBe('within');
    // 标题、决策要点与全部提醒随切片下发，追加类修改不需要也不应该整组覆盖
    expect(slice.title).toBe(golden().title);
    expect(slice.summary).toEqual(golden().summary);
    expect(slice.reminders).toEqual(golden().reminders);
  });

  it('追加提醒/要点用 addReminder/addSummary，不覆盖原有内容', () => {
    const base = golden();
    const originalReminders = base.reminders ?? [];
    const originalSummary = base.summary ?? [];
    const parsed = parseTripPatchValue(
      {
        reply: '加一条防滑提醒和一个决策要点',
        ops: [
          {
            op: 'addReminder',
            reminder: { category: '穿衣', text: '袁家界栈道慢走，建议穿防滑徒步鞋' },
          },
          { op: 'addSummary', items: ['第二天袁家界放慢节奏，不赶点'] },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.reminders).toHaveLength(originalReminders.length + 1);
    expect(parsed.trip.reminders?.slice(0, originalReminders.length)).toEqual(originalReminders);
    expect(parsed.trip.reminders?.at(-1)).toEqual({
      category: '穿衣',
      text: '袁家界栈道慢走，建议穿防滑徒步鞋',
    });
    expect(parsed.trip.summary).toHaveLength(originalSummary.length + 1);
    expect(parsed.trip.summary?.slice(0, originalSummary.length)).toEqual(originalSummary);
    // 重复提醒被忽略，非法类别被拒绝
    const dup = parseTripPatchValue(
      {
        ops: [{ op: 'addReminder', reminder: { category: '穿衣', text: '袁家界栈道慢走，建议穿防滑徒步鞋' } }],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: parsed.trip },
    );
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.trip.reminders).toHaveLength(parsed.trip.reminders?.length ?? 0);
    const bad = parseTripPatchValue(
      { ops: [{ op: 'addReminder', reminder: { category: '随便', text: '不存在的类别' } }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('TRIP_PATCH_INVALID');
  });

  it('无天数线索时给全部天；点名地点名时带上对应天', () => {
    const all = sliceTripForEdit(golden(), ZHANGJIAJIE_PLAN, '整体节奏太赶了');
    expect(all.related_days).toEqual([1, 2, 3, 4]);
    const byPlace = sliceTripForEdit(golden(), ZHANGJIAJIE_PLAN, '天门山那段能不能轻松点');
    expect(byPlace.related_days).toContain(4);
    const byChineseDay = sliceTripForEdit(golden(), ZHANGJIAJIE_PLAN, '第三天下午别太累');
    expect(byChineseDay.related_days).toEqual([3]);
  });

  it('buildTripPatchPrompt 只要求输出补丁，不包含无关天的内容', () => {
    const prompt = buildTripPatchPrompt({
      plan: ZHANGJIAJIE_PLAN,
      version_no: 2,
      current_trip: golden(),
      extra_requirements: '把第二天下午的袁家界改成慢慢走',
    });
    expect(prompt).toContain('"version_no":2');
    expect(prompt).toContain('相关切片');
    expect(prompt).toContain('addReminder');
    expect(prompt).toContain('不要用 setReminders 覆盖已有提醒');
    expect(prompt).toContain(golden().title);
    expect(prompt).toContain('d2-1');
    expect(prompt).toContain('"ops"');
    expect(prompt).not.toContain('D1 长沙');
    expect(prompt).not.toContain(golden().days[0]?.title ?? '__never__');
    expect(TRIP_PATCH_JSON_SCHEMA['required']).toEqual(['ops']);
  });

  it('parseTripPatchValue 应用合法 ops 并重新编译视图与预算', () => {
    const base = golden();
    const parsed = parseTripPatchValue(
      {
        reply: '第二天下午改走杨家界慢线',
        ops: [
          { op: 'setStepDo', step_id: 'd2-3', do: '杨家界慢慢走，看天然长城' },
          { op: 'updatePlace', place_id: 'senlin', patch: { rating: { verdict: '必去', evidence: '峰林核心' } } },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.reply).toContain('杨家界');
    expect(parsed.ops).toHaveLength(2);
    expect(parsed.trip.days[1]?.steps[2]?.do).toBe('杨家界慢慢走，看天然长城');
    expect(parsed.view.days[1]?.slots.afternoon).toContain('杨家界慢慢走');
    expect(parsed.view.ratings['senlin']?.verdict).toBe('必去');
    // 基准行程不被补丁污染
    expect(base.days[1]?.steps[2]?.do).not.toBe('杨家界慢慢走，看天然长城');
  });

  it('拒绝把整份行程当补丁、拒绝未知步骤和不满足约束的修改', () => {
    const base = golden();
    const blockingCode = (result: ReturnType<typeof parseTripPatchValue>): string | undefined =>
      result.ok ? undefined : result.issues.find((i) => i.severity === 'blocking')?.code;
    const asTrip = parseTripPatchValue(base, { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(asTrip.ok).toBe(false);
    if (!asTrip.ok) {
      expect(blockingCode(asTrip)).toBe('TRIP_PATCH_SHAPE');
      expect(asTrip.parsed).toBe(true);
    }

    const unknown = parseTripPatchValue(
      { reply: '', ops: [{ op: 'setStepDo', step_id: 'nope', do: 'x' }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(blockingCode(unknown)).toBe('TRIP_PATCH_INVALID');
      expect(unknown.parsed).toBe(true);
    }

    const breaksReturn = parseTripPatchValue(
      { reply: '', ops: [{ op: 'setStepMove', step_id: 'd4-4', move: null }] },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(breaksReturn.ok).toBe(false);
    if (!breaksReturn.ok) expect(breaksReturn.message).toContain('校验未通过');

    const empty = parseTripPatchValue({ reply: '无需修改', ops: [] }, { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(empty.ok).toBe(true);
  });

  it('parseTripPatchOutput 处理代码围栏与语法错误', () => {
    const base = golden();
    const raw = '```json\n{"reply":"改标题","ops":[{"op":"setTitle","title":"张家界 4 日慢游"}]}\n```';
    const ok = parseTripPatchOutput(raw, { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.trip.title).toBe('张家界 4 日慢游');
    // 说明文字里出现方括号时仍以完整 JSON 容器为准，不能误取说明文字或对象内部的 ops 数组。
    const withBrackets = parseTripPatchOutput(
      '修改如下[共1处说明]：\n```json\n{"reply":"改标题","ops":[{"op":"setTitle","title":"张家界 5 日慢游"}]}\n```',
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(withBrackets.ok).toBe(true);
    if (withBrackets.ok) {
      expect(withBrackets.reply).toBe('改标题');
      expect(withBrackets.trip.title).toBe('张家界 5 日慢游');
    }
    const codeOf = (result: ReturnType<typeof parseTripPatchOutput>): string | undefined =>
      result.ok ? undefined : result.issues.find((i) => i.severity === 'blocking')?.code;
    const bad = parseTripPatchOutput('{not json', { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(codeOf(bad)).toBe('TRIP_PATCH_NO_JSON');
    // 合法 JSON 但不是补丁（多余的说明文字无法解析时返回 NO_JSON；能解析出错误结构时返回语法/形状错误）
    const syntax = parseTripPatchOutput('{"reply":"x",}', { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) {
      expect(codeOf(syntax)).toBe('TRIP_PATCH_SYNTAX');
      expect(syntax.parsed).toBe(true);
    }
    const none = parseTripPatchOutput('我建议这样改……', { plan: ZHANGJIAJIE_PLAN, base_trip: base });
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(codeOf(none)).toBe('TRIP_PATCH_NO_JSON');
      expect(none.parsed).toBe(false);
    }
  });

  it('失败结果带 failure_kind 分类，便于界面提示与统计', () => {
    const base = golden();
    const options = { plan: ZHANGJIAJIE_PLAN, base_trip: base };
    const kindOf = (result: ReturnType<typeof parseTripPatchOutput>): string | undefined =>
      result.ok ? undefined : result.failure_kind;
    expect(kindOf(parseTripPatchOutput('我建议这样改……', options))).toBe('no_json');
    expect(kindOf(parseTripPatchOutput('{"reply":"x",}', options))).toBe('syntax');
    expect(kindOf(parseTripPatchValue({ ops: 'not-json' }, options))).toBe('shape');
    expect(kindOf(parseTripPatchValue(base as unknown, options))).toBe('shape');
    expect(
      kindOf(parseTripPatchValue({ ops: [{ op: 'setStepDo', step_id: 'nope', do: 'x' }] }, options)),
    ).toBe('invalid_op');
    expect(
      kindOf(parseTripPatchValue({ ops: [{ op: 'setStepMove', step_id: 'd4-4', move: null }] }, options)),
    ).toBe('validation');
  });

  it('宽容解析：接受单条 op 对象、根数组、字符串化 ops 与包装对象', () => {
    const base = golden();
    const options = { plan: ZHANGJIAJIE_PLAN, base_trip: base };
    const single = parseTripPatchValue(
      { reply: '改标题', ops: { op: 'setTitle', title: '张家界慢游' } },
      options,
    );
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.ops).toHaveLength(1);
      expect(single.trip.title).toBe('张家界慢游');
    }
    const rootArray = parseTripPatchOutput(
      '```json\n[{"op":"setTitle","title":"张家界五日"}]\n```',
      options,
    );
    expect(rootArray.ok).toBe(true);
    if (rootArray.ok) {
      expect(rootArray.ops).toHaveLength(1);
      expect(rootArray.reply).toBe('');
      expect(rootArray.trip.title).toBe('张家界五日');
    }
    const stringified = parseTripPatchValue(
      { ops: JSON.stringify([{ op: 'setTitle', title: '张家界六日' }]) },
      options,
    );
    expect(stringified.ok).toBe(true);
    if (stringified.ok) expect(stringified.trip.title).toBe('张家界六日');
    const wrapped = parseTripPatchValue(
      { result: { reply: '包装', ops: [{ op: 'setTitle', title: '张家界七日' }] } },
      options,
    );
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) expect(wrapped.trip.title).toBe('张家界七日');
  });

  it('summarizeTripPatch 汇总改动天、处数与类别，定位步骤所属天', () => {
    const base = golden();
    const summary = summarizeTripPatch(
      [
        { op: 'setStepDo', step_id: 'd2-3', do: '杨家界慢慢走' },
        { op: 'addReminder', reminder: { category: '穿衣', text: '穿防滑鞋' } },
        { op: 'setNight', day_no: 3, night: base.days[2]?.night ?? null },
      ],
      base,
    );
    expect(summary.total).toBe(3);
    expect(summary.day_nos).toEqual([2, 3]);
    expect(summary.labels).toEqual(['步骤正文', '新增提醒', '住宿安排']);
    expect(summary.text).toContain('第 2、3 天');
    expect(summary.text).toContain('3 处');
    const empty = summarizeTripPatch([], base);
    expect(empty.total).toBe(0);
    expect(empty.text).toContain('没有');
  });

  it('buildTripPatchRepairPrompt 带上原要求、上一次输出与问题清单', () => {
    const text = buildTripPatchRepairPrompt({
      requirement: '把第二天下午改成杨家界慢线',
      raw_output: '第二天改为杨家界，其余不变。',
      issues: [{ path: 'ops', message: '缺少 ops 数组' }],
    });
    expect(text).toContain('把第二天下午改成杨家界慢线');
    expect(text).toContain('第二天改为杨家界，其余不变。');
    expect(text).toContain('ops：缺少 ops 数组');
    expect(text).toContain('{"reply":"一句话说明改了什么","ops"');
    const fallback = buildTripPatchRepairPrompt({ message: '没有找到 JSON' });
    expect(fallback).toContain('没有找到 JSON');
    expect(fallback).toContain('（无）');
    const prompt = buildTripPatchPrompt({
      plan: ZHANGJIAJIE_PLAN,
      version_no: 1,
      current_trip: golden(),
      extra_requirements: '改标题',
    });
    expect(prompt).toContain('【输出示例');
    expect(prompt).toContain('"reply"');
    const full = buildTripFullEditPrompt({
      plan: ZHANGJIAJIE_PLAN,
      version_no: 2,
      current_trip: golden(),
      extra_requirements: '整体放慢节奏',
    });
    expect(full).toContain('整体放慢节奏');
    expect(full).toContain('"version_no":2');
    expect(full).toContain('完整行程 JSON');
  });
});

describe('行程存储真源的编译与校验', () => {
  it('compileStoredTrip 编译真源并拒绝旧 TripData 视图', () => {
    const compiled = compileStoredTrip(golden(), ZHANGJIAJIE_PLAN);
    expect(compiled.trip.v).toBe(1);
    expect(compiled.view.days).toHaveLength(4);
    expect(compiled.phases.map((p) => p.name)).toEqual(['武陵源区 2 晚', '张家界市区 1 晚']);
    expect(compiled.provenance.steps['d2-2']?.segment_id).toBe('d2-2');
    expect(compiled.provenance.segments['__stay-1']?.step_id).toBeNull();
    const legacyView = compiled.view as unknown;
    expect(isTripV1(legacyView)).toBe(false);
    expect(() => compileStoredTrip(legacyView, ZHANGJIAJIE_PLAN)).toThrow(/行程数据格式无效/);
    expect(() => prepareStoredTrip(legacyView, ZHANGJIAJIE_PLAN)).toThrow();
  });

  it('prepareStoredTrip 拒绝 blocking 问题并规范化可修复的缺省字段', () => {
    const broken = golden();
    broken.days[0]!.steps[0]!.id = 'd1-2';
    expect(() => prepareStoredTrip(broken, ZHANGJIAJIE_PLAN)).toThrow(/行程校验未通过/);

    const messy = golden() as unknown as Record<string, unknown>;
    (messy['extra_root'] as unknown) = 'drop me';
    const normalized = normalizeStoredTrip(messy, ZHANGJIAJIE_PLAN) as Trip & Record<string, unknown>;
    expect(normalized['extra_root']).toBeUndefined();
    expect(normalized.days[0]?.steps[0]?.id).toBe('d1-1');
    expect(() => compileTrip(normalized, ZHANGJIAJIE_PLAN)).not.toThrow();
  });

  it('tripPlanContextFromPlan 兼容在线/本地/AI 快照字段，缺省日期时天数为 0', () => {
    const online = tripPlanContextFromPlan({
      title: '长沙到张家界 4 日游',
      origin: '长沙',
      destinations_json: '["张家界"]',
      start_date: '2026-12-24',
      end_date: '2026-12-27',
      headcount: 1,
      budget_low_cents: 100000,
      budget_high_cents: 200000,
    });
    expect(online.days).toBe(4);
    expect(online.travelers).toBe(1);
    expect(online.budget_min_yuan).toBe(1000);
    expect(online.budget_max_yuan).toBe(2000);
    expect(online.destinations).toEqual(['张家界']);

    const local = tripPlanContextFromPlan({
      name: '周末游',
      origin: '上海',
      destinations: ['杭州'],
      date_from: '2026-05-01',
      date_to: '2026-05-02',
      travelers: 2,
      budget_min: 500,
      budget_max: 1500,
    });
    expect(local.title).toBe('周末游');
    expect(local.days).toBe(2);
    expect(local.travelers).toBe(2);
    expect(local.budget_min_yuan).toBe(500);

    const blank = tripPlanContextFromPlan({ name: '还没定日期' });
    expect(blank.days).toBe(0);
    expect(blank.origin).toBe('');
    // 计划未定天数/出发地时不阻断合法行程（天数由行程自身决定）
    const issues = validateTrip(golden(), blank);
    expect(issues.filter((i) => i.severity === 'blocking')).toEqual([]);
  });

  it('编译视图可直接被旧 TripData 渲染链路接受', () => {
    const { view } = compileStoredTrip(golden(), ZHANGJIAJIE_PLAN);
    const legacy: TripData = view;
    expect(legacy.contract_version).toBeTruthy();
    expect(legacy.segments.every((s) => typeof s.mode_label === 'string' && s.mode_label.length > 0)).toBe(true);
    expect(legacy.meta.nights).toBe(3);
    expect(legacy.overview.kpis.length).toBeGreaterThan(0);
  });
});
