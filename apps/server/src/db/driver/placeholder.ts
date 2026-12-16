/**
 * 占位符方言翻译（占位符的方言差异处理）。
 *
 * 决策：**全仓统一使用 `?`（位置占位符）**，由 Postgres driver 在发送前翻译为 `$n`。
 *
 * 理由：
 * 1. 与本地默认形态（SQLite）一致 —— 本地写的 SQL 原样就是生产用的 SQL；
 * 2. 翻译器只需按出现顺序编号，天然规避手工编号错位与字符串字面量里的 `$` 干扰；
 * 3. 翻译器是纯函数，可在单元测试里直接断言。
 */

/**
 * 把 `?` 占位符翻译为 Postgres 的 `$n`。
 *
 * 规则：
 * - 只替换单引号字符串字面量 / 双引号标识符 / 注释之外的 `?`；
 * - 按出现顺序编号（1, 2, 3 …）；
 * - 已含 `$n` 的 SQL 原样返回（避免二次翻译）。
 *
 * @param sql 原始 SQL（使用 `?` 占位符）。
 * @returns 翻译后的 SQL（Postgres 方言）。
 */
export function toPgSql(sql: string): string {
  if (!sql.includes('?')) return sql;

  let index = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] as string;
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        // SQL 标准的 '' 转义
        if (next === "'") {
          out += next;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += next;
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += ch;
      continue;
    }
    if (ch === '?') {
      index += 1;
      out += `$${index}`;
      continue;
    }
    out += ch;
  }

  return out;
}
