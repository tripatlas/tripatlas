/**
 * 打印同源渲染基线的 sha256 与字节数。
 *
 * 用法：
 *   node scripts/render-baseline.mjs [fixture 路径]
 *
 * 默认使用仓库内的 reference-sample.json。脚本通过 esbuild 临时打包渲染器源码后执行，
 * 不依赖任何 dist 产物。
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');
const DEFAULT_FIXTURE = path.join(PKG_ROOT, 'src', '__fixtures__', 'reference-sample.json');

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
  const fixturePath = path.resolve(process.argv[2] ?? DEFAULT_FIXTURE);
  const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-render-'));
  const outfile = path.join(dir, 'renderer.mjs');
  try {
    await build({
      entryPoints: [path.join(PKG_ROOT, 'src', 'renderer', 'index.ts')],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2020',
      minify: false,
      legalComments: 'none',
      logLevel: 'silent',
    });
    const { renderTripHtml } = await import(pathToFileURL(outfile).href);
    const trip = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const html = renderTripHtml(trip);
    console.log(`sha256: ${sha256(html)}`);
    console.log(`bytes:  ${Buffer.byteLength(html, 'utf8')}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
