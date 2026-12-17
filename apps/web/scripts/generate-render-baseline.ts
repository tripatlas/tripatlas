/**
 * 生成同源渲染基线快照与期望值。
 * ---------------------------------------------------------------
 * 用法（必须在 `apps/web` 目录下执行）：
 * ```bash
 * npx vite-node scripts/generate-render-baseline.ts
 * ```
 *
 * 【产物】写入仓库根 `fixtures/render-baseline/`：
 * - `trip-render-reference.html`：`renderTripHtml(trip)` 的原始完整 HTML 文档
 *   （不是挂载后的 fragment，也不是加了 CSS 作用域的版本）；
 * - `expected.json`：快照的 sha256 与字节数。
 *
 * 【与回归基线同源】直接复用 `src/data/referenceTrip.ts` 导出的
 * `buildReferenceTrip()`；核心包与 Web 端测试都读取这同一份快照与期望值。
 *
 * 【为什么要用 vite-node】因为要复用 TS 源码里的 `buildReferenceTrip()`，
 * 普通的 `node` 无法直接加载 `.ts`。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Dexie 需要 IndexedDB；本地模块在导入时会构造数据库实例。
import 'fake-indexeddb/auto';

import { renderTripHtml } from '@tripatlas/core/renderer';
import { buildReferenceTrip } from '../src/data/referenceTrip';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.resolve(HERE, '..', '..', '..', 'fixtures', 'render-baseline');
const OUTPUT = path.join(OUTPUT_DIR, 'trip-render-reference.html');
const EXPECTED = path.join(OUTPUT_DIR, 'expected.json');

/** 渲染参考行程（与基线对拍完全同一条路径）。 */
const trip = buildReferenceTrip();

/** 渲染产物（原始完整 HTML 文档，不传任何 options）。 */
const rendered = renderTripHtml(trip);

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(OUTPUT, rendered, 'utf8');

const sha256 = createHash('sha256').update(rendered, 'utf8').digest('hex');
const bytes = Buffer.byteLength(rendered, 'utf8');
writeFileSync(EXPECTED, `${JSON.stringify({ sha256, bytes }, null, 2)}\n`, 'utf8');

console.log('baseline written :', OUTPUT);
console.log('expected written :', EXPECTED);
console.log('bytes            :', bytes);
console.log('sha256           :', sha256);
