/**
 * 收件箱分层识别（R4）测试。
 *
 * 覆盖 7 个优先级各 1 条正例 + 「AI 重写骨架仍只取数据块」+ 三档口径。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TripData } from '../../src/types/index.js';
import type { LegacyBundle } from '../../src/migrate/legacy.js';
import { migrateLegacyToTripData } from '../../src/migrate/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import {
  classifyInbox,
  extractNaturalSchedule,
  matchJsonBraces,
  scanJsonInText,
  INBOX_ISSUE_CODES,
} from '../../src/parser/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'src', '__fixtures__', 'reference-sample.json');

/** 参考样例行程（真实数据：含 2 条孤儿口碑 → 解析级别 L2 → 要确认）。 */
function referenceTrip(): TripData {
  const legacy = JSON.parse(readFileSync(FIXTURE, 'utf8')) as LegacyBundle;
  return migrateLegacyToTripData(legacy, { travelers: 3 }).data;
}

/**
 * 一份「干净」的小行程：去掉孤儿口碑（唯一的阻塞项），用来验证「能采纳」这一档。
 *
 * 【为什么不用参考样例直接测「能采纳」】参考样例自带 2 条挂不到地点上的孤儿口碑，
 * `parseImport` 会判 L2（阻塞）。那正是「要确认」该出现的地方，不该为了测试把它改掉。
 */
function cleanTrip(): TripData {
  const trip = referenceTrip();
  const known = new Set(trip.places.map((place) => place.key));
  const ratings: TripData['ratings'] = {};
  for (const [key, rating] of Object.entries(trip.ratings)) {
    if (known.has(rating.place_key) || known.has(key)) ratings[key] = rating;
  }
  return { ...trip, ratings };
}

describe('收件箱 · 优先级 1 契约包 HTML', () => {
  it('数据区完整时拿到全部行程日（壳整体丢弃）', () => {
    const trip = referenceTrip();
    const doc = exportContractPackage(trip);
    const result = classifyInbox(doc);
    expect(result.matched).toBe(1);
    expect(result.trip?.title).toBe(trip.title);
    expect(result.trip?.days.length).toBe(trip.days.length);
  });

  it('AI 重写骨架（只留数据块、壳全换掉）后仍能只凭数据块还原', () => {
    const trip = referenceTrip();
    const doc = exportContractPackage(trip);
    const region = /<!--TRIP-DATA:BEGIN[\s\S]*?<!--TRIP-DATA:END-->/.exec(doc);
    expect(region).not.toBeNull();
    const rewritten = `<html><body><div class="totally-different">AI 重写的骨架</div>${region![0]}</body></html>`;
    const result = classifyInbox(rewritten);
    expect(result.trip?.days.length).toBe(trip.days.length);
    expect(result.matched).toBe(1);
  });

  it('干净行程判为能采纳', () => {
    const result = classifyInbox(exportContractPackage(cleanTrip()));
    expect(result.tier).toBe('adoptable');
  });

  it('参考样例自带 2 条孤儿口碑（阻塞项）→ 要确认，并把原因说清楚', () => {
    const result = classifyInbox(exportContractPackage(referenceTrip()));
    expect(result.tier).toBe('needs_confirm');
    expect(result.issues.some((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(true);
  });
});

describe('收件箱 · 优先级 2 纯 JSON', () => {
  it('直接给 { trip } 能解析出行程日', () => {
    const trip = referenceTrip();
    const result = classifyInbox(JSON.stringify({ trip }));
    expect(result.matched).toBe(2);
    expect(result.trip?.title).toBe(trip.title);
  });

  it('干净行程的 JSON 判为能采纳', () => {
    const result = classifyInbox(JSON.stringify({ trip: cleanTrip() }));
    expect(result.tier).toBe('adoptable');
  });
});

describe('收件箱 · 优先级 3 Markdown 围栏', () => {
  it('解释文字 + ```json 代码块 → 能采纳，并提示已忽略说明文字', () => {
    const trip = cleanTrip();
    const text = [
      '好的，我按你的要求调整了行程：',
      '1. 第 3 天下午改成古城慢逛',
      '2. 预算压到人均 3500',
      '',
      '```json',
      JSON.stringify({ trip }, null, 2),
      '```',
      '',
      '如果还想更松一点告诉我。',
    ].join('\n');
    const result = classifyInbox(text);
    expect(result.tier).toBe('adoptable');
    expect(result.matched).toBe(3);
    expect(result.issues.some((issue) => issue.code === INBOX_ISSUE_CODES.JSON_FOUND_IN_FENCE)).toBe(true);
  });
});

describe('收件箱 · 优先级 4 长文本里的 JSON', () => {
  it('JSON 前后都是散文 → 能捞出来', () => {
    const trip = cleanTrip();
    const text = `这是整份行程，直接贴给你：${JSON.stringify({ trip })} 有问题再找我。`;
    const result = classifyInbox(text);
    expect(result.matched).toBe(4);
    expect(result.tier).toBe('adoptable');
    expect(result.trip?.days.length).toBe(trip.days.length);
  });

  it('括号配平能穿过字符串里的花括号', () => {
    const text =
      '{"trip":{"title":"含 } 的标题","days":[],"places":[],"segments":[],"budget_items":[],"stays":[],"reminders":[]}}';
    const end = matchJsonBraces(text, 0);
    expect(end).toBe(text.length - 1);
    expect(scanJsonInText(text)).toBe(text.slice(0, end + 1));
  });

  it('结构不完整的 JSON 不会把整条流程炸掉（缺 segments 时跳过）', () => {
    const text = '前面有解释 {"trip":{"title":"半截","days":[]}} 后面还有解释';
    const result = classifyInbox(text);
    expect(['needs_confirm', 'unknown']).toContain(result.tier);
  });
});

describe('收件箱 · 优先级 5/6 待确认', () => {
  it('结构化 HTML 但无数据区 → 要确认，且不抛错', () => {
    const html = '<html><body><h1>云南七日</h1><div class="d">D1 上午 昆明 下午 大理</div></body></html>';
    const result = classifyInbox(html);
    expect(result.tier).toBe('needs_confirm');
    expect([5, 6]).toContain(result.matched);
  });

  it('自然语言日程「D3 上午去故宫，下午三里屯」→ 要确认 + 第 3 天', () => {
    const result = classifyInbox('D3 上午去故宫，下午三里屯');
    expect(result.tier).toBe('needs_confirm');
    expect(result.matched).toBe(6);
    const day3 = result.trip?.days.find((day) => day.day_no === 3);
    expect(day3).toBeDefined();
    expect(day3?.slots.morning).toContain('故宫');
    expect(day3?.slots.afternoon).toContain('三里屯');
    expect(result.issues.some((issue) => issue.code === INBOX_ISSUE_CODES.SCHEDULE_PARTIAL)).toBe(true);
  });

  it('多天日程：中间缺的天补占位，不是只剩两条', () => {
    const schedule = extractNaturalSchedule('第 1 天 上午 出发\n第 4 天 晚上 回程');
    expect(schedule).not.toBeNull();
    expect(schedule?.trip.days.map((day) => day.day_no)).toEqual([1, 2, 3, 4]);
    expect(schedule?.trip.meta.days).toBe(4);
  });
});

describe('收件箱 · 优先级 7 认不出', () => {
  it('散文判为认不出，原文完整保留', () => {
    const text = '今天天气不错，我们去吃了碗米线，回来路上买了点水果。';
    const result = classifyInbox(text);
    expect(result.tier).toBe('unknown');
    expect(result.matched).toBe(7);
    expect(result.trip).toBeNull();
    expect(result.raw).toBe(text);
    expect(result.issues[0]?.code).toBe(INBOX_ISSUE_CODES.NOT_RECOGNIZED);
  });

  it('空输入也走认不出，不抛错', () => {
    const result = classifyInbox('   ');
    expect(result.tier).toBe('unknown');
    expect(result.raw).toBe('   ');
  });
});

describe('收件箱 · 性能与确定性', () => {
  it('完整契约包识别 ≤ 1s（宽松上限，防退化成指数扫描）', () => {
    const doc = exportContractPackage(referenceTrip());
    const started = Date.now();
    const result = classifyInbox(doc);
    const elapsed = Date.now() - started;
    expect(result.trip).not.toBeNull();
    expect(elapsed).toBeLessThan(1000);
  });

  it('同一输入两次结果一致（无随机、无时间依赖）', () => {
    const text = 'D2 下午 洱海骑行';
    const left = classifyInbox(text);
    const right = classifyInbox(text);
    expect(JSON.stringify(left)).toBe(JSON.stringify(right));
  });
});
