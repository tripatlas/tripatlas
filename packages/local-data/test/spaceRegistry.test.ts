import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { createSpaceRegistry, SpaceRegistryError } from '../src/spaceRegistry.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-spaces-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'spaces.db'));
  drivers.push(driver);
  await driver.open();
  let idCounter = 0;
  const registry = createSpaceRegistry(
    driver,
    { nowIso: () => '2026-03-01T00:00:00.000Z' },
    () => `space_test_${++idCounter}`,
  );
  await registry.init();
  return { registry, driver };
}

describe('设备级本地空间注册表', () => {
  it('默认兼容空间使用旧数据库名与旧附件目录，新建空间独立数据库与附件命名空间', async () => {
    const { registry } = await setup();
    const fallback = await registry.ensureDefaultSpace();
    expect(fallback.id).toBe('space_default');
    expect(fallback.databaseName).toBe('tripatlas_workspace');
    expect(fallback.attachmentNamespace).toBeNull();

    const created = await registry.createSpace('家庭旅行');
    expect(created.databaseName).toBe('tripatlas_workspace_space_test_1');
    expect(created.attachmentNamespace).toBe('space_test_1');
    expect(created.active).toBe(false);

    const list = await registry.listSpaces();
    expect(list.map((item) => item.id)).toEqual(['space_default', 'space_test_1']);
    expect(list[0]?.active).toBe(true);
    expect(list[1]?.active).toBe(false);
  });

  it('切换、重命名、删除受保护空间，并拒绝非法名称', async () => {
    const { registry } = await setup();
    await registry.ensureDefaultSpace();
    const created = await registry.createSpace('第二空间');

    await expect(registry.renameSpace(created.id, '  ')).rejects.toBeInstanceOf(SpaceRegistryError);
    const renamed = await registry.renameSpace(created.id, '新名字');
    expect(renamed.name).toBe('新名字');

    const active = await registry.setActiveSpace(created.id);
    expect(active.id).toBe(created.id);
    expect((await registry.listSpaces()).find((item) => item.id === created.id)?.active).toBe(true);

    await expect(registry.removeSpace(created.id)).rejects.toMatchObject({ code: 'SPACE_ACTIVE' });
    await registry.setActiveSpace('space_default');
    await expect(registry.renameSpace('missing', 'x')).rejects.toMatchObject({ code: 'SPACE_NOT_FOUND' });

    const removed = await registry.removeSpace(created.id);
    expect(removed.name).toBe('新名字');
    expect((await registry.listSpaces()).map((item) => item.id)).toEqual(['space_default']);
  });

  it('单设备同一账号只允许一个空间处于绑定态，解绑后可迁移绑定', async () => {
    const { registry } = await setup();
    await registry.ensureDefaultSpace();
    const second = await registry.createSpace('第二空间');

    await registry.claim({
      spaceId: 'space_default',
      instanceId: 'inst-1',
      accountId: 'acct-a',
      libraryId: 'lib-a',
    });
    expect(await registry.getBinding('space_default')).toMatchObject({ accountId: 'acct-a', libraryId: 'lib-a' });

    // 其他账号仍可在其他空间绑定。
    await registry.claim({
      spaceId: second.id,
      instanceId: 'inst-1',
      accountId: 'acct-b',
      libraryId: 'lib-b',
    });

    const conflict = await registry.findConflict({
      spaceId: second.id,
      instanceId: 'inst-1',
      accountId: 'acct-a',
    });
    expect(conflict).toMatchObject({ spaceId: 'space_default', accountId: 'acct-a' });

    await expect(registry.removeSpace(second.id)).rejects.toMatchObject({ code: 'SPACE_BOUND' });

    // 第二空间解绑后，账号 acct-a 仍被默认空间占用，不能在第二空间再次绑定。
    await registry.release(second.id);
    const conflictForSecond = await registry.findConflict({
      spaceId: second.id,
      instanceId: 'inst-1',
      accountId: 'acct-a',
    });
    expect(conflictForSecond).toMatchObject({ spaceId: 'space_default' });
    await expect(
      registry.claim({
        spaceId: second.id,
        instanceId: 'inst-1',
        accountId: 'acct-a',
        libraryId: 'lib-a2',
      }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_BOUND_IN_OTHER_SPACE' });

    await registry.release('space_default');
    await registry.claim({
      spaceId: second.id,
      instanceId: 'inst-1',
      accountId: 'acct-a',
      libraryId: 'lib-a2',
    });
    expect((await registry.getBinding(second.id))?.accountId).toBe('acct-a');
  });

  it('当前空间绑定其他账号时拒绝覆盖绑定', async () => {
    const { registry } = await setup();
    await registry.ensureDefaultSpace();
    await registry.claim({
      spaceId: 'space_default',
      instanceId: 'inst-1',
      accountId: 'acct-a',
      libraryId: 'lib-a',
    });
    await expect(
      registry.claim({
        spaceId: 'space_default',
        instanceId: 'inst-1',
        accountId: 'acct-b',
        libraryId: 'lib-b',
      }),
    ).rejects.toMatchObject({ code: 'SPACE_BOUND_OTHER_ACCOUNT' });
  });
});
