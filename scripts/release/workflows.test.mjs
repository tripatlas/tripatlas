import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');

function readWorkflow(name) {
  return readFileSync(path.join(workflowsDir, name), 'utf8');
}

function jobBlock(workflowText, jobName) {
  const lines = workflowText.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^  ${jobName}:\\s*$`).test(line));
  assert.notEqual(start, -1, `缺少 job：${jobName}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('所有 workflow Actions 固定到 40 位 commit SHA 并保留版本注释', () => {
  const files = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length > 0);
  for (const file of files) {
    const lines = readWorkflow(file).split(/\r?\n/);
    for (const line of lines) {
      const match = /^\s*-?\s*uses:\s*(\S+)(?:\s+#\s*(.*))?$/.exec(line);
      if (!match) continue;
      assert.match(match[1], /^[^@\s]+@[0-9a-f]{40}$/, `${file}：Action 未固定到 40 位 SHA：${match[1]}`);
      assert.match(match[2] ?? '', /^v\d+(?:\.\d+){0,2}$/, `${file}：缺少版本注释：${line.trim()}`);
    }
  }
});

test('Release Please 缺少 RELEASE_PLEASE_TOKEN 时显式失败，不回退 GITHUB_TOKEN', () => {
  const text = readWorkflow('release-please.yml');
  assert.match(text, /run:\s*node scripts\/release\/check-release-please-token\.mjs/);
  assert.match(text, /RELEASE_PLEASE_TOKEN:\s*\$\{\{\s*secrets\.RELEASE_PLEASE_TOKEN\s*\}\}/);
  assert.doesNotMatch(text, /secrets\.RELEASE_PLEASE_TOKEN\s*\|\|/);
  const actionStep = /uses:\s*googleapis\/release-please-action@[0-9a-f]{40}[^\n]*\n\s+with:\n([\s\S]*?)(?:\n\s{6}-|\n\s*$)/.exec(text);
  assert.ok(actionStep, '缺少 Release Please action 配置');
  assert.match(actionStep[1], /^\s+token:\s*\$\{\{\s*secrets\.RELEASE_PLEASE_TOKEN\s*\}\}\s*$/m);
  assert.doesNotMatch(actionStep[1], /GITHUB_TOKEN/);
});

test('Android、镜像与发布 job 均绑定 release environment', () => {
  const release = readWorkflow('release.yml');
  for (const job of ['android', 'image', 'publish']) {
    assert.match(jobBlock(release, job), /^\s+environment:\s*release\s*$/m, `${job} 应绑定 environment: release`);
  }
});

test('Android 发布 job 在构建后校验签名指纹与版本并注入期望值', () => {
  const android = jobBlock(readWorkflow('release.yml'), 'android');
  assert.match(android, /node scripts\/release\/verify-android-artifacts\.mjs/);
  assert.match(android, /EXPECTED_CERT_SHA256:\s*\$\{\{\s*vars\.ANDROID_RELEASE_CERT_SHA256\s*\}\}/);
  assert.match(android, /EXPECTED_CERT_SHA256:\s*\$\{\{\s*steps\.keystore\.outputs\.cert_sha256\s*\}\}/);
  assert.match(android, /EXPECTED_VERSION_NAME:\s*\$\{\{\s*needs\.verify\.outputs\.version\s*\}\}/);
  assert.match(android, /EXPECTED_VERSION_CODE:\s*\$\{\{\s*needs\.verify\.outputs\.version_code\s*\}\}/);
});

test('Android 发布 job 与 Web 镜像一致地注入地图凭证', () => {
  const release = readWorkflow('release.yml');
  const android = jobBlock(release, 'android');
  const image = jobBlock(release, 'image');
  for (const [name, pattern] of [
    ['VITE_AMAP_KEY', /VITE_AMAP_KEY:\s*\$\{\{\s*secrets\.VITE_AMAP_KEY\s*\|\|\s*\(needs\.verify\.outputs\.publish != 'true' && 'ci-placeholder-amap-key' \|\| ''\)\s*\}\}/],
    ['VITE_AMAP_SECURITY_CODE', /VITE_AMAP_SECURITY_CODE:\s*\$\{\{\s*secrets\.VITE_AMAP_SECURITY_CODE\s*\}\}/],
    ['VITE_TENCENT_KEY', /VITE_TENCENT_KEY:\s*\$\{\{\s*secrets\.VITE_TENCENT_KEY\s*\}\}/],
  ]) {
    assert.match(android, pattern, `Android 发布构建必须与 Web 镜像一致注入 ${name}`);
  }
  assert.match(image, /VITE_AMAP_KEY=\$\{\{\s*secrets\.VITE_AMAP_KEY\s*\|\|\s*\(needs\.verify\.outputs\.publish != 'true' && 'ci-placeholder-amap-key' \|\| ''\)\s*\}\}/);
  assert.match(image, /VITE_AMAP_SECURITY_CODE=\$\{\{\s*secrets\.VITE_AMAP_SECURITY_CODE\s*\}\}/);
});

test('发布 job 等待 Release Please 完成创建 Release 并允许冲突后补传产物', () => {
  const publish = jobBlock(readWorkflow('release.yml'), 'publish');
  assert.match(publish, /gh run list --workflow=release-please\.yml/);
  assert.match(publish, /actions:\s*read/);
  assert.match(publish, /gh release upload "\$TAG" "\$\{ASSETS\[@\]\}" --clobber/);
});

test('正式发布采用草稿先行，全部产物上传完成后才公开且草稿模式立即建 tag', () => {
  const publish = jobBlock(readWorkflow('release.yml'), 'publish');
  const uploadPos = publish.indexOf('gh release upload "$TAG" "${ASSETS[@]}" --clobber');
  const undraftPos = publish.indexOf('-F draft=false');
  assert.notEqual(uploadPos, -1, '缺少上传草稿产物步骤');
  assert.notEqual(undraftPos, -1, '缺少取消草稿发布步骤');
  assert.ok(uploadPos < undraftPos, '必须先上传全部产物再公开 Release');
  assert.match(publish, /CREATE_ARGS=\(--title "\$TAG" --generate-notes --draft\)/);
  assert.match(publish, /make_latest=legacy/);
  assert.match(publish, /make_latest=false/);

  const config = JSON.parse(readFileSync(path.join(repoRoot, 'release-please-config.json'), 'utf8'));
  assert.equal(config.draft, true, 'Release Please 应创建草稿 Release，避免提前进入 /releases/latest');
  assert.equal(config['force-tag-creation'], true, '草稿模式必须立即创建 tag 以触发 release.yml');
});

test('Dependabot 覆盖 github-actions 与分组后的 npm 更新', () => {
  const dependabot = readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
  assert.match(dependabot, /^version:\s*2\s*$/m);
  const ecosystems = [...dependabot.matchAll(/package-ecosystem:\s*([a-z-]+)/g)].map((match) => match[1]);
  assert.deepEqual(ecosystems, ['github-actions', 'npm']);
  assert.match(dependabot, /update-types:\s*\n\s*-\s*minor\s*\n\s*-\s*patch/);
});
