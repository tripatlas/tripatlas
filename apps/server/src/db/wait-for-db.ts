/**
 * 等待数据库就绪（容器启动流程第一步，迁移向前兼容与升级流程）。
 *
 * 最多等 60 秒，每 2 秒探一次；超时即非零退出 → 容器启动失败。
 */
import { loadConfig } from '../config.js';
import { createDatabase } from './connection.js';

const MAX_WAIT_MS = 60_000;
const INTERVAL_MS = 2_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
  const deadline = Date.now() + MAX_WAIT_MS;
  try {
    for (;;) {
      if (await db.ping()) {
        process.stdout.write(`${JSON.stringify({ level: 'info', message: 'database.ready', driver: db.driver })}\n`);
        return;
      }
      if (Date.now() >= deadline) {
        process.stderr.write(
          `${JSON.stringify({ level: 'error', message: 'database.timeout', waitMs: MAX_WAIT_MS })}\n`,
        );
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
    }
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message: 'database.wait_failed', detail: message })}\n`);
  process.exit(1);
});
