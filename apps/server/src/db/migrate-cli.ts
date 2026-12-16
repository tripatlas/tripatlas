/**
 * 迁移 CLI —— 容器启动流程中的一步（迁移向前兼容与升级流程）。
 *
 * 失败即非零退出 → **容器启动失败**（不得以半迁移状态运行）。
 */
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { createDatabase } from './connection.js';
import { MIGRATIONS_DIR, runMigrations } from './migrate.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });

  const db = createDatabase(config.databaseUrl, {
    max: config.dbPoolMax,
    ssl: config.dbSsl,
  });
  try {
    const applied = await runMigrations(db, MIGRATIONS_DIR);
    logger.info('migrations.completed', {
      driver: db.driver,
      appliedCount: applied.length,
      applied,
    });
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  // 迁移失败必须让容器启动失败：写 stderr 并以非零码退出。
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'migrations.failed', detail: message })}\n`);
  process.exit(1);
});
