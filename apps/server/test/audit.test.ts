/**
 * 审计日志：**只增不改**（审计日志强制写入 / 审计只增不改）。
 *
 * 断言：
 * 1. 唯一写入口 —— 全仓只有 `src/lib/audit.ts` 出现 `INSERT INTO audit_log`；
 * 2. 无任何 UPDATE / DELETE —— 全仓不出现 `UPDATE audit_log` / `DELETE FROM audit_log`；
 * 3. 无删除接口 —— `DELETE /api/admin/audit-logs/:id` → 404（路由不存在）；
 * 4. 只增不改 —— 追加新审计后，**既有审计行内容一字未变**；
 * 5. 审计载荷只存摘要 —— 敏感字段被脱敏。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, registerUser, type Harness } from './helpers/harness.js';

/** 源码根目录。 */
const SRC_ROOT = join(process.cwd(), 'src');

/** 递归列出所有 .ts 源文件。 */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (full.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('审计只增不改（审计日志强制写入 / 审计只增不改）', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('唯一写入口：只有 src/lib/audit.ts 出现 INSERT INTO audit_log', () => {
    const offenders = listSourceFiles(SRC_ROOT).filter((file) => {
      const content = readFileSync(file, 'utf8')
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ');
      return /INSERT\s+INTO\s+audit_log/i.test(content) && !file.endsWith(join('lib', 'audit.ts'));
    });
    expect(offenders, `这些文件直接写了 audit_log：${offenders.join(', ')}`).toEqual([]);
  });

  it('全仓不存在 UPDATE audit_log / DELETE FROM audit_log', () => {
    const offenders = listSourceFiles(SRC_ROOT).filter((file) => {
      // 只扫**语句本体**（注释里提到这些词不算违规）
      const content = readFileSync(file, 'utf8')
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ');
      return /UPDATE\s+audit_log|DELETE\s+FROM\s+audit_log/i.test(content);
    });
    expect(offenders, `这些文件试图修改/删除审计：${offenders.join(', ')}`).toEqual([]);
  });

  it('审计仓储不提供任何 UPDATE / DELETE 方法', () => {
    const content = readFileSync(join(SRC_ROOT, 'lib', 'audit.ts'), 'utf8');
    expect(content).not.toMatch(/export\s+(async\s+)?function\s+update/i);
    expect(content).not.toMatch(/export\s+(async\s+)?function\s+(delete|remove|purge)/i);
  });

  it('没有删除审计的 API 路由（→ 404）', async () => {
    const admin = await registerUser(harness, 'audit-admin@example.com', 'password-123', '审计管理员');
    await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [admin.userId]);

    const response = await harness
      .request()
      .delete('/api/admin/audit-logs/audit_1')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(response.status).toBe(404);
    expect((response.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('只增不改：追加审计后既有审计行内容一字未变', async () => {
    const admin = await registerUser(harness, 'audit-append@example.com', 'password-123', '审计管理员二');
    await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [admin.userId]);

    // 产生第一条审计
    await harness
      .request()
      .get('/api/admin/users?page=1&pageSize=5')
      .set('Authorization', `Bearer ${admin.token}`);
    const before = await harness.db.query<Record<string, unknown>>('SELECT * FROM audit_log ORDER BY created_at ASC, id ASC');
    expect(before.rows.length).toBeGreaterThan(0);

    // 再产生一条
    await harness
      .request()
      .get('/api/admin/plans?page=1&pageSize=5')
      .set('Authorization', `Bearer ${admin.token}`);
    const after = await harness.db.query<Record<string, unknown>>('SELECT * FROM audit_log ORDER BY created_at ASC, id ASC');

    expect(after.rows.length).toBe(before.rows.length + 1);
    // 既有行逐字节一致
    for (let i = 0; i < before.rows.length; i += 1) {
      expect(JSON.stringify(after.rows[i])).toBe(JSON.stringify(before.rows[i]));
    }
  });

  it('审计载荷只存摘要：敏感字段被脱敏', async () => {
    const admin = await registerUser(harness, 'audit-mask@example.com', 'password-123', '审计管理员三');
    await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [admin.userId]);

    await harness
      .request()
      .get('/api/admin/users?page=1&pageSize=5&q=admin')
      .set('Authorization', `Bearer ${admin.token}`);

    const { rows } = await harness.db.query<{ after_snapshot: string | null; payload_summary: string | null }>(
      "SELECT after_snapshot, payload_summary FROM audit_log WHERE action = 'platform.user.list' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    const row = rows[0];
    expect(row).toBeDefined();
    // 摘要里**不含**明文邮箱
    expect(row?.after_snapshot ?? '').not.toContain('@example.com');
    expect(row?.payload_summary ?? '').toContain('platform.user.list');
  });
});
