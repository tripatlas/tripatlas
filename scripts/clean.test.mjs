import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { CLEAN_TARGETS, cleanWorkspace } from './clean.mjs';

const dirs = [];

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'tripatlas-clean-'));
  dirs.push(root);
  return root;
}

function write(root, rel, text = 'generated') {
  const target = join(root, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('仓库清理脚本', () => {
  it('--dry-run 只列出将删除的目标，不删除文件', () => {
    const root = makeRoot();
    const generated = ['apps/server/dist', 'tools/visual/artifacts'];
    for (const rel of generated) write(root, `${rel}/generated.js`);

    const result = cleanWorkspace(root, { dryRun: true });
    for (const rel of generated) {
      assert.ok(result.some((item) => item.path === rel && item.action === 'would-remove'));
      assert.equal(existsSync(join(root, `${rel}/generated.js`)), true);
    }
    assert.ok(result.some((item) => item.action === 'would-remove'));
    assert.ok(result.every((item) => item.action !== 'removed'));
  });

  it('只删除白名单目标并保留受保护文件与数据', () => {
    const root = makeRoot();
    const generatedTargets = ['apps/server/dist', 'packages/core/dist', 'tools/visual/dist', 'tools/visual/artifacts'];
    write(root, 'apps/server/dist/index.js');
    write(root, 'packages/core/dist/index.js');
    write(root, 'tools/visual/dist/run.js');
    write(root, 'tools/visual/artifacts/diff.png');
    assert.ok(CLEAN_TARGETS.includes('apps/mobile/android/app/build'));

    const protectedFiles = {
      '.env.local': 'SECRET=1',
      'apps/server/data/trip.db': 'db',
      '.slim/deepwork/state.md': 'local',
      'apps/mobile/android/keystore.properties': 'storePassword=secret',
      'apps/mobile/android/app/release.keystore': 'keystore',
      'apps/mobile/android/.gradle/cache.bin': 'cache',
      'apps/mobile/android/local.properties': 'sdk.dir=/sdk',
      'node_modules/pkg/index.js': 'module',
      'apps/server/src/index.ts': 'export {};\n',
    };
    for (const [rel, text] of Object.entries(protectedFiles)) write(root, rel, text);

    const result = cleanWorkspace(root);
    assert.ok(result.filter((item) => item.action === 'removed').length >= generatedTargets.length);
    for (const rel of generatedTargets) {
      assert.equal(existsSync(join(root, rel)), false, `${rel} 应被删除`);
    }
    for (const rel of Object.keys(protectedFiles)) {
      assert.equal(existsSync(join(root, rel)), true, `${rel} 必须保留`);
    }
  });
});
