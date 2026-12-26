/**
 * 攻略链接协议白名单：只允许 http/https，非法 scheme 在校验/归一化阶段被识别并丢弃。
 */
import { describe, expect, it } from 'vitest';

import { sanitizeHttpUrl } from '../../src/format/index.js';
import { normalizeTrip, validateTrip, validateTripData } from '../../src/trip/index.js';
import type { Trip } from '../../src/trip/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

const BAD_URLS = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  '//evil.example/guide',
  '/guide/42',
  'guide.html',
  'java\nscript:alert(1)',
  'https://example.test/guide\n',
  'https://example.test/guide with space',
];

const GOOD_URLS = ['https://example.test/guide?x=1#top', 'http://example.test/guide'];

describe('sanitizeHttpUrl', () => {
  it('保留 http/https 绝对地址并去掉首尾空白', () => {
    expect(sanitizeHttpUrl('  https://example.test/guide?x=1  ')).toBe('https://example.test/guide?x=1');
    expect(sanitizeHttpUrl('HTTP://example.test/guide')).toBe('HTTP://example.test/guide');
  });

  it.each(BAD_URLS)('丢弃非法 scheme / 相对地址 / 控制字符：%s', (url) => {
    expect(sanitizeHttpUrl(url)).toBeUndefined();
  });

  it('丢弃非字符串与空白输入', () => {
    expect(sanitizeHttpUrl(undefined)).toBeUndefined();
    expect(sanitizeHttpUrl(null)).toBeUndefined();
    expect(sanitizeHttpUrl(42)).toBeUndefined();
    expect(sanitizeHttpUrl('   ')).toBeUndefined();
  });
});

describe('只读视图校验：place_infos.guide_url', () => {
  it('非法 scheme 报 warning 并标注将被丢弃', () => {
    const trip = loadReferenceTrip();
    const key = Object.keys(trip.place_infos)[0]!;
    trip.place_infos[key] = { ...trip.place_infos[key], guide_url: 'javascript:alert(1)' };
    const issue = validateTripData(trip).find((item) => item.code === 'STRUCT_INVALID_GUIDE_URL');
    expect(issue?.severity).toBe('warn');
    expect(issue?.location.path).toBe(`/trip/place_infos/${key}/guide_url`);
    expect(issue?.message).toContain('攻略链接');
  });

  it('合法 http/https 地址不产生问题', () => {
    const trip = loadReferenceTrip();
    const key = Object.keys(trip.place_infos)[0]!;
    for (const url of GOOD_URLS) {
      trip.place_infos[key] = { ...trip.place_infos[key], guide_url: url };
      expect(validateTripData(trip).some((item) => item.code === 'STRUCT_INVALID_GUIDE_URL')).toBe(false);
    }
  });
});

describe('v1 行程校验与归一化：guide_url', () => {
  it('非法 scheme 报 warning 且归一化时丢弃，合法链接保留并去空白', () => {
    const raw = structuredClone(ZHANGJIAJIE_GOLDEN) as unknown as {
      places: Record<string, Record<string, unknown>>;
    };
    const senlin = raw.places['senlin']!;
    senlin['guide_url'] = 'javascript:alert(1)';
    senlin['tips'] = {
      ...((senlin['tips'] as Record<string, unknown> | undefined) ?? {}),
      note: '山顶风大',
      guide_url: 'data:text/html,<script>alert(1)</script>',
    };

    const issues = validateTrip(raw as unknown as Trip, ZHANGJIAJIE_PLAN);
    const guideIssues = issues.filter((item) => item.code === 'TRIP_PLACE_GUIDE_URL');
    expect(guideIssues.map((item) => item.path).sort()).toEqual([
      'places.senlin.guide_url',
      'places.senlin.tips.guide_url',
    ]);
    expect(guideIssues.every((item) => item.severity === 'warn')).toBe(true);

    const normalized = normalizeTrip(raw as unknown as Trip, ZHANGJIAJIE_PLAN);
    const normalizedPlace = normalized.places['senlin'] as unknown as Record<string, unknown>;
    expect(normalizedPlace['guide_url']).toBeUndefined();
    const normalizedTips = normalizedPlace['tips'] as Record<string, unknown> | undefined;
    expect(normalizedTips?.['guide_url']).toBeUndefined();
    expect(normalizedTips?.['note']).toBe('山顶风大');

    const validRaw = structuredClone(ZHANGJIAJIE_GOLDEN) as unknown as {
      places: Record<string, Record<string, unknown>>;
    };
    const validSenlin = validRaw.places['senlin']!;
    validSenlin['tips'] = {
      ...((validSenlin['tips'] as Record<string, unknown> | undefined) ?? {}),
      guide_url: '  https://example.test/guide  ',
    };
    expect(validateTrip(validRaw as unknown as Trip, ZHANGJIAJIE_PLAN).some((item) => item.code === 'TRIP_PLACE_GUIDE_URL')).toBe(false);
    const validNormalized = normalizeTrip(validRaw as unknown as Trip, ZHANGJIAJIE_PLAN);
    const validTips = (validNormalized.places['senlin'] as unknown as Record<string, unknown>)['tips'] as
      | Record<string, unknown>
      | undefined;
    expect(validTips?.['guide_url']).toBe('https://example.test/guide');
  });
});
