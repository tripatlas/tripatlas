/**
 * 发布产物密钥检查：扫描构建后的 Web 资源目录，以及 APK/AAB 内的包内资源，
 * 发现疑似模型 API Key 或构建期注入的模型密钥时以非零状态退出。
 * 不打印密钥明文，只输出文件/条目位置与命中类型。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const SECRET_PATTERNS = [
  { label: 'OpenRouter API Key', regex: /sk-or-v1-[A-Za-z0-9_-]{16,}/ },
  { label: 'Anthropic API Key', regex: /sk-ant-[A-Za-z0-9_-]{16,}/ },
  { label: 'Google API Key', regex: /AIza[0-9A-Za-z_-]{30,}/ },
  { label: 'OpenAI 风格 API Key', regex: /sk-[A-Za-z0-9_-]{20,}/ },
  { label: '同步设备凭证', regex: /\bttd_[A-Za-z0-9_-]{20,}/ },
];

/** 日志/探针输出中的敏感模式（避免任何令牌、口令或授权头进入 logcat/探针）。 */
const LOG_SECRET_PATTERNS = [
  ...SECRET_PATTERNS,
  { label: 'Bearer 授权令牌', regex: /Bearer\s+[A-Za-z0-9._~+/-]{16,}=*/i },
  { label: '同步预览令牌字段', regex: /(?:preview_token|device_credential|sessionToken|apiKey|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}/i },
];

/** 扫描日志或探针文本中的敏感信息，只返回命中类型。 */
export function findSensitiveLogLeaks(text) {
  const kinds = [];
  for (const { label, regex } of LOG_SECRET_PATTERNS) {
    if (regex.test(text)) kinds.push(label);
  }
  return kinds;
}

const TEXT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.html',
  '.htm',
  '.json',
  '.txt',
  '.xml',
  '.css',
  '.map',
]);

const MAX_ARCHIVE_ENTRY_BYTES = 20 * 1024 * 1024;

/** 浏览器端公开凭证/非敏感配置：允许留在构建产物中，不按秘密值精确匹配。 */
const PUBLIC_VITE_KEYS = new Set([
  'VITE_API_BASE_URL',
  'VITE_AMAP_KEY',
  'VITE_AMAP_SECURITY_CODE',
  'VITE_TENCENT_KEY',
  'VITE_OPENROUTER_MODEL',
  'VITE_OPENROUTER_BASE_URL',
  'VITE_SYNC_ALLOW_INSECURE_LOCALHOST',
]);
const SENSITIVE_VITE_KEY = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|PRIVATE|AUTH|COOKIE|SESSION)(?:_|$)/i;

/** 是否为需要从构建产物中清除的敏感 VITE_* 键名（地图凭证等公开变量除外）。 */
export function isSensitiveViteKey(name) {
  if (!/^VITE_[A-Z0-9_]+$/i.test(name)) return false;
  if (PUBLIC_VITE_KEYS.has(name.toUpperCase())) return false;
  return SENSITIVE_VITE_KEY.test(name);
}

/** 从进程环境或 .env 内容中收集所有敏感 VITE_* 构建期取值（用于精确匹配）。 */
export function collectViteSecretValues(env = {}) {
  const values = [];
  for (const [name, raw] of Object.entries(env)) {
    if (!isSensitiveViteKey(name)) continue;
    const value = typeof raw === 'string' ? raw.replace(/^['"]|['"]$/g, '').trim() : '';
    if (value.length >= 8 && !values.includes(value)) values.push(value);
  }
  return values;
}

/** 从环境变量与 .env 文件收集构建期敏感 VITE_* 取值（用于精确匹配）。 */
export function loadKnownSecrets(cwd = process.cwd()) {
  const values = collectViteSecretValues(process.env);
  for (const name of ['.env.local', '.env']) {
    const path = join(cwd, name);
    if (!existsSync(path)) continue;
    const env = {};
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      env[match[1]] = match[2];
    }
    for (const value of collectViteSecretValues(env)) {
      if (!values.includes(value)) values.push(value);
    }
  }
  return values;
}

/** 在文本中查找疑似密钥，只返回命中类型。 */
export function findSecretKinds(text, knownSecrets = []) {
  const kinds = [];
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) kinds.push(label);
  }
  for (const secret of knownSecrets) {
    if (secret && text.includes(secret)) {
      kinds.push('构建期注入的模型密钥');
      break;
    }
  }
  return kinds;
}

function walkDirectory(dir, out) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkDirectory(full, out);
    else out.push(full);
  }
}

function isZip(buffer) {
  return buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
}

/** 读取 ZIP（APK/AAB）中的文本条目并回调。返回扫描到的条目数。 */
function scanZip(buffer, onEntry) {
  let eocd = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/APK/AAB 文件');
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  let scanned = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) continue;
    const inWebAssets = name.includes('assets/public/');
    const textEntry = TEXT_EXTENSIONS.has(extname(name).toLowerCase());
    const binaryEntry = name === 'resources.arsc' || /(?:^|\/)classes\d*\.dex$/.test(name);
    if (!inWebAssets && !textEntry && !binaryEntry) continue;
    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) continue;
    const compressed = buffer.subarray(dataStart, dataEnd);
    let content;
    try {
      if (method === 0) content = compressed;
      else if (method === 8) content = inflateRawSync(compressed);
      else continue;
    } catch {
      continue;
    }
    // resources.arsc 的字符串池可能是 UTF-16LE，同时按两种编码解码后匹配，避免漏检。
    onEntry(name, `${content.toString('utf8')}\n${content.toString('utf16le')}`);
    scanned += 1;
  }
  return scanned;
}

function scanPath(path, knownSecrets, findings) {
  const stat = statSync(path);
  if (stat.isDirectory()) {
    const files = [];
    walkDirectory(path, files);
    let scanned = 0;
    for (const file of files) scanned += scanPath(file, knownSecrets, findings);
    return scanned;
  }
  const buffer = readFileSync(path);
  if (path.toLowerCase().endsWith('.apk') || path.toLowerCase().endsWith('.aab') || isZip(buffer)) {
    let scannedEntries = 0;
    scanZip(buffer, (entryName, text) => {
      scannedEntries += 1;
      const kinds = findSecretKinds(text, knownSecrets);
      if (kinds.length > 0) findings.push(`${path}!/${entryName}: ${[...new Set(kinds)].join('、')}`);
    });
    return scannedEntries;
  }
  const kinds = findSecretKinds(buffer.toString('utf8'), knownSecrets);
  if (kinds.length > 0) findings.push(`${path}: ${[...new Set(kinds)].join('、')}`);
  return 1;
}

/** 扫描若干目录/文件，返回发现列表与扫描条目数。 */
export function scanReleaseInputs(inputs, knownSecrets = loadKnownSecrets()) {
  const findings = [];
  let scanned = 0;
  for (const input of inputs) {
    if (!existsSync(input)) throw new Error(`扫描路径不存在：${input}`);
    scanned += scanPath(input, knownSecrets, findings);
  }
  return { findings, scanned };
}

function main() {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) {
    console.error('用法：node scripts/check-release-secrets.mjs <目录或 APK/AAB 路径...>');
    process.exit(2);
  }
  try {
    const { findings, scanned } = scanReleaseInputs(inputs);
    if (findings.length > 0) {
      console.error('发布产物中发现疑似密钥，请移除构建期敏感环境变量后重新构建：');
      for (const finding of findings) console.error(`- ${finding}`);
      process.exit(1);
    }
    console.log(`发布产物密钥检查通过（扫描 ${scanned} 个文件/条目）。`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && /check-release-secrets\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))) {
  main();
}
