/**
 * 费用面板 · 实际记账区块（渲染器机制）。
 * 覆盖：预算概览与实际并列、按天明细的关联账单差额、分类汇总同类别实际、
 * 逐笔实际记账（含手动 / 未关联 / 行程外）、筛选交集为空、无 actuals 时导出不出现实际内容。
 */
import { describe, expect, it } from 'vitest';

import {
  buildRenderContext,
  renderCostActualSection,
  renderCostDetail,
  renderCostOverviewMeta,
  renderCostSummary,
  renderCostTypeSummary,
  renderTripHtml,
  type CostActuals,
} from '../../src/renderer/index.js';
import { loadMigratedTrip } from '../helpers/fixture.js';

const ctx = buildRenderContext();
const baseTrip = loadMigratedTrip();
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

describe('费用面板 · 实际记账区块', () => {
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

  it('按天明细：天头给预算均价与当天实际；关联预算项显示已记与差额', () => {
    const html = renderCostDetail(ctx, baseTrip, { day_no: day1.day_no }, makeActuals());
    expect(html).toContain('D1');
    expect(html).toContain('实际 ¥123.45');
    expect(html).toContain(`data-budget-id="${day1Food.id}"`);
    expect(html).toContain('已记 ¥123.45');
    // 没有关联账单的预算项不出现「已记」。
    expect((html.match(/已记 /g) ?? []).length).toBe(1);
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

  it('实际记账区块逐笔列出全部账单：手动记账 / 购物 / 行程外都可见', () => {
    const actuals = makeActuals({
      entries: [
        ...makeActuals().entries,
        { day_no: day1.day_no, date: day1.date, category: '购物', amount: 8800, note: '买特产' },
        { date: '2030-01-09', category: '娱乐', amount: 2600, note: '行程外看演出' },
      ],
    });
    const html = renderCostActualSection(ctx, baseTrip, undefined, actuals);
    expect(html).toContain('data-testid="cost-actuals"');
    expect(html).toContain('4 笔 · ¥287.45');
    expect(html).toContain('买特产');
    expect(html).toContain('行程外');
    expect(html).toContain('2030-01-09');
    expect(html).toContain('行程外看演出');
    expect(html).toContain('关联预算：餐饮');
    expect(html).toContain('未关联');
    expect(html).toContain('张三');
  });

  it('原预算项已不存在时按未关联提示，不报错', () => {
    const html = renderCostActualSection(ctx, baseTrip, undefined, {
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
    expect(html).toContain('原预算项已变更');
    expect(html).toContain('¥10');
  });

  it('筛选交集为空：明细与实际区块都输出空态，概览计数归零', () => {
    const filter = { day_no: 99 };
    const detail = renderCostDetail(ctx, baseTrip, filter, makeActuals());
    expect(detail).toContain('当前筛选下没有预算条目');
    expect(detail).not.toContain('已记 ');
    const actual = renderCostActualSection(ctx, baseTrip, filter, makeActuals());
    expect(actual).toContain('当前筛选下还没有记账');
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

  it('不注入 actuals 时（导出 / 分享）可见内容不出现实际记账区块', () => {
    const exported = renderTripHtml(baseTrip);
    expect(exported.replace(/<script[\s\S]*?<\/script>/g, '')).not.toContain('实际记账');
    expect(exported).not.toContain('已记账单金额');
    expect(exported).toContain('<div id="costactual" class="costactual-slot"></div>');
  });
});
