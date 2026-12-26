// 仓库卫生检查：禁止本机绝对路径、用户目录、模型密钥等进入受版本控制的文本文件。
// 规则用片段拼装，避免脚本自身命中；改规则时保持这一性质。
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.gradle', '.idea', 'build']);
const SKIP_FILES = new Set(['package-lock.json', 'local.properties', '.env.local']);
const TEXT_EXT = /\.(ts|tsx|js|mjs|json|md|html|css|java|xml|gradle|properties|yml|yaml|txt|sh|sql|swift|kt|kts|toml|rs|pem|crt)$/i;
// 构建期由 Capacitor 从 dist 复制的 Web 产物（已 gitignore），不是受版本控制的源码。
const GENERATED_DIRS = ['apps/mobile/android/app/src/main/assets'];
// 仓库内确实需要入库的测试用证书/密钥（仅限本机冒烟固定夹具与调试 CA）；其余同名文件一律拦截。
const SENSITIVE_FILE_ALLOWLIST = [
  'apps/mobile/scripts/fixtures/sync-smoke-tls/',
  'apps/mobile/android/app/src/debug/res/raw/sync_smoke_ca.pem',
];
const SENSITIVE_FILE = /(?:^|\/)(?:keystore\.properties|.+\.(?:jks|p12|pfx|keystore|pem|key))$/i;

function isAllowlistedSensitiveFixture(normalized) {
  return SENSITIVE_FILE_ALLOWLIST.some((prefix) =>
    prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized === prefix,
  );
}

function isGenerated(root, fullPath) {
  const rel = relative(root, fullPath).replace(/\\/g, '/');
  return GENERATED_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

export const HYGIENE_RULES = [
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
    name: 'posix-user-home-path',
    re: new RegExp('(?:^|[\\s"\'`(])/(?:Users|home|root)/' + '[A-Za-z0-9._-]+/'),
  },
  {
    name: 'private-key-block',
    re: new RegExp(['-----BEGIN ', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join('')),
  },
  {
    name: 'model-api-secret',
    re: new RegExp(['s', 'k', '-or-v1-'].join('') + '[0-9a-fA-F]{40,}'),
  },
  {
    name: 'openai-api-secret',
    re: new RegExp(['s', 'k', '-(?:proj-)?'].join('') + '[A-Za-z0-9_-]{40,}'),
  },
];

function scanFile(root, relPath, hits) {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((part) => SKIP_DIRS.has(part))) return;
  const base = segments[segments.length - 1];
  if (!base || SKIP_FILES.has(base)) return;
  const full = join(root, relPath);
  if (isGenerated(root, full)) return;
  const allowlistedFixture = isAllowlistedSensitiveFixture(normalized);
  if (SENSITIVE_FILE.test(normalized) && !allowlistedFixture) {
    hits.push(`${normalized} [sensitive-file]`);
    return;
  }
  if (!TEXT_EXT.test(normalized)) return;
  let stat;
  try {
    stat = statSync(full);
  } catch {
    return;
  }
  if (!stat.isFile()) return;
  const text = readFileSync(full, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const rule of HYGIENE_RULES) {
      if (allowlistedFixture && rule.name === 'private-key-block') continue;
      if (rule.re.test(lines[i])) {
        hits.push(`${normalized}:${i + 1} [${rule.name}]`);
      }
    }
  }
}

/** 执行卫生检查；返回命中描述数组。 */
export function checkHygiene(root = process.cwd()) {
  const hits = [];
  const listed = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8' },
  );

  if (!listed.error && listed.status === 0) {
    for (const relPath of String(listed.stdout ?? '').split('\0')) {
      if (relPath) scanFile(root, relPath, hits);
    }
    return hits;
  }

  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry) || SKIP_FILES.has(entry)) continue;
      const full = join(dir, entry);
      if (isGenerated(root, full)) continue;
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      scanFile(root, relative(root, full), hits);
    }
  }

  walk(root);
  return hits;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const hits = checkHygiene(process.cwd());
  if (hits.length > 0) {
    console.error('仓库卫生检查未通过：');
    for (const hit of hits) console.error(`  ${hit}`);
    process.exit(1);
  }
  console.log('仓库卫生检查通过。');
}
