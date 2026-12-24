import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 单 JS chunk 上限（约 1.72 MiB）：首屏主包超出时必须继续拆分或移除大依赖。 */
export const MOBILE_CHUNK_BUDGET_BYTES = 1_800_000;
/** 全部 JS 资源上限（约 2.86 MiB，含共享 UI、生成参数与同步管理界面及路由懒加载分片）。 */
export const MOBILE_TOTAL_JS_BUDGET_BYTES = 3_000_000;
/** 全部 CSS 资源上限（192 KiB，含共享 UI 样式）。 */
export const MOBILE_TOTAL_CSS_BUDGET_BYTES = 192 * 1024;

// 共享 UI（React + MUI + react-router）已纳入 Android 首屏与路由分片；
// 仍然禁止服务端同步内核混入。
const FORBIDDEN_SIGNATURES = [
  { name: '服务端同步内核', pattern: '@tripatlas/sync' },
];

// 共享 UI 正常打包的标记（壳层类名与路由懒加载分片）。
const REQUIRED_SHELL_MARKERS = ['ta-shell', 'ta-tabbar'];
const REQUIRED_LAZY_CHUNKS = ['PlanListPage-', 'PlanDetailPage-', 'SyncConflictsPage-'];

function walkFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) files.push(...walkFiles(full));
    else files.push(full);
  }
  return files;
}

/**
 * 扫描移动端构建产物：禁止在线壳/MUI/Emotion/路由/同步内核混入，并检查 chunk 与总大小预算。
 */
export function scanBuildDir(
  dir,
  {
    maxChunkBytes = MOBILE_CHUNK_BUDGET_BYTES,
    maxTotalJsBytes = MOBILE_TOTAL_JS_BUDGET_BYTES,
    maxTotalCssBytes = MOBILE_TOTAL_CSS_BUDGET_BYTES,
  } = {},
) {
  const root = resolve(dir);
  const violations = [];
  if (!existsSync(root)) {
    return {
      ok: false,
      violations: [`构建目录不存在：${root}`],
      files: [],
      jsTotalBytes: 0,
      cssTotalBytes: 0,
      largestChunkBytes: 0,
      largestChunk: null,
    };
  }
  const files = walkFiles(root);
  let jsTotalBytes = 0;
  let cssTotalBytes = 0;
  let largestChunkBytes = 0;
  let largestChunk = null;
  const relativeFiles = files.map((file) => relative(root, file).replace(/\\/g, '/'));
  let shellText = '';
  for (const file of files) {
    const rel = relative(root, file).replace(/\\/g, '/');
    const size = statSync(file).size;
    const text = readFileSync(file, 'utf8');
    for (const signature of FORBIDDEN_SIGNATURES) {
      if (text.includes(signature.pattern)) {
        violations.push(`产物 ${rel} 含禁用内容：${signature.name}（${signature.pattern}）`);
      }
    }
    if (rel.endsWith('.js')) {
      jsTotalBytes += size;
      shellText += text;
      if (size > largestChunkBytes) {
        largestChunkBytes = size;
        largestChunk = rel;
      }
      if (size > maxChunkBytes) {
        violations.push(`JS chunk 超出预算：${rel} 为 ${size} 字节，上限 ${maxChunkBytes}`);
      }
    } else if (rel.endsWith('.css')) {
      cssTotalBytes += size;
      shellText += text;
    }
  }
  for (const marker of REQUIRED_SHELL_MARKERS) {
    if (!shellText.includes(marker)) {
      violations.push(`产物缺少共享 UI 壳层标记：${marker}`);
    }
  }
  for (const chunkPrefix of REQUIRED_LAZY_CHUNKS) {
    if (!relativeFiles.some((rel) => rel.includes(`assets/${chunkPrefix}`) && rel.endsWith('.js'))) {
      violations.push(`产物缺少路由懒加载分片：${chunkPrefix}*.js`);
    }
  }
  if (jsTotalBytes > maxTotalJsBytes) {
    violations.push(`JS 总大小超出预算：${jsTotalBytes} 字节，上限 ${maxTotalJsBytes}`);
  }
  if (cssTotalBytes > maxTotalCssBytes) {
    violations.push(`CSS 总大小超出预算：${cssTotalBytes} 字节，上限 ${maxTotalCssBytes}`);
  }
  return {
    ok: violations.length === 0,
    violations,
    files: files.map((file) => relative(root, file).replace(/\\/g, '/')),
    jsTotalBytes,
    cssTotalBytes,
    largestChunkBytes,
    largestChunk,
  };
}

const isMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const target = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
  const result = scanBuildDir(target);
  if (!result.ok) {
    for (const item of result.violations) console.error(`[build-scan] ${item}`);
    process.exit(1);
  }
  console.log(
    `[build-scan] ok js=${result.jsTotalBytes} css=${result.cssTotalBytes} largest=${result.largestChunk} (${result.largestChunkBytes})`,
  );
}
