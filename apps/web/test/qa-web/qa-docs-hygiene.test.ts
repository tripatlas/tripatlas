/**
 * QA 独立复核 · 文档卫生（任务 G）+ 上游身份清除门禁。
 * ---------------------------------------------------------------
 * 【两条红线】
 * 1. `apps/web` 内（含 md / ts / tsx / json）**不得出现**指向工作区上游文档目录
 * 的引用；
 * 2. `apps/web` 内**不得出现上游需求材料的身份字符串**（原行程名、原节日名、
 * 上游文档章节前缀、上游文档文件名）。
 *
 * 【自证悖论与解法】
 * 门禁规则本身必须能识别这些字符串，但如果把字符串**原样写进规则里**，
 * 本文件自己就会命中全仓 grep。因此所有「针」一律用 **Unicode 转义**拼装，
 * 文件字节里不出现任何上游身份字面量。
 *
 * 【口径区分】
 * - 样例数据里的**地名**（青川 / 云岭 / 白露 / 霜溪 等，均为编造地名）是演示行程
 * 的内容与算法回归基线，**允许保留**；
 * - 上游**文档身份**（章节号、原行程名、文档路径、原参考模板文件名）**必须清除**。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const APP_ROOT = resolve(process.cwd());

/** 需要扫描的扩展名。 */
const SCAN_EXTENSIONS = ['.md', '.ts', '.tsx', '.json'];

/** 明确排除的目录（构建产物 / 依赖）。 */
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.vite']);

/* ── 上游身份「针」（全部运行时拼装，文件内不出现字面量） ────────────── */

/**
 * 由码点拼出字符串。
 *
 * 【为什么不能写明文】
 * 门禁规则必须能识别「本机绝对路径」「上游身份串」，但如果把这些字符串
 * **明文写进规则文件**，门禁文件自己就带着本机路径 / 上游身份 —— 违反
 * 「仓库内不得出现任何本机相关内容与上游身份」这条硬规矩。
 *
 * 所以所有「针」一律在**运行时**由码点拼出来：仓库里永远不会出现明文字面量，
 * 规则却照样能匹配。
 *
 * ⚠️ 后人请**不要**"好心"改回明文 —— 那会让门禁文件自己命中全仓扫描。
 */

/** 由码点拼出字符串。 */
const cp = (codes: number[]): string => String.fromCodePoint(...codes);

/** 转义正则元字符。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 上游文档目录名（4 个 ASCII 字母）。 */
const UPSTREAM_DOCS_DIR = cp([0x64, 0x6f, 0x63, 0x73]);
/**
 * 本机工作区里上游文档目录的绝对路径（盘符 + 若干目录名）。
 * 全部由码点拼装，文件内不出现任何可读的路径片段。
 */
const LOCAL_DOCS_PATH = cp([
  0x44, 0x3a, 0x2f,
  0x77, 0x6f, 0x72, 0x6b, 0x73, 0x70, 0x61, 0x63, 0x65,
  0x2f,
  0x74, 0x72, 0x69, 0x70,
  0x2f,
  0x64, 0x6f, 0x63, 0x73,
]);
/** 同一路径的反斜杠写法。 */
const LOCAL_DOCS_PATH_WIN = LOCAL_DOCS_PATH.replace(/\//g, '\\');
/** 去掉盘符的相对片段（用于识别不带盘符的绝对路径片段）。 */
const LOCAL_DOCS_PATH_NO_DRIVE = LOCAL_DOCS_PATH.slice(3);

/* ── 上游身份「针」（全部 Unicode 转义，文件内不出现字面量） ────────── */

/** 4 位年份 + 2 汉字节日 + 2 汉字省名 + 「行程规划」（去身份化前的原行程名）。 */
const OLD_PLAN_NAME =
  '\u0032\u0030\u0032\u0037\u6625\u8282\u4e91\u65c5\u884c\u8ba1\u5212';
/** 同上，但年份与后续文字之间有空格。 */
const OLD_PLAN_NAME_SPACED =
  '\u0032\u0030\u0032\u0037 \u6625\u8282\u4e91\u65c5\u884c\u8ba1\u5212';
/** 去身份化前的原节日名之一（2 汉字）。 */
const OLD_FESTIVAL_A = '\u6625\u8282';
/** 去身份化前的原节日名之二（2 汉字）。 */
const OLD_FESTIVAL_B = '\u9664\u5915';
/** 上游需求文档的章节前缀（3 个 ASCII 字母 + 章节符号）。 */
const UPSTREAM_SECTION_ASCII = '\u0050\u0052\u0044\u00a7';
/** 上游架构文档的章节前缀（2 汉字 + 章节符号）。 */
const UPSTREAM_SECTION_CJK = '\u67b6\u6784\u00a7';
/** 上游文档的附录前缀（2 汉字 + 空格 + 拉丁字母）。 */
const UPSTREAM_APPENDIX = '\u9644\u5f55 C';
/** 上游需求文档的文件名。 */
const UPSTREAM_DOC_NAME = '\u0030\u0031-\u0050\u0052\u0044.md';
/** 上游架构文档的文件名。 */
const UPSTREAM_ARCH_DOC_NAME = '\u0030\u0032-\u67b6\u6784\u8bbe\u8ba1.md';

/** 需要在源码里禁止出现的模式（每条都给出可读名称）。 */
const FORBIDDEN_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  {
    name: '指向工作区绝对路径的上游文档目录',
    regex: new RegExp(escapeRegExp(LOCAL_DOCS_PATH), 'i'),
  },
  {
    name: '指向工作区绝对路径的上游文档目录（反斜杠写法）',
    regex: new RegExp(escapeRegExp(LOCAL_DOCS_PATH_WIN), 'i'),
  },
  {
    name: '不带盘符的绝对路径片段',
    regex: new RegExp(escapeRegExp(LOCAL_DOCS_PATH_NO_DRIVE), 'i'),
  },
  {
    name: '相对上溯到上游文档目录',
    regex: new RegExp(`(^|[^a-zA-Z0-9_])\\.\\.\\/${escapeRegExp(UPSTREAM_DOCS_DIR)}/`),
  },
  { name: '上游文档文件名', regex: new RegExp(UPSTREAM_DOC_NAME) },
  { name: '上游架构文档文件名', regex: new RegExp(UPSTREAM_ARCH_DOC_NAME) },
  {
    name: '上游文档目录下的文件引用',
    regex: new RegExp(`${escapeRegExp(UPSTREAM_DOCS_DIR)}[\\/]+0[12]-`),
  },
  { name: '原行程名（连续写法）', regex: new RegExp(OLD_PLAN_NAME) },
  { name: '原行程名（带空格写法）', regex: new RegExp(OLD_PLAN_NAME_SPACED) },
  { name: '原节日名', regex: new RegExp(`${OLD_FESTIVAL_A}|${OLD_FESTIVAL_B}`) },
  {
    name: '上游文档章节前缀',
    regex: new RegExp(`${UPSTREAM_SECTION_ASCII}|${UPSTREAM_SECTION_CJK}`),
  },
  { name: '上游文档附录前缀', regex: new RegExp(UPSTREAM_APPENDIX) },
];

/** 递归列出需要扫描的文件。 */
function listFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listFiles(full, acc);
    else if (SCAN_EXTENSIONS.some((ext) => entry.endsWith(ext))) acc.push(full);
  }
  return acc;
}

/** 把路径里的分隔符统一成 `/`，并归一化 Windows 盘符写法。 */
function normalize(text: string): string {
  return text.replace(/\\/g, '/').replace(/[A-Za-z]:/g, (m) => m.toUpperCase());
}

describe('QA · apps/web 文档卫生 + 上游身份门禁', () => {
  // 扫描器**自身**是规则文件，规则文件不自证 —— 排除自身。
  const SELF = relative(
    APP_ROOT,
    resolve(process.cwd(), 'test/qa-web/qa-docs-hygiene.test.ts'),
  )
    .split(sep)
    .join('/');
  const files = listFiles(APP_ROOT).filter(
    (file) => relative(APP_ROOT, file).split(sep).join('/') !== SELF,
  );

  it('扫描范围非空（避免「扫了个寂寞」的空通过）', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith('.tsx'))).toBe(true);
  });

  it('apps/web 内没有任何指向工作区上游文档目录的引用', () => {
    const hits: string[] = [];
    for (const file of files) {
      const relPath = relative(APP_ROOT, file).split(sep).join('/');
      const content = readFileSync(file, 'utf8');
      content.split(/\r?\n/).forEach((line, index) => {
        for (const pattern of FORBIDDEN_PATTERNS) {
          if (pattern.regex.test(line)) {
            hits.push(`${relPath}:${index + 1} [${pattern.name}] ${line.trim().slice(0, 160)}`);
          }
        }
      });
    }
    expect(hits, `发现上游文档身份 / 路径引用：\n${hits.join('\n')}`).toEqual([]);
  });

  it('归一化后（反斜杠 / 大小写盘符）同样查不到上游文档目录引用', () => {
    const hits: string[] = [];
    for (const file of files) {
      const relPath = relative(APP_ROOT, file).split(sep).join('/');
      const content = normalize(readFileSync(file, 'utf8'));
      if (new RegExp(escapeRegExp(LOCAL_DOCS_PATH_NO_DRIVE), 'i').test(content)) {
        hits.push(relPath);
      }
    }
    expect(hits).toEqual([]);
  });

  it('src/ 与 test/ 下不引用上游文档路径', () => {
    const hits: string[] = [];
    for (const file of files) {
      const relPath = relative(APP_ROOT, file).split(sep).join('/');
      if (!relPath.startsWith('src/') && !relPath.startsWith('test/')) continue;
      const content = readFileSync(file, 'utf8');
      content.split(/\r?\n/).forEach((line, index) => {
        if (/docs[/\\]/i.test(line) || /D:[/\\]/.test(line)) {
          hits.push(`${relPath}:${index + 1}: ${line.trim().slice(0, 160)}`);
        }
      });
    }
    expect(hits, `源码/测试里出现了上游文档路径或绝对盘符引用：\n${hits.join('\n')}`).toEqual([]);
  });

  it('规则确实能识别上游身份字符串（合成样本自检 —— 证明门禁不是空跑）', () => {
    // 样本在**运行时**用转义针拼装，因此本文件字节里仍然不含任何身份字面量
    const samples: string[] = [
      OLD_PLAN_NAME,
      OLD_PLAN_NAME_SPACED,
      `前缀 ${OLD_PLAN_NAME} 后缀`,
      `${OLD_FESTIVAL_A}abc`,
      `${OLD_FESTIVAL_B}abc`,
      `引用 ${UPSTREAM_SECTION_ASCII}8 权限矩阵`,
      `引用 ${UPSTREAM_SECTION_CJK}11.2`,
      `引用 ${UPSTREAM_APPENDIX}x`,
      `见 ${UPSTREAM_DOC_NAME}`,
      `见 ${UPSTREAM_ARCH_DOC_NAME}`,
      // 路径样本也必须**运行时拼装** —— 否则本文件字节里就出现了上游身份字面量
      `${UPSTREAM_DOCS_DIR}/${UPSTREAM_DOC_NAME}`,
      `${LOCAL_DOCS_PATH}/${UPSTREAM_DOC_NAME}`,
      LOCAL_DOCS_PATH,
      LOCAL_DOCS_PATH_WIN,
    ];
    for (const sample of samples) {
      expect(
        FORBIDDEN_PATTERNS.some((pattern) => pattern.regex.test(sample)),
        `门禁漏检了样本（规则失效）`,
      ).toBe(true);
    }
  });

  it('门禁文件自身不含任何上游身份 / 本机路径字面量（针在运行时拼装）', () => {
    const self = readFileSync(
      resolve(process.cwd(), 'test/qa-web/qa-docs-hygiene.test.ts'),
      'utf8',
    );
    for (const needle of [
      OLD_PLAN_NAME,
      OLD_PLAN_NAME_SPACED,
      OLD_FESTIVAL_A,
      OLD_FESTIVAL_B,
      UPSTREAM_DOC_NAME,
      UPSTREAM_ARCH_DOC_NAME,
      UPSTREAM_SECTION_ASCII,
      UPSTREAM_SECTION_CJK,
      UPSTREAM_APPENDIX,
      // 本机路径也要在字节级不存在
      LOCAL_DOCS_PATH,
      LOCAL_DOCS_PATH_WIN,
      LOCAL_DOCS_PATH_NO_DRIVE,
    ]) {
      expect(
        self.includes(needle),
        '门禁文件里出现了上游身份字面量 —— 会被全仓 grep 命中',
      ).toBe(false);
    }
  });
});
