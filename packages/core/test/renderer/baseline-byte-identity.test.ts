/**
 * 同源渲染基线逐字节自证。
 * ---------------------------------------------------------------
 * 【要证明的事】
 * `renderTripHtml(loadReferenceTrip())` 的默认产物（不传 options）
 * 与 `fixtures/render-baseline/` 中归档的基线快照、SHA-256、字节数完全一致。
 *
 * 若变红，先查根因；只有确认是有意变更时，才运行
 * `apps/web` 的 `scripts/generate-render-baseline.ts` 重新生成快照与 expected.json。
 *
 * 【数据来源】
 * 核心测试读取 `src/__fixtures__/reference-sample.json`，Web 端基线测试读取
 * `src/data/referenceTrip.ts`，两者共用根目录同一份快照与期望值。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { renderTripHtml } from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.resolve(HERE, '..', '..', '..', '..', 'fixtures', 'render-baseline');
const BASELINE_PATH = path.join(BASELINE_DIR, 'trip-render-reference.html');
const EXPECTED_PATH = path.join(BASELINE_DIR, 'expected.json');

interface ExpectedBaseline {
  sha256: string;
  bytes: number;
}

/** 计算 sha256（十六进制小写）。 */
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('默认产物逐字节不变（核心门禁）', () => {
  const data = loadReferenceTrip();
  const html = renderTripHtml(data);
  const baseline = readFileSync(BASELINE_PATH, 'utf8');
  const expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as ExpectedBaseline;

  it('基线快照与 expected.json 记录的字节数一致', () => {
    expect(Buffer.byteLength(baseline, 'utf8')).toBe(expected.bytes);
  });

  it('基线快照与 expected.json 记录的 sha256 一致', () => {
    expect(sha256(baseline)).toBe(expected.sha256);
  });

  it('核心渲染结果与基线快照逐字节相同', () => {
    expect(html).toBe(baseline);
  });

  it('参考样例元信息固定', () => {
    expect(data.meta.date_from).toBe('2031-05-01');
    expect(data.meta.date_to).toBe('2031-05-09');
    expect(data.meta.travelers).toBe(3);
    expect(data.title).toBe('合成样例');
  });

  it('默认产物确定（同一数据渲染两次完全相同）', () => {
    expect(renderTripHtml(loadReferenceTrip())).toBe(html);
  });
});
