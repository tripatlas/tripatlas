#!/usr/bin/env node
/* global console, process */
/**
 * 将 SQL 迁移同步到构建产物目录。
 *
 * `tsc` 只编译 TypeScript，不会复制 `.sql` 文件；如果构建后不同步迁移，
 * `node dist/index.js` 启动时只能看到上一次构建遗留的迁移，导致新表缺失。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src/db/migrations');
const target = path.join(root, 'dist/db/migrations');

if (!existsSync(source)) {
  console.error(`[copy-migrations] 迁移源目录不存在：${source}`);
  process.exit(1);
}

mkdirSync(target, { recursive: true });
for (const entry of readdirSync(target)) {
  if (entry.endsWith('.sql')) rmSync(path.join(target, entry));
}
cpSync(source, target, { recursive: true });
const count = readdirSync(target).filter((entry) => entry.endsWith('.sql')).length;
console.log(`[copy-migrations] 已同步 ${count} 个迁移文件到 dist/db/migrations`);
