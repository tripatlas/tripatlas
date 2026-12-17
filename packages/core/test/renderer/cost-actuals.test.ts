/**
 * 费用面板 · 逐笔账单并入预算明细（渲染器机制）。
 * 覆盖：预算概览与实际并列、按天明细的关联账单/差额、当天其他记账与其他日期记账、
 * 隐藏未记账开关、节点顺序与账单时间排序、筛选交集为空、无 actuals 时导出不出现实际内容。
 */
import { describe, expect, it } from 'vitest';

import { planDayNodes } from '../../src/live/index.js';
import {
  buildRenderContext,
  renderCostDetail,
  renderCostOverviewMeta,
  renderCostSummary,
  renderCostTypeSummary,
  renderTripHtml,
  type CostActuals,
} from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const ctx = buildRenderContext();
const baseTrip = loadReferenceTrip();
const day1 = baseTrip.days[0]!;
const day2 = baseTrip.days[1]!;
const day1Food = baseTrip.budget_items.find(
  (item) => item.day_no === day1.day_no && item.category === '餐饮',
)!;

function makeActuals(overrides: Partial<CostActuals> = {}): CostActuals {
  return {
    header: '实际记账',
    note: '实际记账 = 已记账单金额，与预算估算分开统计、不相加。',
    entries: [
      {
        day_no: day1.day_no,
        date: day1.date,
        category: '餐饮',
        amount: 12345,
        note: '午饭',
        paid_by: '张三',
        budget_item_id: day1Food.id,
      },
      {
        day_no: day2.day_no,
        date: day2.date,
        category: '住宿',
        amount: 5000,
        note: '第一晚住宿',
      },
    ],
    ...overrides,
  };
}

describe('费用面板 · 账单并入预算明细', () => {
  it('概览：预算均价为主、区间与人均为次；有实际数据时并列实际已记，没有时不出现', () => {
    const without = renderCostSummary(ctx, baseTrip);
    expect(without).toContain('¥19,350');
    expect(without).toContain('¥14,180');
    expect(without).toContain('¥24,520');
    expect(without).toContain('¥6,450');
    expect(without).not.toContain('实际记账');

    const withActuals = renderCostSummary(ctx, baseTrip, undefined, makeActuals());
    expect(withActuals).toContain('实际记账');
    expect(withActuals).toContain('¥173.45');
    expect(withActuals).toContain('2 笔');
  });

  it('按天明细：天头给预算均价与当天实际；关联账单内嵌在预算行内，标出已记与差额', () => {
    const html = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no }, makeActuals());
    expect(html).toContain('D1');
    expect(html).toContain('实际 ¥123.45');
    expect(html).toContain(`data-budget-id="${day1Food.id}"`);
    expect(html).toContain('已记 ¥123.45');
    // 没有关联账单的预算项不出现「已记」。
    expect((html.match(/已记 /g) ?? []).length).toBe(1);
    // 关联账单嵌在预算行的 costitem-acts 内，付款人只作为 title 提示。
    expect(html).toMatch(
      new RegExp(`data-budget-id="${day1Food.id}"[\\s\\S]*?costitem-acts[\\s\\S]*?午饭`),
    );
    expect(html).toContain('title="付款人：张三"');
    expect(html).not.toContain('>张三<');
    expect(html).not.toContain('costitem-node');
  });

  it('关联账单超过预算均价时标出超支，低于时标出结余', () => {
    const over = renderCostDetail(ctx, baseTrip, undefined, {
      ...makeActuals(),
      entries: [
        {
          day_no: day1.day_no,
          date: day1.date,
          category: day1Food.category,
          amount: day1Food.high * 100 + 5000,
          note: '超支午饭',
          budget_item_id: day1Food.id,
        },
      ],
    });
    expect(over).toContain('超 ');
    const ok = renderCostDetail(ctx, baseTrip, undefined, makeActuals());
    expect(ok).toContain('余 ');
  });

  it('全部账单都可见：未关联账单进「当天其他记账」，日期不命中行程的进「其他日期记账」', () => {
    const actuals = makeActuals({
      entries: [
        ...makeActuals().entries,
        { day_no: day1.day_no, date: day1.date, category: '购物', amount: 8800, note: '买特产' },
        { date: '2030-01-09', category: '娱乐', amount: 2600, note: '行程外看演出' },
      ],
    });
    const html = renderCostDetail(ctx, baseTrip, undefined, actuals);
    expect(html).toContain('买特产');
    expect(html).toContain('¥88');
    expect(html).toContain('当天其他记账');
    expect(html).toContain('第一晚住宿');
    expect(html).toContain('其他日期记账');
    expect(html).toContain('2030-01-09');
    expect(html).toContain('行程外看演出');
    expect(html).not.toContain('costactual');
    expect(html).not.toContain('>未关联<');
  });

  it('原预算项已不存在时归入当天其他记账，不报错也不丢账', () => {
    const html = renderCostDetail(ctx, baseTrip, undefined, {
      ...makeActuals(),
      entries: [
        {
          day_no: day1.day_no,
          date: day1.date,
          category: '餐饮',
          amount: 1000,
          note: '旧链接',
          budget_item_id: 'b-missing',
        },
      ],
    });
    expect(html).toContain('当天其他记账');
    expect(html).toContain('旧链接');
    expect(html).toContain('¥10');
  });

  it('筛选交集为空：明细输出空态，概览计数归零', () => {
    const filter = { day_no: 99 };
    const detail = renderCostDetail(ctx, baseTrip, filter, makeActuals());
    expect(detail).toContain('当前筛选下没有预算条目');
    expect(detail).not.toContain('已记 ');
    const meta = renderCostOverviewMeta(ctx, baseTrip, filter, makeActuals());
    expect(meta).toContain('预算项 <b>0</b> 项');
    expect(meta).toContain('账单 <b>0</b> 笔');
  });

  it('分类汇总：同类别实际在筛选日期范围内求和（含未关联账单）', () => {
    const html = renderCostTypeSummary(ctx, baseTrip, { day_no: day1.day_no }, makeActuals());
    const rows = html.match(/<div class="costcatrow">[\s\S]*?<\/div>/g) ?? [];
    const food = rows.find((row) => row.includes('>餐饮<'))!;
    const hotel = rows.find((row) => row.includes('>住宿<'))!;
    expect(food).toContain('实 ¥123.45');
    expect(hotel).toContain('—');
  });

  it('预算行按节点时间顺序排列：绑定节点按 planDayNodes 顺序，未绑定/未知节点排当天最后', () => {
    const day = baseTrip.days[0]!;
    const nodes = planDayNodes(baseTrip, day);
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    const makeItem = (id: string, name: string, nodeKey?: string) => ({
      ...day1Food,
      id,
      item: name,
      low: 10,
      high: 20,
      ...(nodeKey ? { node_key: nodeKey } : {}),
    });
    const unboundBase = { ...day1Food };
    delete (unboundBase as { node_key?: string }).node_key;
    const late = makeItem('bx-late', '后节点项目', last.key);
    const unbound = { ...unboundBase, id: 'bx-unbound', item: '无节点项目', low: 10, high: 20 };
    const early = makeItem('bx-early', '先节点项目', first.key);
    const trip = {
      ...baseTrip,
      budget_items: [
        ...baseTrip.budget_items.filter((item) => item.day_no !== day.day_no),
        late,
        unbound,
        early,
      ],
    };
    const html = renderCostDetail(ctx, trip, { day_no: day.day_no });
    expect(html).toContain('先节点项目');
    expect(html).toContain('后节点项目');
    expect(html).toContain('无节点项目');
    expect(html.indexOf('先节点项目')).toBeLessThan(html.indexOf('后节点项目'));
    expect(html.indexOf('后节点项目')).toBeLessThan(html.indexOf('无节点项目'));
  });

  it('预算行内嵌账单与当天其他记账都按 occurred_on 升序（同日保持原顺序）', () => {
    const actuals = makeActuals({
      entries: [
        {
          day_no: day1.day_no,
          date: '2027-05-02',
          category: '餐饮',
          amount: 100,
          note: '后记',
          budget_item_id: day1Food.id,
        },
        {
          day_no: day1.day_no,
          date: '2027-05-01',
          category: '餐饮',
          amount: 200,
          note: '先记',
          budget_item_id: day1Food.id,
        },
        { day_no: day1.day_no, date: '2027-05-02', category: '购物', amount: 300, note: '其他后记' },
        { day_no: day1.day_no, date: '2027-05-01', category: '购物', amount: 400, note: '其他先记' },
      ],
    });
    const html = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no }, actuals);
    expect(html.indexOf('先记')).toBeLessThan(html.indexOf('后记'));
    expect(html.indexOf('其他先记')).toBeLessThan(html.indexOf('其他后记'));
  });

  it('同一天账单按创建时间升序（接口倒序返回时当天其他记账也按记账先后排列）', () => {
    const actuals = makeActuals({
      entries: [
        {
          day_no: day1.day_no,
          date: '2027-05-01',
          created_at: '2027-05-01T08:00:02.000Z',
          category: '其他',
          amount: 200,
          note: '当天后记',
        },
        {
          day_no: day1.day_no,
          date: '2027-05-01',
          created_at: '2027-05-01T08:00:01.000Z',
          category: '其他',
          amount: 100,
          note: '当天先记',
        },
      ],
    });
    const html = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no }, actuals);
    expect(html.indexOf('当天先记')).toBeLessThan(html.indexOf('当天后记'));
  });

  it('隐藏未记账开关：带 actuals 才出现；打开后隐藏无账单预算行，全隐藏时给出空态', () => {
    const withActuals = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no }, makeActuals());
    expect(withActuals).toContain('costdetail-chip');
    expect(withActuals).toContain('隐藏未记账（');
    expect(withActuals).toContain('data-cspent="1"');
    expect(withActuals).toContain('aria-pressed="false"');

    const other = baseTrip.budget_items.find(
      (item) => item.day_no === day1.day_no && item.id !== day1Food.id,
    )!;
    const hidden = renderCostDetail(
      ctx,
      baseTrip,
      { day_no: day1.day_no, hide_unspent: true },
      makeActuals(),
    );
    expect(hidden).toContain('aria-pressed="true"');
    expect(hidden).toContain(`data-budget-id="${day1Food.id}"`);
    expect(hidden).not.toContain(`data-budget-id="${other.id}"`);

    const allHidden = renderCostDetail(
      ctx,
      baseTrip,
      { day_no: day1.day_no, category: '住宿', hide_unspent: true },
      makeActuals(),
    );
    expect(allHidden).toContain('当前筛选下没有已记账条目');
    expect(allHidden).not.toContain('data-budget-id');

    const withoutActuals = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no });
    expect(withoutActuals).not.toContain('costdetail-chip');
    expect(withoutActuals).toContain('费用明细');
  });

  it('不注入 actuals 时（导出 / 分享）可见内容不出现实际记账区块', () => {
    const exported = renderTripHtml(baseTrip);
    expect(exported.replace(/<script[\s\S]*?<\/script>/g, '')).not.toContain('实际记账');
    expect(exported).not.toContain('已记账单金额');
    expect(exported).toContain('id="costdetail"');
    expect(exported).not.toContain('costactual');
    expect(exported).toContain('费用明细');
  });
});
