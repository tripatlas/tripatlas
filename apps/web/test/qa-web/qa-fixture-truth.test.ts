/**
 * QA 独立复核 · 回归基线复算（任务 C 数量基线 / 任务 H 回归基线）。
 * ---------------------------------------------------------------
 * 【本文件与实现者的测试完全独立】
 * - 期望值**不是**从实现者的测试文件里抄的，也不是从共享包的 `migrateLegacy`
 * 输出里抄的：数量基线与预算合计先用**原始 fixture JSON 逐项手工累加**
 * 独立算一遍，再与共享包算法的输出对拍；
 * - 阶段推导用共享包的 `deriveStayBases` + `derivePhases` 复算，
 * 并用**手写的精确公式**（阶段推导的住宿基地口径）独立验证区间。
 *
 * 【真源】`src/data/fixtures/` 下的参考样例（旧格式 8 对象）。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { migrateLegacy } from '@tripatlas/shared/migrate';
import { derivePhases, deriveStayBases, findPhaseForDay } from '@tripatlas/shared/phase';
import { summarizeBudget } from '@tripatlas/shared/budget';
import { avgOf, perPerson } from '@tripatlas/shared/money';
import type { LegacyBundle } from '@tripatlas/shared/migrate';

/**
 * 参考 fixture 的路径**不写死**：QA 复核期间源码侧发生过一次并发改名，
 * 用 glob 解析 `src/data/fixtures/` 下唯一的参考样例，避免复核结论被
 * 「文件名漂移」这种与实现质量无关的变更污染。
 */
const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();

if (fixturePaths.length !== 1) {
  throw new Error(
    `期望 src/data/fixtures/ 下恰好 1 个参考样例，实际找到 ${fixturePaths.length} 个：${fixturePaths.join(', ')}`,
  );
}

const fixtureModule = fixtureModules[fixturePaths[0] as string] as
  | { default?: unknown }
  | undefined;
const rawLegacy = (fixtureModule && 'default' in fixtureModule
  ? fixtureModule.default
  : fixtureModule) as LegacyBundle;

const legacy = rawLegacy;

/** 迁移参数与 `src/data/referenceTrip.ts` 的 `REFERENCE_MIGRATE_OPTIONS` 一致（3 人 / 2031 / 同一标题）。 */
const MIGRATE_OPTIONS = {
  travelers: 3,
  title: '合成样例',
  year: 2031,
} as const;

/* ──────────────────────────────────────────────────────────────
 * 1. 数量基线 —— 直接从原始 fixture 统计（不经迁移器）
 * ────────────────────────────────────────────────────────────── */

describe('QA · 数量基线（直接从原始 fixture 统计）', () => {
  it('9 天 / 32 地点 / 38 交通段 / 38 预算项 / 27 餐食 / 24 口碑', () => {
    // 天数：DAYINFO 的键个数
    const dayKeys = Object.keys(legacy.DAYINFO ?? {});
    expect(dayKeys).toHaveLength(9);
    expect(dayKeys.map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // 地点：P 的键个数
    expect(Object.keys(legacy.P ?? {})).toHaveLength(32);

    // 交通段：S 的长度
    expect(legacy.S ?? []).toHaveLength(38);

    // 预算项：COST 的长度
    expect(legacy.COST ?? []).toHaveLength(38);

    // 餐食：MEALS 各天条目数之和
    const mealTotal = Object.values(legacy.MEALS ?? {}).reduce(
      (sum, entries) => sum + entries.length,
      0,
    );
    expect(mealTotal).toBe(27);

    // 口碑：RATE 的键个数
    expect(Object.keys(legacy.RATE ?? {})).toHaveLength(24);
  });

  it('迁移器产出的数量与原始 fixture 完全一致（无丢失、无凭空新增）', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);

    expect(trip.days).toHaveLength(9);
    expect(trip.places).toHaveLength(32);
    expect(trip.segments).toHaveLength(38);
    expect(trip.budget_items).toHaveLength(38);
    expect(Object.keys(trip.meals)).toHaveLength(27);
    expect(Object.keys(trip.ratings)).toHaveLength(24);

    // 迁移器不得丢预算项：逐项金额与原始 COST 一一对应。
    const rawCost = new Map(
      (legacy.COST ?? []).map((row) => [row.item, { low: row.low, high: row.high }]),
    );
    for (const item of trip.budget_items) {
      const raw = rawCost.get(item.item);
      expect(raw, `预算项「${item.item}」必须能在原始 COST 中找到`).toBeDefined();
      expect(item.low).toBe(raw?.low);
      expect(item.high).toBe(raw?.high);
    }
  });
});

/* ──────────────────────────────────────────────────────────────
 * 1b. 年份回归 —— 迁移结果的日期必须落在样例声明的年份，而不是墙上时钟
 * ────────────────────────────────────────────────────────────── */

describe('QA · 年份回归（不得回落到当前系统年份）', () => {
  /**
   * 【背景】共享包迁移器的年份缺省链是
   * `options.year ?? extractYear(title) ?? legacy._source?.year ?? new Date.getFullYear`。
   * 样例的标题被去身份化后**取不到年份**，若没有 `_source.year` 这一级兜底，
   * 就会**回落到墙上时钟** —— 于是回归基线明年自己漂移，且不同消费者
   * （Web / 客户端 / 服务端）产出不同的 TripData，跨仓 diff 必然不为 0。
   *
   * 【本文件的断言】不传 `year`、也不传带年份的标题时，结果**必须**是 2031。
   */
  it('样例自身声明了年份（_source.year）', () => {
    expect((legacy as unknown as { _source?: { year?: number } })._source?.year).toBe(2031);
  });

  it('不传 year、标题里也没有年份时，迁移结果的日期仍落在 2031 年', () => {
    const migrated = migrateLegacy(legacy, { travelers: 3, title: '合成样例' });
    expect(migrated.meta.date_from).toBe('2031-05-01');
    expect(migrated.meta.date_to).toBe('2031-05-09');
    expect(migrated.days).toHaveLength(9);
    for (const day of migrated.days) {
      expect(day.date, `第 ${day.day_no} 天的日期必须落在 2031 年`).toMatch(/^2031-/);
    }
  });

  it('完全不传任何选项时，结果同样落在 2031 年（人数取样例自带的 travelers）', () => {
    const migrated = migrateLegacy(legacy);
    expect(migrated.meta.travelers).toBe(3);
    expect(migrated.meta.date_from).toBe('2031-05-01');
    for (const day of migrated.days) {
      expect(day.date).toMatch(/^2031-/);
    }
  });

  it('显式传入 year 时以显式值为准', () => {
    const migrated = migrateLegacy(legacy, { travelers: 3, title: '合成样例', year: 2030 });
    expect(migrated.meta.date_from).toBe('2030-05-01');
    expect(migrated.meta.date_to).toBe('2030-05-09');
  });
});

/* ──────────────────────────────────────────────────────────────
 * 2. 预算数值基线 —— 先手算，再与共享包算法对拍
 * ────────────────────────────────────────────────────────────── */

describe('QA · 预算数值基线（手算 + 共享包算法双路对拍）', () => {
  it('手算：节俭 14180 / 舒适 24520 / 均价 19350 / 人均 6450', () => {
    let low = 0;
    let high = 0;
    for (const row of legacy.COST ?? []) {
      low += row.low;
      high += row.high;
    }
    // 独立手算
    expect(low).toBe(14180);
    expect(high).toBe(24520);
    // 均价口径：avg = (low + high) / 2，.5 取偶 —— 用共享包的 avgOf 复算
    expect(avgOf(low, high)).toBe(19350);
    // 人均：合计均价 ÷ 3 —— 用共享包的 perPerson 复算
    expect(perPerson(avgOf(low, high), 3)).toBe(6450);
  });

  it('共享包 summarizeBudget 与手算结果一致', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);
    const summary = summarizeBudget(trip.budget_items, 3);

    expect(summary.item_count).toBe(38);
    expect(summary.low).toBe(14180);
    expect(summary.high).toBe(24520);
    expect(summary.avg).toBe(19350);
    expect(summary.per_person).toBe(6450);
    expect(summary.travelers).toBe(3);
    // 逐项均价之和应与合计均价一致（无口径漂移）
    expect(summary.avg_of_items).toBe(summary.avg);
  });

  it('分类别合计：城际交通 6600/11000、住宿 3080/6360、当地交通 1320/2030、门票 700/1090、餐饮 2480/4040', () => {
    // 手算：按原始 COST 的 t 字段分组累加
    const manual = new Map<string, { low: number; high: number }>();
    for (const row of legacy.COST ?? []) {
      const bucket = manual.get(row.t) ?? { low: 0, high: 0 };
      bucket.low += row.low;
      bucket.high += row.high;
      manual.set(row.t, bucket);
    }
    expect(manual.get('城际交通')).toEqual({ low: 6600, high: 11000 });
    expect(manual.get('住宿')).toEqual({ low: 3080, high: 6360 });
    expect(manual.get('当地交通')).toEqual({ low: 1320, high: 2030 });
    expect(manual.get('门票')).toEqual({ low: 700, high: 1090 });
    expect(manual.get('餐饮')).toEqual({ low: 2480, high: 4040 });

    // 与共享包 summarizeBudgetByCategory 对拍（顺序固定为 固定类别顺序）
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);
    const summary = summarizeBudget(trip.budget_items, 3);
    expect(summary.by_category.map((row) => row.category)).toEqual([
      '城际交通',
      '住宿',
      '当地交通',
      '门票',
      '餐饮',
    ]);
    for (const row of summary.by_category) {
      const expected = manual.get(row.category);
      expect(row.low).toBe(expected?.low);
      expect(row.high).toBe(expected?.high);
    }
    // 分类别合计之和 === 总合计（没有漏算的类别）
    expect(summary.by_category.reduce((s, r) => s + r.low, 0)).toBe(summary.low);
    expect(summary.by_category.reduce((s, r) => s + r.high, 0)).toBe(summary.high);
  });

  it('预算估算与实际支出是两个数据域：trip 里不存在任何 Expense 痕迹', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS) as unknown as Record<string, unknown>;
    expect(Object.keys(trip)).not.toContain('expenses');
    expect(Object.keys(trip)).not.toContain('settlements');
    expect(Object.keys(trip)).not.toContain('shares');
  });
});

/* ──────────────────────────────────────────────────────────────
 * 3. 阶段推导 —— 共享包算法复算 + 手写公式独立验证
 * ────────────────────────────────────────────────────────────── */

describe('QA · 阶段推导回归基线', () => {
  it('3 个阶段：云岭 4 晚(D1–D5) / 白露 3 晚(D5–D8) / 霜溪 1 晚(D8–D9)', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);
    const bases = deriveStayBases(trip);
    const phases = derivePhases(bases, trip.days);

    expect(phases).toHaveLength(3);
    expect(phases.map((phase) => phase.name)).toEqual([
      '云岭 4 晚',
      '白露 3 晚',
      '霜溪 1 晚',
    ]);
    expect(phases.map((phase) => phase.city)).toEqual(['云岭', '白露', '霜溪']);
    expect(phases.map((phase) => phase.nights ?? 0)).toEqual([4, 3, 1]);
    expect(phases.map((phase) => [phase.start_day_no, phase.end_day_no])).toEqual([
      [1, 5],
      [5, 8],
      [8, 9],
    ]);
    // Σnights = days − 1
    expect(phases.reduce((sum, phase) => sum + (phase.nights ?? 0), 0)).toBe(
      trip.days.length - 1,
    );
  });

  it('手写精确公式（阶段推导的住宿基地口径）独立验证阶段区间', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);
    const bases = deriveStayBases(trip);
    const totalDays = trip.days.length;

    let cursor = 1;
    const manual = bases.map((base) => {
      const nights = Math.max(1, base.nights);
      const start = cursor;
      const end = Math.min(totalDays, start + nights);
      cursor = start + nights;
      return { start, end, nights };
    });

    const phases = derivePhases(bases, trip.days);
    phases.forEach((phase, index) => {
      expect(phase.start_day_no).toBe(manual[index]?.start);
      expect(phase.end_day_no).toBe(manual[index]?.end);
      expect(phase.nights ?? 0).toBe(manual[index]?.nights);
    });
  });

  it('D5 与 D8 是跨阶段日，且归前一阶段', () => {
    const trip = migrateLegacy(legacy, MIGRATE_OPTIONS);
    const phases = derivePhases(deriveStayBases(trip), trip.days);

    const d5 = findPhaseForDay(phases, 5);
    expect(d5.cross_phase).toBe(true);
    expect(d5.is_cross_phase_day).toBe(true);
    expect(d5.candidates).toHaveLength(2);
    expect(d5.phase?.name).toBe('云岭 4 晚'); // 归前一阶段

    const d8 = findPhaseForDay(phases, 8);
    expect(d8.cross_phase).toBe(true);
    expect(d8.is_cross_phase_day).toBe(true);
    expect(d8.candidates).toHaveLength(2);
    expect(d8.phase?.name).toBe('白露 3 晚'); // 归前一阶段

    // 非跨阶段日
    for (const dayNo of [1, 2, 3, 4, 6, 7, 9]) {
      const attribution = findPhaseForDay(phases, dayNo);
      expect(attribution.cross_phase, `D${dayNo} 不应是跨阶段日`).toBe(false);
      expect(attribution.candidates).toHaveLength(1);
    }
  });
});
