#!/usr/bin/env node
/**
 * 生成渲染器运行时脚本常量。
 * ---------------------------------------------------------------
 * 【为什么要这一步】
 * 导出的 HTML / Web 端挂载的运行时脚本，必须与 `packages/shared` 里的渲染函数
 * **同一份实现**。早先的做法是运行期用 `Function.prototype.toString()` 把函数
 * 源码拼进脚本 —— 但这在**压缩产物**里必然失效：标识符被改名
 * （`renderDayCards` → `sE`），脚本模板里写死的名字找不到，整段运行时抛
 * `ReferenceError`，表现为「筛选、看点、交通段、地图联动全部静默失效」。
 * 这个故障在 dev 与 jsdom 测试里都不出现，只在生产构建里出现。
 *
 * 【做法】
 * 用 esbuild 把 `src/renderer/runtimeProgram.ts` 打成**不压缩**的 ESM，
 * 执行一次 `buildRuntimeScriptFromSource()`，把结果写成字符串常量
 * `src/renderer/runtimeScript.generated.ts`。压缩器只压缩代码，不碰字符串。
 *
 * 【一致性】
 * - `npm run build` 会先跑本脚本，产物永远是最新的；
 * - `--check` 只比对不写入，供测试与 CI 做「生成物未过期」门禁。
 *
 * 用法：
 *   node scripts/gen-runtime-script.mjs           # 生成 / 覆盖
 *   node scripts/gen-runtime-script.mjs --check    # 只校验，过期则退出码 1
 */

import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ENTRY = path.join(ROOT, 'src', 'renderer', 'runtimeProgram.ts');
const TARGET = path.join(ROOT, 'src', 'renderer', 'runtimeScript.generated.ts');
const CHECK = process.argv.includes('--check');

/** 生成文件头（与 tsc 产物区分：本文件是**源码**，必须提交）。 */
const HEADER = `/**
 * ⚠️ 自动生成，请勿手改 —— 由 \`scripts/gen-runtime-script.mjs\` 从
 * \`src/renderer/runtimeProgram.ts\` 生成。
 *
 * 修改运行时行为请改 \`runtimeProgram.ts\`，然后：
 *   npm run gen:runtime        （或直接 npm run build）
 *
 * 【为什么提交生成物】Web 端与导出的 HTML 都消费这个字符串；它必须在
 * 构建期就确定，不能依赖运行期的函数源码（压缩后标识符会改名）。
 */

`;

/**
 * 打包运行时实现（不压缩，保留真实标识符）。
 *
 * @returns 打包后的 ESM 文件路径
 */
async function bundleProgram() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-runtime-'));
  const outfile = path.join(dir, 'runtimeProgram.mjs');
  await build({
    entryPoints: [ENTRY],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2020',
    // 关键：不压缩。压缩会改写标识符，而脚本模板里写死的就是这些标识符。
    minify: false,
    legalComments: 'none',
    logLevel: 'silent',
  });
  return { outfile, dir };
}

/** 渲染生成文件内容。 */
function renderModule(script) {
  return `${HEADER}/** 运行时脚本模板（\`var CTX = "__TRIP_CTX__";\` 由调用方替换）。 */
export const RUNTIME_SCRIPT_TEMPLATE: string = ${JSON.stringify(script)};
`;
}

const { outfile, dir } = await bundleProgram();
let script;
try {
  const mod = await import(pathToFileURL(outfile).href);
  script = mod.buildRuntimeScriptFromSource();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (typeof script !== 'string' || script.length < 1000) {
  console.error(`✗ 生成的运行时脚本异常（长度 ${script?.length ?? 0}）`);
  process.exit(1);
}

const next = renderModule(script);

if (CHECK) {
  let current = '';
  try {
    current = readFileSync(TARGET, 'utf8');
  } catch {
    current = '';
  }
  if (current !== next) {
    console.error(
      '✗ runtimeScript.generated.ts 已过期：请运行 `npm run gen:runtime`（或 `npm run build`）后重新提交。',
    );
    process.exit(1);
  }
  console.log('✓ runtimeScript.generated.ts 与源码一致');
  process.exit(0);
}

writeFileSync(TARGET, next, 'utf8');
console.log(`✓ 已生成 runtimeScript.generated.ts（${script.length} 字节脚本）`);
