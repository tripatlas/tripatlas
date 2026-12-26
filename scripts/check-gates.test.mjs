import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkArchitecture } from './check-architecture.mjs';
import { checkHygiene } from './check-hygiene.mjs';
import {
  DEFAULT_VISUAL_DOCKER_TIMEOUT_MS,
  DEFAULT_VISUAL_RUN_TIMEOUT_MS,
  VISUAL_NODE_MODULES_VOLUME,
  buildContainerRemoveArgs,
  buildDockerRunArgs,
  buildVolumeInitArgs,
  resolveHostIdentity,
  resolvePlaywrightImage,
  resolveVisualDockerTimeoutMs,
  resolveVisualRunTimeoutMs,
} from '../tools/visual/config.mjs';

const dirs = [];

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'tripatlas-gate-'));
  dirs.push(root);
  return root;
}

function write(root, rel, text) {
  const target = join(root, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

function initGit(root) {
  const result = spawnSync('git', ['init'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function writeArchitectureBaseline(root) {
  write(root, 'packages/ui/package.json', JSON.stringify({ exports: { './online': './src/online/index.ts' } }));
  write(root, 'packages/ui/src/online/theme.ts', 'export const TOKENS_CSS = "";\n');
  write(root, 'packages/ui/src/online/lib/capabilities.ts', "export { capabilities } from '@tripatlas/core/permissions';\n");
  write(root, 'apps/mobile/src/main.tsx', "import { OnlineApp } from '@tripatlas/ui/online';\nexport const app = OnlineApp;\n");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('架构门禁自测', () => {
  it('拦截离轨违规包，但放行受控目录/文件与已许可硬编码颜色', () => {
    const root = makeRoot();
    writeArchitectureBaseline(root);
    assert.deepEqual(checkArchitecture(root), []);

    write(root, 'apps/web/src/pages/Home.tsx', 'export const Home = 1;\n');
    write(root, 'packages/ui/src/online/component.tsx', "export const C = () => <input type=\"file\" />;\n");
    write(root, 'packages/ui/src/online/style.ts', "export const color = '#ff0000';\n");
    const violations = checkArchitecture(root);
    assert.ok(violations.some((item) => item.includes('Web 兼容包装目录')));
    assert.ok(violations.some((item) => item.includes('<input type="file">')));
    assert.ok(violations.some((item) => item.includes('禁止硬编码颜色')));
  });

  it('UI 回归硬约束：拦截吸顶被覆盖、!important 改工具栏尺寸、自写键盘判定与绕过编辑操作槽', () => {
    const root = makeRoot();
    writeArchitectureBaseline(root);
    // 干净基线 + 合规写法全部放行。
    write(
      root,
      'packages/ui/src/online/styles/good.css',
      '.sidehead{position:sticky;top:0}\n.ta-editbar .ta-trip-save-btn{height:32px}\n',
    );
    write(
      root,
      'packages/ui/src/online/pages/Good.tsx',
      [
        "import { isTextEntry } from '../lib/keyboard.js';",
        'export const f = (root: HTMLElement) => { root.dataset.keyboardOpen = isTextEntry(null) ? "true" : ""; };',
        "export { ensureRowActions } from '../lib/rowActions.js';",
        'export const cls = "ti-edit-row-edit";',
        'export const recordCls = "ta-rec__node-act";',
      ].join('\n') + '\n',
    );
    assert.deepEqual(checkArchitecture(root), []);

    // 坏样例：吸顶被覆盖 + 工具栏 !important；自写 keyboardOpen 判定；编辑按钮绕过 rowActions。
    write(
      root,
      'packages/ui/src/online/styles/bad.css',
      [
        '.ta-plan-shell .sidehead{position:static;}',
        '.ta-shell .chips button{height:44px !important;}',
        '.ta-editbar .ta-trip-edit-toggle{min-height:32px !important;}',
      ].join('\n') + '\n',
    );
    write(root, 'packages/ui/src/online/pages/BadKeyboard.tsx', "export const open = (el: HTMLElement) => { el.dataset.keyboardOpen = 'true'; };\n");
    write(
      root,
      'packages/ui/src/online/components/BadRecord.tsx',
      "export const c = 'ti-edit-row-edit';\n",
    );
    const violations = checkArchitecture(root);
    assert.ok(violations.some((item) => item.includes('position:static') && item.includes('.sidehead')));
    assert.ok(violations.some((item) => item.includes('禁止用 !important') && item.includes('.chips button')));
    assert.ok(violations.some((item) => item.includes('禁止用 !important') && item.includes('.ta-editbar')));
    assert.ok(violations.some((item) => item.includes('keyboardOpen') && item.includes('lib/keyboard.ts')));
    assert.ok(violations.some((item) => item.includes('ensureRowActions') && item.includes('.ta-row-actions')));
  });

  it('禁止共享 UI 直接调用浏览器 API 与移动端自行创建壳', () => {
    const root = makeRoot();
    writeArchitectureBaseline(root);
    write(root, 'packages/ui/src/online/bad.ts', 'export const x = localStorage.getItem("k");\n');
    write(root, 'apps/mobile/src/main.tsx', "import { App } from '@tripatlas/ui';\nexport const app = App;\n");
    const violations = checkArchitecture(root);
    assert.ok(violations.some((item) => item.includes('localStorage')));
    assert.ok(violations.some((item) => item.includes('必须挂载共享 UI 的 OnlineApp')));
    assert.ok(violations.some((item) => item.includes('禁止旧的 @tripatlas/ui 根入口')));
  });
});

const LEAK = `const p = '${['', 'home', 'alice', 'project', 'file'].join('/')}';\n`;

describe('卫生门禁自测', () => {
  it('放行普通源码并拦截本机路径与密钥', () => {
    const root = makeRoot();
    write(root, 'src/good.ts', 'export const ok = "/api/plans";\n');
    assert.deepEqual(checkHygiene(root), []);

    write(root, 'src/windows.ts', "const p = 'C:\\Users\\alice\\Desktop\\a.txt';\n");
    write(root, 'src/posix.ts', LEAK);
    write(root, 'src/key.md', `const key = '${['sk', '-or-v1-'].join('')}${'a'.repeat(48)}';\n`);
    write(root, 'src/openai.md', `const key = '${['sk', '-proj-'].join('')}${'b'.repeat(48)}';\n`);
    write(root, 'src/pem.txt', `-----BEGIN ${'PRIVATE KEY-----'}\n`);
    const hits = checkHygiene(root);
    assert.ok(hits.some((item) => item.includes('[drive-absolute-path]')));
    assert.ok(hits.some((item) => item.includes('[user-home-segment]')));
    assert.ok(hits.some((item) => item.includes('[posix-user-home-path]')));
    assert.ok(hits.some((item) => item.includes('[model-api-secret]')));
    assert.ok(hits.some((item) => item.includes('[openai-api-secret]')));
    assert.ok(hits.some((item) => item.includes('[private-key-block]')));
  });

  it('拒绝受版本控制的签名材料与私钥，并放行白名单夹具', () => {
    const root = makeRoot();
    initGit(root);
    write(root, 'android/keystore.properties', 'storePassword=fixture\n');
    write(root, 'keys/release.jks', 'binary-fixture\n');
    write(root, 'certs/server.pem', 'not-a-real-key\n');
    write(root, 'certs/server.key', `-----BEGIN ${'PRIVATE KEY-----'}\n`);
    write(root, 'certs/server.crt', 'certificate\n');
    write(root, 'apps/mobile/scripts/fixtures/sync-smoke-tls/ca.key', `-----BEGIN ${'PRIVATE KEY-----'}\n`);
    write(root, 'apps/mobile/scripts/fixtures/sync-smoke-tls/ca.crt', 'certificate\n');
    write(root, 'apps/mobile/android/app/src/debug/res/raw/sync_smoke_ca.pem', 'certificate\n');
    const add = spawnSync('git', ['add', '-f', '.'], { cwd: root, encoding: 'utf8' });
    assert.equal(add.status, 0, add.stderr || add.stdout);

    const hits = checkHygiene(root);
    for (const path of ['android/keystore.properties', 'keys/release.jks', 'certs/server.pem', 'certs/server.key']) {
      assert.ok(hits.some((item) => item === `${path} [sensitive-file]`), `应拦截 ${path}: ${hits.join(', ')}`);
    }
    assert.ok(!hits.some((item) => item.includes('apps/mobile/scripts/fixtures/sync-smoke-tls/')));
    assert.ok(!hits.some((item) => item.includes('sync_smoke_ca.pem')));
  });

  it('扩展扫描脚本、SQL、Swift、Kotlin、Rust 与证书文本中的泄漏', () => {
    const root = makeRoot();
    for (const file of ['ops/deploy.sh', 'db/schema.sql', 'ios/App.swift', 'android/Main.kt', 'src/util.rs', 'certs/ca.crt']) {
      write(root, file, `${LEAK}`);
    }
    const hits = checkHygiene(root);
    for (const file of ['ops/deploy.sh', 'db/schema.sql', 'ios/App.swift', 'android/Main.kt', 'src/util.rs', 'certs/ca.crt']) {
      assert.ok(hits.some((item) => item.startsWith(`${file}:1`)), `应扫描 ${file}`);
    }
  });

  it('忽略构建产物目录与被排除的锁文件', () => {
    const root = makeRoot();
    write(root, 'dist/bundle.js', "const p = 'C:\\Users\\alice\\Desktop\\a.txt';\n");
    write(root, 'package-lock.json', LEAK);
    assert.deepEqual(checkHygiene(root), []);
  });

  it('Git 仓库中只扫描受控与未忽略文件，跳过忽略的本机状态', () => {
    const root = makeRoot();
    initGit(root);
    write(
      root,
      '.gitignore',
      '.env.local\n.env\n.slim/deepwork/\napps/server/data/\ndist/\ntools/visual/artifacts/\n',
    );
    write(root, '.slim/deepwork/state.md', LEAK);
    write(root, 'apps/server/data/trip.db.txt', LEAK);
    write(root, '.env.local', LEAK);
    write(root, 'dist/bundle.js', LEAK);
    write(root, 'tools/visual/artifacts/diff.txt', LEAK);
    write(root, 'src/tracked.ts', LEAK);
    write(root, 'src/untracked.ts', LEAK);
    const add = spawnSync('git', ['add', '.gitignore', 'src/tracked.ts'], { cwd: root, encoding: 'utf8' });
    assert.equal(add.status, 0, add.stderr || add.stdout);

    const hits = checkHygiene(root);
    assert.ok(hits.some((item) => item.startsWith('src/tracked.ts:')));
    assert.ok(hits.some((item) => item.startsWith('src/untracked.ts:')));
    assert.ok(hits.every((item) => item.startsWith('src/')));
  });
});

describe('流水线配置一致性', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));

  it('CI PR 类型与 Release Please changelog sections 一致', () => {
    const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    const types = /types:\s*\|\s*\r?\n((?:[ \t]+[a-z0-9_-]+\r?\n?)+)/.exec(ci);
    assert.ok(types, 'ci.yml 应包含 PR 标题 types 列表');
    const ciTypes = types[1].trim().split(/\s+/).sort();
    const config = JSON.parse(readFileSync(join(repoRoot, 'release-please-config.json'), 'utf8'));
    const releaseTypes = config['changelog-sections'].map((section) => section.type).sort();
    assert.deepEqual(ciTypes, releaseTypes);
  });

  it('工作流引用的 Repository Secrets 与 Variables 与 README 发布配置表一致', () => {
    const workflowsDir = join(repoRoot, '.github/workflows');
    const referenced = new Set();
    const referencedVars = new Set();
    for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      for (const match of text.matchAll(/secrets\.([A-Z][A-Z0-9_]*)/g)) {
        if (match[1] !== 'GITHUB_TOKEN') referenced.add(match[1]);
      }
      for (const match of text.matchAll(/vars\.([A-Z][A-Z0-9_]*)/g)) referencedVars.add(match[1]);
    }
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    const marker = '发布所需 Repository Secrets';
    const start = readme.indexOf(marker);
    assert.notEqual(start, -1, 'README 应包含发布所需 Repository Secrets 表');
    const variablesMarker = '发布所需 Repository Variables';
    const variablesStart = readme.indexOf(variablesMarker, start);
    assert.notEqual(variablesStart, -1, 'README 应包含发布所需 Repository Variables 说明');
    const documented = new Set();
    for (const match of readme.slice(start, variablesStart).matchAll(/`([A-Z][A-Z0-9_]*)`/g)) {
      if (match[1] !== 'GITHUB_TOKEN') documented.add(match[1]);
    }
    assert.deepEqual([...referenced].sort(), [...documented].sort());
    const documentedVars = new Set();
    for (const match of readme.slice(variablesStart).matchAll(/`([A-Z][A-Z0-9_]*)`/g)) {
      documentedVars.add(match[1]);
    }
    assert.deepEqual([...referencedVars].sort(), [...documentedVars].sort());
  });
});

describe('视觉回归固定容器配置', () => {
  const image = 'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199';
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));

  it('Playwright 镜像按锁文件版本固定 digest，未登记版本直接失败', () => {
    assert.equal(resolvePlaywrightImage('1.66.1'), image);
    assert.throws(() => resolvePlaywrightImage('9.9.9'), /固定 digest/);
    assert.throws(() => resolvePlaywrightImage(''), /已锁定版本/);
  });

  it('非 root 运行身份在类 Unix 使用宿主 uid/gid，Windows 回退 1000:1000', () => {
    assert.deepEqual(resolveHostIdentity(1001, 127), { uid: 1001, gid: 127 });
    assert.deepEqual(resolveHostIdentity(undefined, undefined), { uid: 1000, gid: 1000 });
    assert.deepEqual(resolveHostIdentity(-1, 1.5), { uid: 1000, gid: 1000 });
    assert.deepEqual(resolveHostIdentity(0, 0), { uid: 1000, gid: 1000 });
  });

  it('运行超时与 Docker 超时支持环境变量覆盖并校验非法值', () => {
    assert.equal(resolveVisualRunTimeoutMs({}), DEFAULT_VISUAL_RUN_TIMEOUT_MS);
    assert.equal(resolveVisualDockerTimeoutMs({}), DEFAULT_VISUAL_DOCKER_TIMEOUT_MS);
    assert.equal(resolveVisualRunTimeoutMs({ VISUAL_RUN_TIMEOUT_MS: '120000' }), 120000);
    assert.equal(resolveVisualDockerTimeoutMs({ VISUAL_DOCKER_TIMEOUT_MS: '180000' }), 180000);
    assert.throws(() => resolveVisualRunTimeoutMs({ VISUAL_RUN_TIMEOUT_MS: '0' }), /VISUAL_RUN_TIMEOUT_MS/);
    assert.throws(() => resolveVisualDockerTimeoutMs({ VISUAL_DOCKER_TIMEOUT_MS: 'abc' }), /VISUAL_DOCKER_TIMEOUT_MS/);
  });

  it('依赖卷先以最小权限 chown，再用 --user/--init/--cap-drop 运行固定摘要镜像', () => {
    const initArgs = buildVolumeInitArgs({ image, volume: VISUAL_NODE_MODULES_VOLUME, uid: 1001, gid: 127 });
    assert.deepEqual(initArgs.slice(0, 10), [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '0:0',
      '--cap-drop',
      'ALL',
      '--cap-add',
      'CHOWN',
    ]);
    assert.deepEqual(initArgs.slice(-8), [
      '-v',
      `${VISUAL_NODE_MODULES_VOLUME}:/deps`,
      '--entrypoint',
      'chown',
      image,
      '-R',
      '1001:127',
      '/deps',
    ]);

    const args = buildDockerRunArgs({
      image,
      repoRoot: '/workspace/tripatlas',
      lockHash: 'abc123',
      uid: 1001,
      gid: 127,
      containerName: 'tripatlas-visual-test',
      extraEnv: { VISUAL_MAX_DIFF_PIXELS: '3', VISUAL_RUN_TIMEOUT_MS: '120000' },
      visualArgs: ['--check-only', '--target=desktop'],
    });
    assert.deepEqual(args.slice(0, 10), ['run', '--rm', '--init', '--name', 'tripatlas-visual-test', '--user', '1001:127', '--cap-drop', 'ALL', '--security-opt']);
    assert.equal(args[10], 'no-new-privileges');
    assert.ok(args.includes('/workspace/tripatlas:/work'));
    assert.ok(args.includes('type=volume,source=tripatlas-visual-node_modules,target=/work/node_modules,volume-nocopy'));
    assert.ok(args.includes('HOME=/tmp'));
    assert.ok(args.includes('VISUAL_LOCK_HASH=abc123'));
    assert.ok(args.includes('VISUAL_MAX_DIFF_PIXELS=3'));
    assert.ok(args.includes('VISUAL_RUN_TIMEOUT_MS=120000'));
    const imageIndex = args.lastIndexOf(image);
    assert.ok(imageIndex > 0);
    assert.deepEqual(args.slice(imageIndex), [
      image,
      'bash',
      '-lc',
      args[imageIndex + 3],
      '--',
      '--check-only',
      '--target=desktop',
    ]);
    assert.deepEqual(buildContainerRemoveArgs('tripatlas-visual-test'), ['rm', '-f', 'tripatlas-visual-test']);
  });

  it('运行脚本接入超时与信号清理', () => {
    const dockerSource = readFileSync(join(repoRoot, 'tools/visual/docker.mjs'), 'utf8');
    const runSource = readFileSync(join(repoRoot, 'tools/visual/run.mjs'), 'utf8');
    assert.match(dockerSource, /process\.on\('SIGINT'/);
    assert.match(dockerSource, /process\.on\('SIGTERM'/);
    assert.match(dockerSource, /buildContainerRemoveArgs/);
    assert.match(dockerSource, /resolveVisualDockerTimeoutMs/);
    assert.match(runSource, /process\.on\('SIGINT'/);
    assert.match(runSource, /process\.on\('SIGTERM'/);
    assert.match(runSource, /closeAllConnections/);
    assert.match(runSource, /resolveVisualRunTimeoutMs/);
  });
});
