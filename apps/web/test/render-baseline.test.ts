/**
 * 同源渲染基线快照。
 * ---------------------------------------------------------------
 * 【要证明的事】
 * Web 端渲染出来的参考行程 HTML，与仓库归档的基线快照逐字节相同；
 * 且基线本身没有被静默改写（固定 sha256，与核心测试共用同一份期望值）。
 *
 * 【基线的意义】
 * 任一端改动渲染器输出时，对拍门禁都会立刻失败，而不是等到用户看到不一致。
 *
 * 【基线唯一真源】
 * 快照与期望值位于仓库根 `fixtures/render-baseline/`：
 * - `trip-render-reference.html`
 * - `expected.json`（sha256 与字节数）
 *
 * 【基线过期了怎么办】若本文件变红而你并没有改过前端代码，
 * 多半是渲染器或金额引擎变了（金额引擎会被内联进渲染器运行时）。
 * 确认是有意变更后运行：
 * `npx vite-node scripts/generate-render-baseline.ts`（在 `apps/web` 下），
 * 该脚本会同时重写快照与 `expected.json`。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderTripHtml } from '@tripatlas/core/renderer';
import { buildReferenceTrip } from './support/data/referenceTrip';

interface ExpectedBaseline {
  sha256: string;
  bytes: number;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.resolve(HERE, '..', '..', '..', 'fixtures', 'render-baseline');
const BASELINE_PATH = path.join(BASELINE_DIR, 'trip-render-reference.html');
const EXPECTED_PATH = path.join(BASELINE_DIR, 'expected.json');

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
  /** 期望的摘要与字节数。 */
  const expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as ExpectedBaseline;

  it('基线快照文件存在', () => {
    expect(baseline.length).toBeGreaterThan(0);
  });

  it('渲染结果与基线逐字节相同', () => {
    expect(rendered.length).toBe(baseline.length);
    expect(rendered).toBe(baseline);
  });

  it('基线快照本身未被静默改写（sha256 固定）', () => {
    expect(sha256(baseline)).toBe(expected.sha256);
  });

  it('渲染结果的 sha256 与基线一致', () => {
    expect(sha256(rendered)).toBe(expected.sha256);
  });

  it('基线字节数固定', () => {
    expect(Buffer.byteLength(baseline, 'utf8')).toBe(expected.bytes);
    expect(Buffer.byteLength(rendered, 'utf8')).toBe(expected.bytes);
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
