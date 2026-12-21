/**
 * 只读视图校验：结构 / 枚举 / 数值 / 日期问题与问题模型。
 */
import { describe, expect, it } from 'vitest';

import { validateTripData } from '../../src/trip/validation/validate.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();

describe('只读视图校验', () => {
  it('结构完整性：标题缺失 → warn', () => {
    const broken = structuredClone(trip);
    broken.title = '';
    const issue = validateTripData(broken).find((item) => item.code === 'STRUCT_MISSING_FIELD');
    expect(issue?.severity).toBe('warn');
    expect(issue?.category).toBe('structure');
  });

  it('数值合法性：节俭价 > 舒适价 → blocking', () => {
    const broken = structuredClone(trip);
    broken.budget_items[0]!.low = 9999;
    const issue = validateTripData(broken).find((item) => item.code === 'NUM_LOW_GT_HIGH');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('swap_low_high');
  });

  it('日期一致性：行程日落在出发—返回区间之外 → blocking', () => {
    const broken = structuredClone(trip);
    broken.days[0]!.date = '2027-01-01';
    const issue = validateTripData(broken).find((item) => item.code === 'DATE_OUT_OF_PLAN_RANGE');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('truncate_days');
  });

  it('枚举合法性：地点类型非法 → blocking 并给出最近合法值', () => {
    const broken = structuredClone(trip);
    broken.places[0]!.type = 'musuem' as never;
    const issue = validateTripData(broken).find((item) => item.code === 'ENUM_INVALID_PLACE_TYPE');
    expect(issue?.severity).toBe('blocking');
    expect(issue?.autoFix?.actionId).toBe('map_enum_nearest');
  });

  it('问题模型字段齐全（code / severity / category / message / location / impact）', () => {
    for (const issue of validateTripData(trip)) {
      expect(typeof issue.code).toBe('string');
      expect(['blocking', 'warn', 'info']).toContain(issue.severity);
      expect(['structure', 'enum', 'xref', 'numeric', 'content', 'date']).toContain(issue.category);
      expect(issue.message.length).toBeGreaterThan(0);
      expect(issue.location.path.length).toBeGreaterThan(0);
      expect(issue.location.label.length).toBeGreaterThan(0);
      expect(issue.impact.length).toBeGreaterThan(0);
    }
  });
});
