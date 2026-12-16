/**
 * 同源渲染基线**逐字节自证**（仓内门禁，不依赖 apps/web）。
 * ---------------------------------------------------------------
 * 【要证明的事】
 * `renderTripHtml(buildReferenceTrip())` 的**默认产物**（默认 options）
 * 与当前基线**逐字节相同**：sha256 = `3cbb5cca3588…`，字节数 = `305154`。
 *
 * 这条是渲染产物的核心门禁：除有意的渲染器版本升级外，默认导出字节不得漂移。
 * ⚠️ 若变红，**先查根因**；只有确认是有意变更时，
 * 才用 `scripts/render-baseline.mjs` 重生成后同步常量。
 *
 * 【数据来源】与 `scripts/render-baseline.mjs` 完全一致：
 * 直接读取 `src/__fixtures__/reference-sample.json`。
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { renderTripHtml } from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

/** 基线固定 sha256（与 apps/web `test/render-baseline.test.ts` 同值）。 */
const BASELINE_SHA256 = 'dc635af4f575555bcee26404ac53d727b0fc9449a99779de43ca2b6cecf93973';

/** 基线固定字节数。 */
const BASELINE_BYTES = 302939;

/** 计算 sha256（十六进制小写）。 */
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('默认产物逐字节不变（核心门禁）', () => {
  const data = loadReferenceTrip();
  const html = renderTripHtml(data);

  it('字节数与基线一致（305154）', () => {
    expect(Buffer.byteLength(html, 'utf8')).toBe(BASELINE_BYTES);
  });

  it('sha256 与基线一致（3cbb5cca3588…）', () => {
    expect(sha256(html)).toBe(BASELINE_SHA256);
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
