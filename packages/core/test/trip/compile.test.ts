import { describe, expect, it } from 'vitest';
import {
  applyTripOps,
  compileTrip,
  normalizeTrip,
  parseTripOutput,
  validateTrip,
  buildTripGenerationPrompt,
  TRIP_JSON_SCHEMA,
} from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';
import { planDayNodes } from '../../src/live/index.js';
import { renderTripHtml, buildMapPayload } from '../../src/renderer/index.js';

describe('行程编译器（张家界黄金样例）', () => {
  it('黄金样例通过语义校验并零 blocking 编译', () => {
    const issues = validateTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN);
    expect(issues.filter((i) => i.severity === 'blocking')).toEqual([]);
    expect(issues.filter((i) => i.code === 'TRIP_PLACE_UNRESOLVED')).toEqual([]);
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(result.view.days).toHaveLength(4);
    expect(result.view.places.every((p) => p.geo_status === 'unresolved')).toBe(true);
    expect(result.view.place_infos['senlin']?.guide_url).toBeUndefined();
    const html = renderTripHtml(result.view, { layout: 'standalone' });
    expect(html).toContain('张家界');
    const map = buildMapPayload(result.view);
    expect(map.places.length).toBeGreaterThan(8);
  });

  it('住宿按 night 聚合为武陵源 2 晚 + 市区 1 晚，阶段一致', () => {
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(result.stays.map((s) => `${s.area}:${s.nights}`)).toEqual(['武陵源区:2', '张家界市区:1']);
    expect(result.stays.every((s) => !s.hotels || s.hotels.every((h) => !/示例|自行预订|附近酒店/.test(h)))).toBe(true);
    expect(result.phases.map((p) => `${p.name}:${p.start_day_no}-${p.end_day_no}`)).toEqual([
      '武陵源区 2 晚:1-3',
      '张家界市区 1 晚:3-4',
    ]);
    expect(result.view.meta.nights).toBe(3);
    expect(result.view.meta.days).toBe(4);
  });

  it('预算由各项确定性汇总，落在 1000–2000 元内且 KPI 不抄用户预算', () => {
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(result.summary.low).toBe(1325);
    expect(result.summary.high).toBe(1994);
    expect(result.budget.status).toBe('within');
    expect(result.budget.message).toContain('1,325');
    const budgetKpi = result.view.overview.kpis.find((k) => k.label === '预算估算');
    expect(budgetKpi?.value).toContain('1,325');
    expect(budgetKpi?.value).toContain('1,994');
    expect(budgetKpi?.hint).not.toBe('1000–2000 元');
  });

  it('预算超上限时如实标记并显示超出金额', () => {
    const tightPlan = { ...ZHANGJIAJIE_PLAN, budget_max_yuan: 1500 };
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), tightPlan);
    expect(result.budget.status).toBe('partial');
    expect(result.budget.over_by).toBe(494);
    expect(result.budget.message).toContain('超出上限');
    const overPlan = { ...ZHANGJIAJIE_PLAN, budget_max_yuan: 1200 };
    const over = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), overPlan);
    expect(over.budget.status).toBe('over');
    expect(over.budget.over_by).toBe(125);
  });

  it('交通方式标签与语义正确：高铁/索道/环保车/大巴/打车/步行', () => {
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    const segs = result.view.segments;
    const labels = segs.map((s) => s.mode_label);
    expect(labels).toContain('高铁');
    expect(labels).toContain('索道');
    expect(labels).toContain('环保车');
    expect(labels).toContain('大巴');
    expect(labels).toContain('打车');
    expect(labels).toContain('步行');
    expect(segs.filter((s) => s.mode === 'air' && /高铁/.test(s.how ?? ''))).toEqual([]);
    const rail = segs.find((s) => s.mode_label === '高铁');
    expect(rail?.mode).toBe('road');
    // D4 完整链条：天门山 → 张家界西站 → 长沙
    const d4 = segs.filter((s) => s.day_no === 4);
    expect(d4.some((s) => s.from_key === 'tianmen' && s.to_key === 'zjj-west')).toBe(true);
    expect(d4.some((s) => s.from_key === 'zjj-west' && s.to_key === 'changsha-city' && s.mode_label === '高铁')).toBe(true);
  });

  it('步骤链不断裂：每天返回当晚住地，第二天从住地出发，节点 key 与 planDayNodes 对齐', () => {
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    for (const day of result.view.days) {
      const segs = result.view.segments.filter((s) => s.day_no === day.day_no);
      const placeKeys = new Set(day.place_keys);
      for (const seg of segs) {
        // 起点允许是出发地或前一晚住地（不要求出现在当天 place_keys）
        expect(seg.to_key).toBeTruthy();
        expect(placeKeys.has(seg.to_key)).toBe(true);
      }
      const nodes = planDayNodes(result.view, day);
      const nodeKeys = new Set(nodes.map((n) => n.key));
      for (const item of result.view.budget_items.filter((b) => b.day_no === day.day_no)) {
        if (item.node_key) expect(nodeKeys.has(item.node_key), `${item.id} ${item.node_key}`).toBe(true);
      }
    }
    // 第 2/3 天从第 1/2 晚真实住地出发；第 4 天从第 3 晚真实住地出发（不再生成 __stay_* 合成地点）
    const seg2 = result.view.segments.find((s) => s.day_no === 2);
    expect(seg2?.from_key).toBe('wly-area');
    const seg3 = result.view.segments.find((s) => s.day_no === 3);
    expect(seg3?.from_key).toBe('wly-area');
    const seg4 = result.view.segments.find((s) => s.day_no === 4);
    expect(seg4?.from_key).toBe('zjj-city');
    expect(result.view.places.some((p) => p.key.startsWith('__stay_'))).toBe(false);
  });

  it('move.from 显式引用出发站时不再合成 __origin，首段从真实地点出发', () => {
    const withFrom: any = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    const firstMove = withFrom.days[0].steps[0].move;
    firstMove.from = 'changsha-south';
    expect(validateTrip(withFrom, ZHANGJIAJIE_PLAN).filter((i) => i.severity === 'blocking')).toEqual([]);
    const normalized = normalizeTrip(withFrom, ZHANGJIAJIE_PLAN);
    expect(normalized.days[0]?.steps[0]?.move?.from).toBe('changsha-south');
    const result = compileTrip(normalized, ZHANGJIAJIE_PLAN);
    expect(result.places['__origin']).toBeUndefined();
    expect(result.view.places.some((place) => place.key === '__origin')).toBe(false);
    const firstSegment = result.view.segments.find((segment) => segment.day_no === 1);
    expect(firstSegment?.from_key).toBe('changsha-south');
    expect(applyTripOps(normalized, [
      { op: 'setStepMove', step_id: normalized.days[0]!.steps[0]!.id, move: { ...firstMove, from: 'changsha-south' } },
    ]).days[0]?.steps[0]?.move?.from).toBe('changsha-south');
    expect(() =>
      applyTripOps(normalized, [
        { op: 'setStepMove', step_id: normalized.days[0]!.steps[0]!.id, move: { ...firstMove, from: 'missing-station' } },
      ]),
    ).toThrow(/出发地点不存在/);
  });

  it('缺少 move.from 的旧数据保留兼容出发地，未知 move.from 被校验拦截', () => {
    const legacy = normalizeTrip(JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)), ZHANGJIAJIE_PLAN);
    const legacyView = compileTrip(legacy, ZHANGJIAJIE_PLAN);
    expect(legacyView.view.places.some((place) => place.key === '__origin')).toBe(true);
    const bad: any = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    bad.days[0].steps[0].move.from = 'missing-station';
    const issues = validateTrip(bad, ZHANGJIAJIE_PLAN);
    expect(issues.some((issue) => issue.code === 'TRIP_MOVE_FROM' && issue.severity === 'blocking')).toBe(true);
  });

  it('parseTripOutput 解析模型输出并走通旧导入校验', () => {
    const raw = `\`\`\`json\n${JSON.stringify(ZHANGJIAJIE_GOLDEN)}\n\`\`\``;
    const parsed = parseTripOutput(raw, { plan: ZHANGJIAJIE_PLAN });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.view.days).toHaveLength(4);
      expect(parsed.budget.status).toBe('within');
      expect(parsed.issues.some((i) => i.severity === 'blocking')).toBe(false);
    }
  });

  it('校验能拦住典型坏数据：缺 night、占位酒店、缺返程、错误天数、未定义地点', () => {
    const bad = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    delete bad.days[0].night;
    bad.places['fake-hotel'] = { name: '张家界火车站附近酒店（示例）', type: 'hotel', city: '张家界' };
    bad.days[3].steps = bad.days[3].steps.slice(0, 2);
    bad.days[2].steps[0].place = 'not-exist';
    const issues = validateTrip(bad, ZHANGJIAJIE_PLAN);
    const codes = issues.filter((i) => i.severity === 'blocking').map((i) => i.code);
    expect(codes).toContain('TRIP_NIGHT_MISSING');
    expect(codes).toContain('TRIP_PLACEHOLDER_HOTEL');
    expect(codes).toContain('TRIP_MISSING_RETURN');
    expect(codes).toContain('TRIP_UNKNOWN_PLACE');
    // 日常编辑/导入以行程自身天数为准；只有显式声明目标天数（生成/新建）时才校验天数一致。
    const relaxedDays = validateTrip(
      { ...ZHANGJIAJIE_GOLDEN, days: ZHANGJIAJIE_GOLDEN.days.slice(0, 3) },
      ZHANGJIAJIE_PLAN,
    );
    expect(relaxedDays.some((i) => i.code === 'TRIP_DAY_COUNT')).toBe(false);
    const wrongDays = validateTrip(
      { ...ZHANGJIAJIE_GOLDEN, days: ZHANGJIAJIE_GOLDEN.days.slice(0, 3) },
      ZHANGJIAJIE_PLAN,
      { expectedDays: 4 },
    );
    expect(wrongDays.some((i) => i.code === 'TRIP_DAY_COUNT' && i.severity === 'blocking')).toBe(true);
  });

  it('2 人出行时 per_person 翻倍、住宿 per_group 不翻倍', () => {
    const plan2 = { ...ZHANGJIAJIE_PLAN, travelers: 2 };
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), plan2);
    const byCat = Object.fromEntries(result.summary.by_category.map((c) => [c.category, [c.low, c.high]]));
    expect(byCat['住宿']).toEqual([270, 480]);
    expect(byCat['餐饮']?.[0]).toBe(2 * 270);
    expect(byCat['城际交通']?.[0]).toBe(2 * 190);
    expect(result.view.meta.travelers).toBe(2);
  });

  it('AI 输出的模型坐标按 source:ai / approximate 保留', () => {
    const withFakeCoords: any = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    withFakeCoords.places.tianmen.coords = { lat: 0, lng: 0, crs: 'gcj02' };
    const parsed = parseTripOutput(`\`\`\`json\n${JSON.stringify(withFakeCoords)}\n\`\`\``, {
      plan: ZHANGJIAJIE_PLAN,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.places.tianmen?.coords).toMatchObject({
      lat: 0,
      lng: 0,
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    const tianmen = parsed.view.places.find((p) => p.key === 'tianmen');
    expect(tianmen?.lat).toBe(0);
    expect(tianmen?.geo_status).toBe('approximate');
    expect(tianmen?.source).toBe('ai');
  });

  it('提示词包含硬规则与结构说明，JSON Schema 覆盖 v1 必填项', () => {
    const prompt = buildTripGenerationPrompt({ plan: ZHANGJIAJIE_PLAN });
    expect(prompt).toContain('硬规则');
    expect(prompt).toContain('night');
    expect(prompt).toContain('rail');
    expect(prompt).toContain('1000');
    expect(prompt).not.toContain('需现场确认');
    const schema = TRIP_JSON_SCHEMA as any;
    expect(schema.properties.v.const).toBe(1);
    expect(schema.properties.days).toBeTruthy();
    expect(schema.properties.places).toBeTruthy();
  });
});
