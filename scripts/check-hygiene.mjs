// 仓库卫生检查：禁止本机绝对路径、用户目录、模型密钥等进入受版本控制的文本文件。
// 规则用片段拼装，避免脚本自身命中；改规则时保持这一性质。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.gradle', '.idea', 'build']);
const SKIP_FILES = new Set(['package-lock.json', 'local.properties', '.env.local']);
const TEXT_EXT = /\.(ts|tsx|js|mjs|json|md|html|css|java|xml|gradle|properties|yml|yaml|txt)$/i;
// 构建期由 Capacitor 从 dist 复制的 Web 产物（已 gitignore），不是受版本控制的源码。
const GENERATED_DIRS = ['apps/mobile/android/app/src/main/assets'];

function isGenerated(fullPath) {
  const rel = relative(ROOT, fullPath).replace(/\\/g, '/');
  return GENERATED_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

const RULES = [
  {
    name: 'drive-absolute-path',
    re: new RegExp('\\b[A-Za-z]' + ':' + '\\\\' + '(Users|Work|Android|Program Files)\\b'),
  },
  {
    name: 'drive-absolute-path-forward',
    re: new RegExp('\\b[A-Za-z]' + ':' + '/' + '(Users|Work|Android|Program Files)/'),
  },
  {
    name: 'user-home-segment',
    re: new RegExp('Users' + '[\\\\/]' + '[A-Za-z0-9._-]+' + '[\\\\/]' + '(AppData|Desktop|Documents|Downloads)'),
  },
  {
    name: 'posix-home-path',
    re: new RegExp('(?:^|[\\s"\'`(])' + '/(?:Users|home|root)/' + '[A-Za-z0-9._-]+/'),
  },
  {
    name: 'model-api-secret',
    re: new RegExp(['s', 'k', '-or-v1-'].join('') + '[0-9a-fA-F]{40,}'),
  },
  {
    name: 'github-token',
    re: new RegExp('gh' + '[pousr]_' + '[A-Za-z0-9]{36,}'),
  },
  {
    name: 'aws-access-key-id',
    re: new RegExp('AK' + 'IA[0-9A-Z]{16}'),
  },
];

const hits = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || SKIP_FILES.has(entry)) continue;
    const full = join(dir, entry);
    if (isGenerated(full)) continue;
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full);
      continue;
    }
    if (!TEXT_EXT.test(entry) && !/^(?:\.env(?:\..+)?|Dockerfile(?:\..+)?)$/.test(entry)) continue;
    const text = readFileSync(full, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of RULES) {
        if (rule.re.test(lines[i])) {
          hits.push(`${relative(ROOT, full).replace(/\\/g, '/')}:${i + 1} [${rule.name}]`);
        }
      }
    }
  }
}

walk(ROOT);

if (hits.length > 0) {
  console.error('仓库卫生检查未通过：');
  for (const hit of hits) console.error(`  ${hit}`);
  process.exit(1);
}
console.log('仓库卫生检查通过。');
