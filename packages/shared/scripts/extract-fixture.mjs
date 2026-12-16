#!/usr/bin/env node
/**
 * 从参考样例单文件 HTML 中抽取旧格式的 8 个 JS 对象，生成回归基线 fixture。
 *
 * 用法：
 *   node packages/shared/scripts/extract-fixture.mjs <源 HTML 路径> [输出 JSON 路径] [--title <标题>] [--year <年份>]
 *
 * 示例：
 *   node packages/shared/scripts/extract-fixture.mjs ../../docs/reference/sample-trip.html \
 *        --title 示例行程 --year 2027
 *
 * 【源文件必须显式传参】
 * 本脚本**不内置任何默认源路径** —— 仓库里不保存任何个人机器上的文件位置。
 * 缺参数时打印用法并以非零码退出，避免误用「上次那台机器上的路径」。
 *
 * 默认输出：packages/shared/src/__fixtures__/reference-sample.json
 *
 * 【为什么支持 --title / --year】
 * 回归基线 fixture 落盘的是**去身份化**的来源元信息（标题用中性名称、年份显式指定），
 * 而源 HTML 的 `<title>` 往往带行程原名。把这两个字段做成显式开关，
 * 就能让本脚本**逐字节复现**已提交的 fixture，而不会把上游文档身份写回仓库。
 *
 * 抽取规则：
 *   1. 在 <script> 块内定位 `const <NAME> = ` 声明；
 *   2. 用括号配对（同时识别 {} [] 与字符串字面量）截取该声明的右值字面量；
 *   3. 用 `new Function('return (' + literal + ')')` 求值（等价于浏览器中的字面量语义）；
 *   4. JSON.stringify 输出，保证下游只面对纯 JSON。
 *
 * 本脚本**只读**源文件，不做任何修改。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');

const DEFAULT_OUTPUT = path.join(PKG_ROOT, 'src', '__fixtures__', 'reference-sample.json');

/** 需要抽取的旧格式对象（名称 → 声明时的书写形式，用于正则匹配）。 */
const TARGETS = [
  { name: 'P', pattern: /const\s+P\s*=\s*/ },
  { name: 'INFO', pattern: /const\s+INFO\s*=\s*/ },
  { name: 'DAYINFO', pattern: /const\s+DAYINFO\s*=\s*/ },
  { name: 'MEALS', pattern: /const\s+MEALS\s*=\s*/ },
  { name: 'S', pattern: /const\s+S\s*=\s*/ },
  { name: 'TRANSIT', pattern: /const\s+TRANSIT\s*=\s*/ },
  { name: 'RATE', pattern: /const\s+RATE\s*=\s*/ },
  { name: 'COST', pattern: /const\s+COST\s*=\s*/ },
];

/** 打印用法。 */
function printUsage() {
  process.stderr.write(
    [
      '用法：node scripts/extract-fixture.mjs <源 HTML 路径> [输出 JSON 路径] [--title <标题>] [--year <年份>]',
      '',
      '  <源 HTML 路径>   必填。含 8 个旧格式对象声明的参考样例 HTML。',
      '  [输出 JSON 路径] 可选。默认 packages/shared/src/__fixtures__/reference-sample.json',
      '  --title <标题>   可选。写入 _source.title 的中性标题（默认取源 HTML 的 <title> / <h1>）。',
      '  --year <年份>    可选。写入 _source.year 的年份（默认从标题里识别 4 位年份，取不到则不写）。',
      '',
    ].join('\n'),
  );
}

/**
 * 从 `start`（已定位到字面量首字符）开始做括号配对，返回完整字面量的 [start, end] 区间。
 * 支持嵌套的 {} / [] 与单引号、双引号字符串；不处理正则字面量（旧样例中不存在）。
 */
function scanLiteral(text, start) {
  const OPEN = { '{': '}', '[': ']' };
  const stack = [];
  let quote = null;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];

    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(OPEN[ch]);
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expected = stack.pop();
      if (expected !== ch) {
        throw new Error(`括号不匹配：位置 ${i} 期望 ${expected} 实得 ${ch}`);
      }
      if (stack.length === 0) return i + 1;
    }
  }
  throw new Error('字面量未闭合');
}

function extractLiteral(source, pattern) {
  const match = pattern.exec(source);
  if (!match) throw new Error(`未找到声明：${pattern}`);
  const start = match.index + match[0].length;
  const end = scanLiteral(source, start);
  return source.slice(start, end);
}

function evaluateLiteral(literal, label) {
  try {
    return new Function(`return (${literal});`)();
  } catch (error) {
    throw new Error(`求值失败（${label}）：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 从 HTML 正文中取 <title> 与 <h1>，作为 fixture 的来源元信息。 */
function extractTitle(html) {
  const title = /<title>([\s\S]*?)<\/title>/i.exec(html);
  const h1 = /<h1[^>]*>(([\s\S]*?)<\/h1>)/i.exec(html);
  const pick = (m) => (m ? m[1].replace(/<[^>]+>/g, '').trim() : '');
  return pick(title) || pick(h1);
}

/** 从文本里识别 4 位年份（取不到则返回 undefined）。 */
function extractYear(text) {
  if (!text) return undefined;
  const match = /(20\d{2})/.exec(text);
  return match ? Number(match[1]) : undefined;
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const positional = [];
  const flags = { title: undefined, year: undefined };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--title') {
      flags.title = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === '--year') {
      flags.year = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith('--title=')) {
      flags.title = arg.slice('--title='.length);
      continue;
    }
    if (arg.startsWith('--year=')) {
      flags.year = arg.slice('--year='.length);
      continue;
    }
    positional.push(arg);
  }

  return { source: positional[0], output: positional[1], flags };
}

function main() {
  const { source, output, flags } = parseArgs(process.argv.slice(2));

  // 源文件**必须显式传参** —— 仓库里不保存任何个人机器上的路径。
  if (!source) {
    process.stderr.write('错误：缺少源 HTML 路径。\n\n');
    printUsage();
    process.exit(1);
  }

  const sourcePath = path.resolve(source);
  const outputPath = output ? path.resolve(output) : DEFAULT_OUTPUT;

  let html;
  try {
    html = readFileSync(sourcePath, 'utf8');
  } catch (error) {
    process.stderr.write(`错误：读不到源文件 ${sourcePath}（${error instanceof Error ? error.message : String(error)}）\n`);
    process.exit(1);
  }

  const legacy = {};
  for (const target of TARGETS) {
    const literal = extractLiteral(html, target.pattern);
    legacy[target.name] = evaluateLiteral(literal, target.name);
  }

  const htmlTitle = extractTitle(html);
  const title = flags.title ?? htmlTitle;
  const year = flags.year !== undefined ? Number(flags.year) : extractYear(title) ?? extractYear(htmlTitle);

  const sourceMeta = {
    source_file: path.basename(sourcePath),
    title,
    // 参考样例的费用口径说明写在正文里（"本人 + 两位长辈 3 人"），
    // 不在 8 个对象内，故作为来源元信息一并落盘，供迁移函数使用。
    travelers: 3,
    // `year` 放在 `travelers` 与 `note` 之间 —— 固定键序，保证脚本输出与已提交的
    // fixture **逐字节一致**（回归基线的 sha256 是可核对的硬指标）。
    ...(year !== undefined && Number.isFinite(year) ? { year } : {}),
    note: '旧格式 8 对象抽取结果；P/INFO/RATE/MEALS/DAYINFO/S/TRANSIT/COST 字段名保持原样，作为迁移函数的输入与金额算法的回归基线。',
  };

  const bundle = {
    _source: sourceMeta,
    ...legacy,
  };

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  const counts = TARGETS.map((t) => `${t.name}=${Array.isArray(legacy[t.name]) ? legacy[t.name].length : Object.keys(legacy[t.name]).length}`).join(' ');
  process.stdout.write(`fixture 已生成：${outputPath}\n${counts}\n`);
}

main();
