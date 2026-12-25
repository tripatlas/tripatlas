// 架构门禁：共享 UI 边界、兼容包装清理与样式令牌约束。
// 只扫描受版本控制的源码目录；失败时列出违规位置并以非零状态退出。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 执行架构检查；返回违规描述数组。 */
export function checkArchitecture(root = process.cwd()) {
  const violations = [];
  const relOf = (file) => relative(root, file).replace(/\\/g, '/');

  // 1) Web 兼容包装目录不得回归
  for (const dir of ['apps/web/src/pages', 'apps/web/src/components', 'apps/web/src/hooks', 'apps/web/src/lib']) {
    if (existsSync(join(root, dir))) {
      violations.push(`禁止恢复 Web 兼容包装目录：${dir}`);
    }
  }

  // 2) 共享 UI 与 Web 宿主的禁止模式
  const uiFiles = walk(join(root, 'packages/ui/src'));
  for (const file of uiFiles) {
    const rel = relOf(file);
    const raw = readFileSync(file, 'utf8');
    const text = stripComments(raw);
    if (/\b(WebOnlineServices|useOptionalOnlineServices)\b/.test(text)) {
      violations.push(`${rel}: 禁止恢复在线兼容服务回落（WebOnlineServices/useOptionalOnlineServices）`);
    }
    if (/from\s+['"][^'"]*apps\//.test(text) || /from\s+['"].*\/apps\//.test(text)) {
      violations.push(`${rel}: 共享 UI 不得 import apps/*`);
    }
    if (!rel.endsWith('.css') && rel !== 'packages/ui/src/online/theme.ts') {
      const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;
      const lines = text.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (colorRe.test(line)) {
          violations.push(`${rel}:${index + 1}: 禁止硬编码颜色，请引用共享 token（BASE_TOKENS / CSS 变量）`);
        }
      });
    }
    if (rel.endsWith('.css') && /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(text)) {
      violations.push(`${rel}: CSS 中禁止硬编码颜色，请引用共享 CSS 变量`);
    }
  }

  // 3) 共享 UI 不得直接调用浏览器宿主 API（统一走 host 端口 / 注入适配器）
  const browserApiPatterns = [
    { re: /window\.confirm\b/, label: 'window.confirm' },
    { re: /window\.history\b/, label: 'window.history' },
    { re: /window\.location\b/, label: 'window.location' },
    { re: /navigator\.clipboard\b/, label: 'navigator.clipboard' },
    { re: /\blocalStorage\b/, label: 'localStorage' },
    { re: /\bsessionStorage\b/, label: 'sessionStorage' },
    { re: /\bindexedDB\b/, label: 'indexedDB' },
    { re: /document\.execCommand\b/, label: 'document.execCommand' },
    { re: /createElement\(\s*['"]a['"]\s*\)/, label: "document.createElement('a')" },
    { re: /<input\b[^>]*\btype\s*=\s*['"]file['"]/, label: '<input type="file">' },
  ];
  for (const file of uiFiles) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const rel = relOf(file);
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const pattern of browserApiPatterns) {
      if (pattern.re.test(text)) {
        violations.push(`${rel}: 共享 UI 禁止直接调用 ${pattern.label}，请走宿主端口或注入适配器`);
      }
    }
  }

  // 4) 权限映射必须引用 core；旧本地壳不得回归
  const capabilitiesFile = join(root, 'packages/ui/src/online/lib/capabilities.ts');
  if (!existsSync(capabilitiesFile)) {
    violations.push('缺少共享 UI 能力派生文件 packages/ui/src/online/lib/capabilities.ts');
  } else if (!readFileSync(capabilitiesFile, 'utf8').includes('@tripatlas/core/permissions')) {
    violations.push('packages/ui/src/online/lib/capabilities.ts 必须从 @tripatlas/core/permissions 派生能力定义');
  }
  if (existsSync(join(root, 'packages/ui/src/local'))) {
    violations.push('旧本地壳 packages/ui/src/local 已移除，不得恢复第二套 UI 壳');
  }

  // 5) Android 必须挂载共享应用根，不能重新引入本地 AppRoot
  const mobileMain = join(root, 'apps/mobile/src/main.tsx');
  if (existsSync(mobileMain)) {
    const source = readFileSync(mobileMain, 'utf8');
    if (!source.includes('OnlineApp')) {
      violations.push('apps/mobile/src/main.tsx 必须挂载共享 UI 的 OnlineApp');
    }
    if (/from\s+['"]@tripatlas\/ui['"]/.test(source)) {
      violations.push('apps/mobile 必须从 @tripatlas/ui/online 引入共享 UI，禁止旧的 @tripatlas/ui 根入口');
    }
  }

  // 6.5) UI 回归硬约束（布局 / 壳层 / 触控 / 状态机）：只拦会复发的写法，不拦具体页面；新增规则须在 check-gates.test.mjs 配坏样例
  const cssRuleRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const file of uiFiles) {
    const rel = relOf(file);
    if (!rel.startsWith('packages/ui/src/online/')) continue;
    const text = stripComments(readFileSync(file, 'utf8'));
    if (rel.endsWith('.css')) {
      for (const match of text.matchAll(cssRuleRe)) {
        const selector = (match[1] ?? '').trim();
        const body = match[2] ?? '';
        // A. 吸顶表头不得被宿主壳覆盖为 static（否则顶部页签 / 筛选随内容滚走）
        const selectorHint = selector.replace(/\s+/g, ' ').slice(0, 80);
        if (/\.sidehead\b/.test(selector) && /(?:^|[;{\s])position\s*:\s*static\b/.test(body)) {
          violations.push(
            `${rel}: 禁止把 .sidehead 覆盖为 position:static（会破坏顶部页签/筛选吸顶）：${selectorHint}`,
          );
        }
        // D. 触控尺寸不得用 !important 强改视觉尺寸：视觉尺寸与热区分层（热区用透明 ::after / padding 外扩）
        const touchesToolbar =
          /(#trip-actions|\.ta-editbar|\.chips\s+button|\.ta-trip-(?:map-toggle|edit-toggle|tool-btn|save-btn|cancel-btn))/.test(
            selector,
          );
        const forcesSize =
          /(?:^|;|\s)(?:min-|max-)?(?:width|height)\s*:[^;]*!important|(?:^|;|\s)padding(?:-[a-z]+)?\s*:[^;]*!important/.test(
            body,
          );
        if (touchesToolbar && forcesSize) {
          violations.push(
            `${rel}: 行程头部工具栏 / 筛选 chip 禁止用 !important 改尺寸或内边距（用更高特异性规则 + 透明热区）：${selectorHint}`,
          );
        }
      }
      continue;
    }
    if (!/\.(ts|tsx)$/.test(rel)) continue;
    // B. 键盘态只认真实文本输入：口径集中在 lib/keyboard.ts，page 里不得自写 INPUT 判定
    if (
      /\.keyboardOpen\b/.test(text) &&
      !rel.endsWith('/lib/keyboard.ts') &&
      !/\b(isTextEntry|isViewportShrunkByKeyboard)\b/.test(text)
    ) {
      violations.push(
        `${rel}: 读写 keyboardOpen 必须使用 lib/keyboard.ts 的 isTextEntry / isViewportShrunkByKeyboard 判定`,
      );
    }
    // C. 卡片内行内操作（编辑 / 定位）只能进唯一操作槽 .ta-row-actions（rowActions.ts），不得各自绝对定位叠放；
    //    记一笔按钮按定稿设计固定在节点行 noderow 最后一列（圆形 ＋），不属于卡片槽位。
    if (
      /ti-edit-row-edit/.test(text) &&
      !rel.endsWith('/lib/rowActions.ts') &&
      !/\bensureRowActions\b/.test(text)
    ) {
      violations.push(
        `${rel}: 卡片内编辑按钮必须通过 lib/rowActions.ts 的 ensureRowActions 放入唯一 .ta-row-actions 槽`,
      );
    }
  }

  // 6) packages/ui 只保留共享在线 UI 入口
  const uiPkg = JSON.parse(readFileSync(join(root, 'packages/ui/package.json'), 'utf8'));
  if (!uiPkg.exports || !uiPkg.exports['./online']) {
    violations.push('packages/ui/package.json 必须导出 ./online 共享 UI 入口');
  }
  if (uiPkg.exports?.['.']) {
    violations.push('packages/ui/package.json 不应再导出旧本地壳根入口 "."');
  }

  return violations;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const violations = checkArchitecture(process.cwd());
  if (violations.length > 0) {
    console.error('架构检查未通过：');
    for (const item of violations) console.error(`  - ${item}`);
    process.exit(1);
  }
  console.log('架构检查通过。');
}
