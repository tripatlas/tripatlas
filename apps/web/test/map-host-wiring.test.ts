/**
 * Web 入口必须注入地图凭证提供者。
 *
 * 共享地图适配器默认返回空凭证；只有 Web 入口（或宿主）调用
 * `setMapCredentialProvider` 后，构建期的地图 key 才会生效。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Web 入口地图凭证接线', () => {
  it('main.tsx 在渲染前引入 Web 地图适配器包装（注入凭证）', () => {
    const source = readFileSync(resolve(process.cwd(), 'src', 'main.tsx'), 'utf8');
    expect(source).toMatch(/import\s+['"]\.\/lib\/mapAdapter['"]\s*;/);
  });
});
