#!/usr/bin/env node
/**
 * 计算**同源渲染基线**的 sha256 与字节数。
 * ---------------------------------------------------------------
 * 【为什么需要这个脚本】
 * 导出的契约包 HTML 会把渲染器运行时**按源码**内联进 `<script id="trip-renderer">`
 * （`Function.prototype.toString()`，见 `src/renderer/runtime.ts` 的 INLINE_ENGINE）。
 * 因此：
 * - 渲染器 / 金额引擎 / 预算引擎的**函数体**一旦改动（哪怕只是加一道越界护栏），
 *   导出产物的**字节**与 `data-fingerprint` 就会变；
 * - 而 Web 端与移动端仓各自把基线快照的 sha256 与字节数**钉死**成常量，
 *   两端必须用**同一份**共享包产物重新生成基线，否则跨端对拍门禁会红。
 *
 * 【怎么用】
 * ```bash
 * # ① 在 packages/shared 下先构建产物（npm run build）
 * # ② 打印当前基线的 sha256 与字节数
 * node scripts/render-baseline.mjs
 * # ③ 可选：指定参考样例 fixture（默认用仓库内的 reference-sample.json）
 * node scripts/render-baseline.mjs [fixture 路径]
 * ```
 *
 * 输出的 sha256 与字节数，就是 Web 端 `test/render-baseline.test.ts` 与
 * 移动端仓 `BASELINE_SHA256` / `BASELINE_BYTES` 应当钉成的值。
 *
 * 【注意】本脚本读的是**已构建的 dist**，不是 src —— 请先 `npm run build`。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');

/** 参考样例 fixture（回归基线的唯一权威真值来源）。 */
const DEFAULT_FIXTURE = path.join(PKG_ROOT, 'src', '__fixtures__', 'reference-sample.json');

/** 计算 sha256（十六进制小写）。 */
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
  const fixturePath = path.resolve(process.argv[2] ?? DEFAULT_FIXTURE);

  const { migrateLegacyToTripData } = await import(
    pathToFileURL(path.join(PKG_ROOT, 'dist', 'migrate', 'index.js')).href
  );
  const { renderTripHtml } = await import(
    pathToFileURL(path.join(PKG_ROOT, 'dist', 'renderer', 'index.js')).href
  );

  const legacy = JSON.parse(readFileSync(fixturePath, 'utf8'));
  // 迁移参数必须**显式钉死**（travelers=3），否则年份会回落到墙上时钟导致跨端漂移。
  const { data } = migrateLegacyToTripData(legacy, { travelers: 3 });
  const html = renderTripHtml(data);

  process.stdout.write(
    [
      `fixture : ${fixturePath}`,
      `sha256  : ${sha256(html)}`,
      `bytes   : ${Buffer.byteLength(html, 'utf8')}`,
      '',
      '→ Web 端 test/render-baseline.test.ts 与移动端仓 BASELINE_SHA256 / BASELINE_BYTES',
      '  应当钉成上面的 sha256 与 bytes（两端必须一致）。',
      '',
    ].join('\n'),
  );
}

main().catch((error) => {
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
