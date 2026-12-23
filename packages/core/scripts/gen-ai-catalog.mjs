/**
 * 生成 AI 推理能力目录。
 * ---------------------------------------------------------------
 * 【数据来源】
 * 目录来自 https://models.dev/api.json 的模型元数据：每个模型的
 * `reasoning`、`reasoning_options`、`limit.output`、`canonical_model_id`
 * 以及供应商 API 地址。仓库只提交裁剪后的压缩快照
 * `data/models-dev.snapshot.json.gz`，并由本脚本生成
 * `src/services/aiCatalog.generated.ts`。
 *
 * 【为什么提交快照与生成物】
 * - 运行时（Web / 服务端 / 移动端）离线可用，不依赖外网；
 * - 快照是服务端在线刷新失败或尚未刷新时的兜底目录；
 * - 能力判断只读同一份目录，不再维护按域名 / 模型名硬编码的规则；
 * - `--check` 只比对不写入，供测试与根级 `verify` 拦截过期生成物。
 *
 * 转换逻辑位于 `src/services/aiCatalogSource.ts`，与服务端在线刷新共用。
 *
 * 用法（在 packages/core 下）：
 *   node scripts/gen-ai-catalog.mjs                         # 按已提交快照重建
 *   node scripts/gen-ai-catalog.mjs --check                 # 只校验，过期则退出码 1
 *   node scripts/gen-ai-catalog.mjs --update                # 拉取 models.dev 更新快照并重建
 *   node scripts/gen-ai-catalog.mjs --update --source <文件或 URL>
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AI_CATALOG_SOURCE_URL,
  buildAiCatalogPayload,
  buildAiCatalogSnapshot,
} from '../src/services/aiCatalogSource.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SNAPSHOT = path.join(ROOT, 'data', 'models-dev.snapshot.json.gz');
const TARGET = path.join(ROOT, 'src', 'services', 'aiCatalog.generated.ts');

const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const UPDATE = argv.includes('--update');
const sourceIndex = argv.indexOf('--source');
const SOURCE = sourceIndex >= 0 ? argv[sourceIndex + 1] : AI_CATALOG_SOURCE_URL;

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function renderModule(payload) {
  const json = JSON.stringify(payload);
  const escaped = json
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const header = `/**
 * ⚠️ 自动生成，请勿手改 —— 由 \`scripts/gen-ai-catalog.mjs\` 从
 * \`data/models-dev.snapshot.json.gz\` 生成。
 *
 * 数据来源：${payload.source}（快照采集时间：${payload.fetchedAt}）。
 * 更新快照并重建：node scripts/gen-ai-catalog.mjs --update
 * 仅按已提交快照重建：node scripts/gen-ai-catalog.mjs
 * 校验生成物是否过期：node scripts/gen-ai-catalog.mjs --check
 */

`;
  return `${header}/** models.dev 推理能力目录（紧凑 JSON，由 \`aiCatalog.ts\` 解析）。 */
export const AI_CATALOG_JSON: string =
  '${escaped}';
`;
}

function readSnapshot() {
  let raw;
  try {
    raw = readFileSync(SNAPSHOT);
  } catch {
    fail('缺少 data/models-dev.snapshot.json.gz，请先运行 `node scripts/gen-ai-catalog.mjs --update`。');
  }
  let snapshot;
  try {
    snapshot = JSON.parse(gunzipSync(raw).toString('utf8'));
  } catch (error) {
    fail(`快照解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.providers)) {
    fail('快照格式异常：缺少 providers。');
  }
  if (!snapshot.meta || typeof snapshot.meta.fetchedAt !== 'string') {
    fail('快照格式异常：缺少 meta.fetchedAt。');
  }
  return snapshot;
}

async function loadSource() {
  if (!SOURCE) fail('缺少 --source 参数值（本地文件路径或 URL）。');
  if (/^https?:\/\//i.test(SOURCE)) {
    const response = await fetch(SOURCE, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`拉取 ${SOURCE} 失败：HTTP ${response.status}`);
    return response.json();
  }
  const file = path.resolve(process.cwd(), SOURCE);
  return JSON.parse(readFileSync(file, 'utf8'));
}

if (UPDATE) {
  let apiJson;
  try {
    apiJson = await loadSource();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  let snapshot;
  try {
    snapshot = buildAiCatalogSnapshot(apiJson, {
      source: AI_CATALOG_SOURCE_URL,
      fetchedAt: new Date().toISOString(),
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const gz = gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 9 });
  mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  writeFileSync(SNAPSHOT, gz);
  console.log(`✓ 已更新快照 models-dev.snapshot.json.gz（${gz.length} 字节）`);
}

const snapshot = readSnapshot();
const payload = buildAiCatalogPayload(snapshot);
const next = renderModule(payload);
const modelCount = payload.providers.reduce(
  (total, provider) => total + Object.keys(provider.models).length,
  0,
);

if (CHECK) {
  let current = '';
  try {
    current = readFileSync(TARGET, 'utf8');
  } catch {
    current = '';
  }
  if (current !== next) {
    fail('aiCatalog.generated.ts 已过期：请运行 `npm run gen:ai-catalog` 后重新提交。');
  }
  console.log(
    `✓ aiCatalog.generated.ts 与快照一致（${payload.providers.length} 个供应商 / ${modelCount} 个模型）`,
  );
  process.exit(0);
}

writeFileSync(TARGET, next, 'utf8');
console.log(
  `✓ 已生成 aiCatalog.generated.ts（${payload.providers.length} 个供应商 / ${modelCount} 个模型 / ${payload.signatures.length} 种能力签名 / ${next.length} 字节）`,
);
