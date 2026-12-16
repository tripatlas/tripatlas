/**
 * SQLite 备份 / 校验助手（被 `docker/backup.sh` 调用）。
 *
 * 【为什么用 `VACUUM INTO`】直接拷贝正在写入的 .db 文件可能得到**损坏或不一致**的库
 * （备份与恢复约定）。`VACUUM INTO` 在一致性视角下生成一份**副本**。
 *
 * 【用法】
 *   node backup-sqlite.mjs <源库路径> <目标路径>   # 备份
 *   node backup-sqlite.mjs --verify <副本路径>      # 校验可恢复性（输出 JSON）
 *
 * 退出码：0 成功；非 0 失败（失败时不得留下半成品目标文件）。
 */
/* global process */
import { existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);

/** 校验模式：打开副本，跑完整性检查 + 表数量冒烟查询。 */
if (args[0] === '--verify') {
  const target = args[1];
  if (!target || !existsSync(target)) {
    process.stdout.write(JSON.stringify({ ok: false, reason: 'not_found' }));
    process.exit(0);
  }
  try {
    const db = new DatabaseSync(target);
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const tables = db.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'").get();
    db.close();
    // 【注意】本文件是**纯 JavaScript**（.mjs）—— 不能写 TypeScript 的类型断言
    // （`as Record<string, unknown>` 会被当成语法错误，node 直接报
    //  "SyntaxError: missing ) after argument list"）。
    const integrityValue = String(Object.values(integrity ?? {})[0] ?? '').toLowerCase();
    const tableCount = Number((tables ?? {})['total'] ?? 0);
    process.stdout.write(
      JSON.stringify({ integrity: integrityValue, tables: tableCount, ok: integrityValue === 'ok' && tableCount > 0 }),
    );
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, reason: error instanceof Error ? error.message : 'unknown' }));
  }
  process.exit(0);
}

// 【注意】`args` 已经 slice(2) 过 —— 下标 0 就是**源库路径**。
//   写成 `const [, source, target] = args` 会跳过源路径、把目标当源，
//   结果永远打印 usage 并以 2 退出 —— 备份看起来「跑了」但其实什么也没备份。
const [source, target] = args;

if (!source || !target) {
  process.stderr.write('usage: backup-sqlite.mjs <source.db> <target.db> | --verify <file>\n');
  process.exit(2);
}

if (!existsSync(source)) {
  process.stderr.write(`source database not found: ${source}\n`);
  process.exit(3);
}

// 目标必须不存在（VACUUM INTO 要求目标文件尚不存在）
rmSync(target, { force: true });

const db = new DatabaseSync(source);
try {
  db.prepare('VACUUM INTO ?').run(target);
} finally {
  db.close();
}

if (!existsSync(target)) {
  process.stderr.write(`backup not produced: ${target}\n`);
  process.exit(4);
}

process.stdout.write(`${target}\n`);
