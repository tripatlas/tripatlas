import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { checkArchitecture } from './check-architecture.mjs';
import { checkHygiene } from './check-hygiene.mjs';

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
  it('基线夹具无违规，并拦截兼容目录、文件输入与硬编码颜色', () => {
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

  it('拦截共享 UI 直接调用浏览器 API 与移动端错误入口', () => {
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

describe('卫生门禁自测', () => {
  it('放行普通源码并拦截本机路径与密钥', () => {
    const root = makeRoot();
    write(root, 'src/good.ts', 'export const ok = "/api/plans";\n');
    assert.deepEqual(checkHygiene(root), []);

    write(root, 'src/windows.ts', "const p = 'C:\\Users\\alice\\Desktop\\a.txt';\n");
    write(root, 'src/posix.ts', `const p = '${['', 'home', 'alice', 'project', 'file'].join('/')}';\n`);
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

  it('忽略构建产物目录与被排除的锁文件', () => {
    const root = makeRoot();
    write(root, 'dist/bundle.js', "const p = 'C:\\Users\\alice\\Desktop\\a.txt';\n");
    write(root, 'package-lock.json', `const p = '${['', 'home', 'alice', 'project', 'file'].join('/')}';\n`);
    assert.deepEqual(checkHygiene(root), []);
  });
});
