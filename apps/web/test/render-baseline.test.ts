/**
 * 同源渲染基线快照 · 跨端对拍。
 * ---------------------------------------------------------------
 * 【要证明的事】
 * Web 端渲染出来的参考行程 HTML，与本仓归档的基线快照**逐字节相同**；
 * 且基线本身**没有被静默改写**（固定 sha256）。
 *
 * 【基线的意义】
 * 任一端改动渲染器输出（或改了迁移参数导致数据漂移），
 * 对拍门禁都会立刻失败，而不是等到用户看到不一致。
 *
 * 【基线的生成路径】
 * 基线由 `scripts/generate-render-baseline.ts` 产出，它**直接复用**
 * `src/data/referenceTrip.ts` 导出的 `buildReferenceTrip` ——
 * 与本测试同一条构造路径，因此基线与测试对拍的数据不可能漂移。
 *
 * 【基线过期了怎么办】若本文件变红而你并没有改过前端代码，
 * 多半是**共享包的渲染器或金额引擎变了**（金额引擎的代码会被内联进渲染器运行时，
 * 所以金额引擎一改，渲染产物与骨架指纹都会变）。此时按顺序做：
 * 1. 在 `packages/shared` 下 `npm run build`（前端测试**不会**自动重建共享包）；
 * 2. `npx vite-node scripts/generate-render-baseline.ts` 重新生成基线；
 * 3. 把本文件里的 `BASELINE_SHA256` / `BASELINE_BYTES` 同步为新值。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderTripHtml } from '@tripatlas/shared/renderer';
import { buildReferenceTrip } from '../src/data/referenceTrip';

/** 基线快照的固定 sha256（与共享包基线同值）。 */
const BASELINE_SHA256 = 'dc635af4f575555bcee26404ac53d727b0fc9449a99779de43ca2b6cecf93973';

/** 基线快照的固定字节数。 */
const BASELINE_BYTES = 302939;

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 基线快照路径。 */
const BASELINE_PATH = path.join(
  HERE,
  '..',
  'src',
  'test',
  '__snapshots__',
  'trip-render-reference.html',
);

/** 计算 sha256。 */
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('同源渲染基线快照', () => {
  /** 渲染参考行程（与基线生成完全同一条路径）。 */
  const trip = buildReferenceTrip();
  /** 渲染产物：原始完整 HTML 文档，不传任何 options。 */
  const rendered = renderTripHtml(trip);
  /** 基线快照原文。 */
  const baseline = readFileSync(BASELINE_PATH, 'utf8');

  it('基线快照文件存在', () => {
    expect(baseline.length).toBeGreaterThan(0);
  });

  it('渲染结果与基线逐字节相同', () => {
    expect(rendered.length).toBe(baseline.length);
    expect(rendered).toBe(baseline);
  });

  it('基线快照本身未被静默改写（sha256 固定）', () => {
    expect(sha256(baseline)).toBe(BASELINE_SHA256);
  });

  it('渲染结果的 sha256 与基线一致', () => {
    expect(sha256(rendered)).toBe(BASELINE_SHA256);
  });

  it('基线字节数固定', () => {
    expect(Buffer.byteLength(baseline, 'utf8')).toBe(BASELINE_BYTES);
    expect(Buffer.byteLength(rendered, 'utf8')).toBe(BASELINE_BYTES);
  });

  it('渲染是确定性的（同一数据渲染两次完全相同）', () => {
    expect(renderTripHtml(buildReferenceTrip())).toBe(rendered);
  });

  it('基线存的是原始完整 HTML 文档（不是 fragment、不是加作用域的版本）', () => {
    expect(baseline.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(baseline).toContain('<html lang="zh-CN">');
    expect(baseline.trimEnd().endsWith('</html>')).toBe(true);
    // 渲染器自带的原始 CSS 仍在（未被 `scopeCss` 加宿主作用域前缀）。
    expect(baseline).toContain('<style id="trip-css">');
    expect(baseline).not.toContain('.trip-render-host');
  });

  it('产物中不含任何地图 SDK / 密钥（地图与渲染解耦）', () => {
    expect(rendered).not.toContain('AMap');
    expect(rendered).not.toContain('webapi.amap.com');
    expect(rendered).not.toMatch(/[?&]key=/);
  });

  it('迁移参数已显式钉死（不随系统时间漂移）', () => {
    // 年份若落到墙上时钟，跨端对拍会立刻失败。
    expect(trip.meta.date_from).toBe('2031-05-01');
    expect(trip.meta.date_to).toBe('2031-05-09');
    expect(trip.meta.travelers).toBe(3);
    expect(trip.title).toBe('合成样例');
  });
});
